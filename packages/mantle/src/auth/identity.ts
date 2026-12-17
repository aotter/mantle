/** Optional identity operations. Better Auth owns access control, writes and user hooks. */
import { adminOptionsOf, isBanned, type AuthInstance } from "./caller.js";
import { authNames } from "./adapter.js";
import { APIError } from "@better-auth/core/error";
import type { AuthContext } from "@better-auth/core";
import type { BetterAuthOptions } from "better-auth/types";
import { ContractError, type Caller, type Postgres, type Unsafe } from "../kernel/contracts.js";
import { adminLayerOf, rolesFrom } from "../kernel/user-caller.js";
import * as sqlite from "../kernel/dialect/sqlite.js";
import * as postgres from "../kernel/dialect/postgres.js";
import type { Dialect } from "../kernel/dialect/common.js";
import { likeTooLong, LIKE_TOO_LONG } from "../kernel/where.js";
import { read as d1Read, type Reader } from "../kernel/driver/d1.js";
import { read as pgRead, transaction } from "../kernel/driver/postgres.js";
type User = {
  id: string;
  email: string;
  name: string;
  role?: string | null;
  githubLogin?: string | null;
  emailVerified: boolean | number;
  createdAt: string | Date;
};
type Api = {
  listUsers(input: { headers: Headers; query: Record<string, unknown> }): Promise<{ users: User[]; total: number }>;
  setRole(input: { headers: Headers; body: { userId: string; role: never } }): Promise<unknown>;
  createUser(input: { headers: Headers; body: { email: string; name: string; role: never } }): Promise<{ user: User }>;
  removeUser(input: { headers: Headers; body: { userId: string } }): Promise<unknown>;
  userHasPermission(input: {
    headers: Headers;
    body: { permissions: { user: ("list" | "delete")[] } };
  }): Promise<{ success: boolean }>;
};
/** Requires Better Auth's official admin plugin. Every API receives the request's headers. */
export interface IdentityAuth extends AuthInstance {
  readonly api: AuthInstance["api"] & Api;
}
type Read = (sql: string, values: unknown[]) => PromiseLike<any[]>;
const invalid = (message: string) => new ContractError("INPUT_VALIDATION_FAILED", message, "identity");
type Member = {
  id: string;
  email: string;
  name: string;
  role: string | null;
  githubLogin: string | null;
  emailVerified: boolean;
  createdAt: Date;
};
const project = ({ id, email, name, role, githubLogin, emailVerified, createdAt }: User): Member => ({
  id,
  email,
  name,
  role: role ?? null,
  githubLogin: githubLogin ?? null,
  emailVerified: Boolean(emailVerified),
  createdAt: new Date(createdAt),
});
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const adminSql = (d: Dialect, auth: Pick<AuthInstance, "options">) => {
  const { column } = authNames(auth.options),
    { adminRoles, adminUserIds } = adminOptionsOf(auth);
  const col = (field: string) => column("user", field);
  return (
    "(" +
    [
      ...adminRoles.map(
        role =>
          `${d === sqlite.dialect ? "instr" : "strpos"}(',' || COALESCE(${col("role")}, '') || ',', ${literal("," + role + ",")}) > 0`,
      ),
      ...adminUserIds.map(id => `${col("id")} = ${literal(id)}`),
      "FALSE",
    ].join(" OR ") +
    ")"
  );
};
/** Translate Better Auth errors at the selected transport boundary, retaining its status and code. */
async function api<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof APIError)
      throw new ContractError(error.body?.code ?? "AUTH_DENIED", error.message, "identity", {
        status: error.statusCode,
        cause: error,
      });
    throw error;
  }
}
/** The subject erasure Better Auth's `user.deleteUser` options carry, registered by `accountDeletion`. */
export type EraseAccount = (subject: string, options: { readonly requestId: string }) => Promise<unknown>;
const erasers = new WeakMap<object, EraseAccount>();
type Context = { readonly context: AuthContext };
/** Email-keyed OTP proofs outlive the user row; they go with it. */
async function removeProofs(context: AuthContext, email: string) {
  await context.adapter.deleteMany({
    model: "verification",
    where: [
      {
        field: "identifier",
        operator: "in",
        value: ["sign-in", "email-verification", "forget-password"].map(t => `${t}-otp-${email.toLowerCase()}`),
      },
    ],
  });
}
/**
 * Every deletion path runs this after its authorization (ADR-0050): refuse the last admin, then, when the app configured
 * `accountDeletion`, end the user's sessions, fence (ban) the user and erase the account's application data. Only then
 * may the identity be removed; if erasure fails the user stays fenced, and any deletion path retries it with the same
 * request id (`account:<id>`). Returns the user, or null when there is none.
 */
async function prepareRemoval(auth: Pick<AuthInstance, "options" | "$context">, id: string) {
  const context = (await auth.$context) as AuthContext,
    found = (await context.internalAdapter.findUserById(id)) as User | null;
  if (!found) return null;
  const options = adminOptionsOf(auth);
  if (adminLayerOf(found, options) && !(await readIdentity(auth as AuthInstance).admins()).some(a => a.id !== id))
    throw new ContractError(
      "CONFLICT",
      "This is the last admin; promote another admin before removing this one.",
      "identity",
      { status: 409 },
    );
  const deleteUser = auth.options.user?.deleteUser,
    erase = deleteUser ? erasers.get(deleteUser) : undefined;
  if (erase) {
    await context.internalAdapter.deleteUserSessions(id);
    await context.internalAdapter.updateUser(id, { banned: true, banReason: "account erasure" });
    await erase(id, { requestId: `account:${id}` });
  }
  return found;
}

// Application seam: applications depend on this. Do not remove or narrow it because Core has no internal use (CONTRIBUTING.md, "Application seams").
/**
 * Better Auth `user.deleteUser` options for self-service account deletion that erases the account's application data
 * (ADR-0050). Confirmation stays Better Auth's: an emailed link (`sendDeleteAccountVerification`) or a fresh session.
 * Admin removal (`deleteUser`, `revokeInvite`, `/admin/remove-user`) reads `erase` from these options too.
 */
export function accountDeletion(
  erase: EraseAccount,
  options: {
    readonly sendDeleteAccountVerification?: DeleteUser["sendDeleteAccountVerification"];
    readonly deleteTokenExpiresIn?: number;
  } = {},
): DeleteUser {
  const endpoint = async () =>
    ((await import("@better-auth/core/context")).getCurrentAuthEndpointContext() as Context).context;
  const deleteUser: DeleteUser = {
    ...options,
    enabled: true,
    beforeDelete: async user => {
      const context = await endpoint();
      await prepareRemoval({ options: context.options, $context: Promise.resolve(context) }, user.id);
    },
    afterDelete: async user => removeProofs(await endpoint(), user.email),
  };
  erasers.set(deleteUser, erase);
  return deleteUser;
}
type DeleteUser = NonNullable<NonNullable<BetterAuthOptions["user"]>["deleteUser"]>;

/** The raw `/admin/remove-user` route: Better Auth's own checks first, then the shared removal, then Better Auth removes. */
export async function rawRemoveUser(auth: IdentityAuth, request: Request, actor: string): Promise<string | undefined> {
  const body = (await request
    .clone()
    .json()
    .catch(() => null)) as { userId?: unknown } | null;
  const id = typeof body?.userId === "number" ? String(body.userId) : body?.userId;
  if (typeof id !== "string" || !id || id === actor) return; // Better Auth answers these itself
  if (
    !(
      await api(() =>
        auth.api.userHasPermission({ headers: request.headers, body: { permissions: { user: ["delete"] } } }),
      )
    ).success
  )
    return;
  return (await prepareRemoval(auth, id))?.email;
}
export const removeAccountProofs = async (auth: Pick<AuthInstance, "$context">, email: string) =>
  removeProofs((await auth.$context) as AuthContext, email);

function directory(auth: IdentityAuth, _caller: Caller, headers: Headers, d: Dialect, read: Read) {
  const options = adminOptionsOf(auth),
    roles = options.adminRoles,
    privileged = adminSql(d, auth);
  const { table, column, has } = authNames(auth.options),
    col = (field: string) => column("user", field);
  const createdAt = d === sqlite.dialect ? col("createdAt") : postgres.wireTimestamp(col("createdAt")).join("");
  const grantRole = (role = roles[0]) => {
    if (!role || !roles.includes(role)) throw invalid("Role must be configured in Better Auth adminRoles.");
    return role;
  };
  const allowed = async (action: "list" | "delete") => {
    if (!(await api(() => auth.api.userHasPermission({ headers, body: { permissions: { user: [action] } } }))).success)
      throw new ContractError("AUTH_DENIED", `Requires Better Auth user:${action}.`, "identity");
  };
  const context = async () => (await auth.$context) as AuthContext;
  const find = async (id: string) =>
    (await context()).adapter.findOne<User>({ model: "user", where: [{ field: "id", value: id }] });
  const set = async (id: string, role: readonly string[]) => {
    try {
      await api(() =>
        auth.api.setRole({
          headers,
          body: { userId: id, role: [...(role.length ? role : rolesFrom(options.defaultRole))] as never },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ContractError && error.code === "USER_NOT_FOUND") return false;
      throw error;
    }
  };
  const remove = async (id: string) => {
    try {
      await allowed("delete");
      // Better Auth refuses self-removal too, but only after Mantle would have fenced and erased the account.
      if (_caller.kind === "user" && _caller.subject === id)
        throw new ContractError("YOU_CANNOT_REMOVE_YOURSELF", "You cannot remove yourself.", "identity", {
          status: 400,
        });
      const found = await prepareRemoval(auth, id);
      if (!found) return false;
      await api(() => auth.api.removeUser({ headers, body: { userId: id } }));
      await removeProofs(await context(), found.email);
      return true;
    } catch (error) {
      if (error instanceof ContractError && error.code === "USER_NOT_FOUND") return false;
      throw error;
    }
  };
  return {
    adminRoles: roles,
    async listUsers() {
      const query = { sortBy: "createdAt", sortDirection: "asc" };
      let { users, total } = await api(() => auth.api.listUsers({ headers, query }));
      if (users.length < total)
        ({ users } = await api(() => auth.api.listUsers({ headers, query: { ...query, limit: total } })));
      return users.filter(user => adminLayerOf(user, options)).map(project);
    },
    async listMembers({
      search = "",
      limit = 50,
      cursor,
      cursorDirection = "forward",
    }: {
      search?: string;
      limit?: number;
      cursor?: string;
      cursorDirection?: "forward" | "backward";
    } = {}) {
      await allowed("list");
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        search.length > 200 ||
        !["forward", "backward"].includes(cursorDirection)
      )
        throw invalid("Invalid member page options.");
      const term = search.trim().toLowerCase(),
        scope = JSON.stringify(["members", term]);
      let key: [string, string] | undefined;
      if (cursor) {
        try {
          const v = JSON.parse(decodeURIComponent(cursor.slice(2)));
          if (
            !cursor.startsWith("m:") ||
            !Array.isArray(v) ||
            v.length !== 3 ||
            v[0] !== scope ||
            typeof v[1] !== "string" ||
            !Number.isFinite(Date.parse(v[1])) ||
            typeof v[2] !== "string" ||
            !v[2]
          )
            throw 0;
          key = [v[1], v[2]];
        } catch {
          throw invalid("Invalid member cursor for this search.");
        }
      }
      const values: unknown[] = [],
        bind = (v: unknown) => (values.push(v), d.param(values.length));
      const conditions = [`NOT ${privileged}`];
      if (term) {
        const pattern = `%${d.escapeLike(term)}%`;
        if (likeTooLong(pattern)) throw invalid(LIKE_TOO_LONG);
        const like = bind(pattern);
        conditions.push(
          `(${[`CAST(${col("id")} AS text)`, col("name"), col("email")].map(c => `${c} ${d.like(true)} ${like}${d.likeEscape}`).join(" OR ")})`,
        );
      }
      const backward = cursorDirection === "backward",
        order = backward ? "DESC" : "ASC",
        op = backward ? "<" : ">";
      if (key) {
        const time = d.cast(bind(key[0]), "timestamptz"),
          id = bind(key[1]);
        conditions.push(
          `(${col("createdAt")} ${op} ${time} OR (${col("createdAt")} = ${time} AND ${col("id")} ${op} ${id}))`,
        );
      }
      const rows = await read(
        `SELECT ${["id", "email", "name", "role", "githubLogin", "emailVerified"].map(field => `${has("user", field) ? col(field) : "NULL"} AS "${field}"`).join(",")},${createdAt} AS "createdAt" FROM ${table("user")} WHERE ${conditions.join(" AND ")} ORDER BY ${col("createdAt")} ${order},${col("id")} ${order} LIMIT ${limit + 1}`,
        values,
      );
      const page = rows.slice(0, limit) as User[];
      if (backward) page.reverse();
      const encode = (row: User) =>
        `m:${encodeURIComponent(JSON.stringify([scope, typeof row.createdAt === "string" ? row.createdAt : row.createdAt.toISOString(), row.id]))}`;
      return {
        items: page.map(project),
        previousCursor: (backward ? rows.length > limit : !!key) && page[0] ? encode(page[0]) : null,
        nextCursor: (backward ? !!key : rows.length > limit) && page.at(-1) ? encode(page.at(-1)!) : null,
      };
    },
    async setUserRole(id: string, role: string | readonly string[] | null) {
      const user = await find(id),
        current = rolesFrom(user?.role);
      return set(
        id,
        role === null
          ? current.filter(name => !roles.includes(name))
          : typeof role === "string"
            ? [...new Set([...current, grantRole(role)])]
            : role,
      );
    },
    async inviteUser(email: string, role?: string) {
      const adminRole = grantRole(role),
        normalized = email.trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) throw invalid("Invalid invitation email.");
      try {
        const { user } = await api(() =>
          auth.api.createUser({
            headers,
            body: { email: normalized, name: normalized.split("@")[0]!, role: [adminRole] as never },
          }),
        );
        return { kind: "created" as const, id: user.id };
      } catch (error) {
        if (!(error instanceof ContractError) || error.code !== "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL") throw error;
        const {
          users: [found],
        } = await api(() =>
          auth.api.listUsers({ headers, query: { filterField: "email", filterValue: normalized, limit: 1 } }),
        );
        if (!found) throw error;
        if (!found.emailVerified)
          throw new ContractError(
            "AUTH_DENIED",
            "The existing account must verify its email before receiving admin access.",
            "identity:invitation",
          );
        await set(found.id, [...new Set([...rolesFrom(found.role), adminRole])]);
        return { kind: "exists" as const, id: found.id };
      }
    },
    async revokeInvite(id: string) {
      await allowed("delete");
      const user = await find(id);
      if (
        !user ||
        !adminLayerOf(user, options) ||
        user.emailVerified ||
        (await (await context()).adapter.findOne({ model: "account", where: [{ field: "userId", value: id }] }))
      )
        return false;
      return remove(id);
    },
    deleteUser: remove,
  };
}
export type IdentityDirectory = ReturnType<typeof directory>;
export const d1Identity = (db: Reader, auth: IdentityAuth, caller: Caller, headers: Headers): IdentityDirectory =>
  directory(auth, caller, headers, sqlite.dialect, (sql, v) => d1Read(db, sql, v));
export const postgresIdentity = (db: Unsafe, auth: IdentityAuth, caller: Caller, headers: Headers): IdentityDirectory =>
  directory(auth, caller, headers, postgres.dialect, (sql, v) => pgRead(db, sql, v));
/**
 * Server-side reads of Better Auth users for code without a session (cron, system callers): no SQL against Better Auth's
 * tables, each instance's own table mapping, banned users excluded. Read-only; writes stay with the caller-bound directory.
 */
export function readIdentity(auth: AuthInstance) {
  const options = adminOptionsOf(auth),
    context = async () => (await auth.$context) as AuthContext;
  const active = (user: User | null | undefined): Member | null =>
    user && !isBanned(user as never) ? project(user) : null;
  return {
    /** The active user with this id, or null. */
    user: async (id: string) => active((await (await context()).internalAdapter.findUserById(id)) as User | null),
    /** Active users in the admin layer (`adminRoles` and `adminUserIds`). ponytail: reads up to 10,000 per role; page it if an app has more admins. */
    admins: async () => {
      const { adapter } = await context();
      const found = new Map<string, User>();
      for (const role of options.adminRoles)
        for (const user of await adapter.findMany<User>({
          model: "user",
          where: [{ field: "role", operator: "contains", value: role }],
          limit: 10_000,
        }))
          found.set(user.id, user);
      if (options.adminUserIds.length)
        for (const user of await adapter.findMany<User>({
          model: "user",
          where: [{ field: "id", operator: "in", value: [...options.adminUserIds] }],
          limit: 10_000,
        }))
          found.set(user.id, user);
      return [...found.values()]
        .filter(user => adminLayerOf(user, options))
        .map(active)
        .filter((user): user is Member => !!user);
    },
  };
}
export type BootstrapRule = { match: "email" | "github-login"; value: string };
type BootstrapUser = { id: string; email?: string | null; githubLogin?: string | null; emailVerified?: boolean };
const matches = (rule: BootstrapRule, user: BootstrapUser) =>
  (rule.match === "email" ? (user.emailVerified === true ? user.email : null) : user.githubLogin)
    ?.trim()
    .toLowerCase() === rule.value.trim().toLowerCase();
type BootstrapAuth = Pick<AuthInstance, "options"> | (() => Pick<AuthInstance, "options">);
const promote = (d: Dialect, param: string, source: BootstrapAuth) => {
  const auth = typeof source === "function" ? source() : source,
    { adminRoles: roles } = adminOptionsOf(auth);
  if (!roles[0])
    throw new ContractError("AUTH_CONFIGURATION_ERROR", "Bootstrap requires Better Auth adminRoles.", "identity");
  const { table, column } = authNames(auth.options),
    role = column("user", "role"),
    id = column("user", "id");
  return `UPDATE ${table("user")} SET ${role}=${literal(roles[0])} || CASE WHEN COALESCE(${role}, '') = '' THEN '' ELSE ',' || ${role} END WHERE ${id}=${param} AND NOT EXISTS (SELECT 1 FROM ${table("user")} WHERE ${adminSql(d, auth)}) RETURNING ${id}`;
};
/** First-admin bootstrap has no authorized session for setRole; one conditional write elects a single admin. */
function bootstrap(rule: BootstrapRule, update: (id: string) => PromiseLike<unknown[]>) {
  if (!rule.value.trim()) throw invalid("Bootstrap target cannot be empty.");
  return async (user: BootstrapUser): Promise<void> => {
    if (!matches(rule, user)) return;
    if (!(await update(user.id)).length) console.warn("[mantle bootstrap] promotion blocked: admin already exists.");
  };
}
export function d1BootstrapAdmin(db: Reader, rule: BootstrapRule, auth: BootstrapAuth) {
  return bootstrap(rule, id => d1Read(db, promote(sqlite.dialect, "?", auth), [id]));
}
export function postgresBootstrapAdmin(db: Postgres, rule: BootstrapRule, source: BootstrapAuth) {
  return bootstrap(rule, id =>
    transaction(
      db,
      async tx => {
        const auth = typeof source === "function" ? source() : source;
        await pgRead(tx, "SELECT pg_advisory_xact_lock(hashtext($1))", [authNames(auth.options).table("user")]);
        return pgRead(tx, promote(postgres.dialect, "$1", auth), [id]);
      },
      { isolation: "read committed" },
      "identity/bootstrap",
    ),
  );
}
