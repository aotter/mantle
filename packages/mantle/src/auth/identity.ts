/** Optional identity operations. Better Auth owns access control, writes and user hooks. */
import { adminOptionsOf, isBanned, type AuthInstance } from "./caller.js";
import { authNames } from "./adapter.js";
import { APIError } from "@better-auth/core/error";
import type { AuthContext, BetterAuthPlugin } from "@better-auth/core";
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
/**
 * Email-keyed OTP proofs outlive the user row. Better Auth's own lookup applies the configured identifier hashing and
 * secondary storage. change-email OTPs are keyed by the new address, which is not stored: they expire with their TTL.
 */
async function removeProofs(context: AuthContext, email: string) {
  for (const type of ["sign-in", "email-verification", "forget-password"])
    await context.internalAdapter.deleteVerificationByIdentifier(`${type}-otp-${email.toLowerCase()}`);
}
/** Erases one subject's application data, idempotently per `requestId`: generated `eraseSubject`, returning its receipt. */
export type EraseAccount = (
  subject: string,
  options: { readonly requestId: string },
) => Promise<{ readonly requestId: string; readonly planHash: string; readonly completedAt: string }>;
const ERASURE = "mantle-account-erasure";
type Context = { readonly context: AuthContext };
type Preparer = (context: AuthContext, id: string) => Promise<void>;
const preparerOf = (options: BetterAuthOptions): Preparer | undefined =>
  (options.plugins?.find(p => p.id === ERASURE) as { prepare?: Preparer } | undefined)?.prepare;
type Fenced = User & { banned?: unknown; banReason?: string | null; banExpires?: unknown; updatedAt?: unknown };
/** Verification rows only server code writes: the fence in force, and evidence that its erasure completed. */
const FENCE = (id: string) => `mantle-erasure-fence-${id}`,
  ERASED = (id: string) => `mantle-erasure-done-${id}`;
const hex = (bytes: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
async function mac(secret: string, message: string) {
  const encode = (v: string) => new TextEncoder().encode(v),
    key = await crypto.subtle.importKey("raw", encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encode(message))).slice(0, 32);
}
/** Opaque, stable for one fence of one user under one plan: a retry resumes; a new fence or plan starts over. */
const requestIdOf = async (secret: string, planHash: string, id: string, nonce: string) =>
  "account-" + (await mac(secret, `account-erasure\0${planHash}\0${id}\0${nonce}`));
const at = (v: unknown) => new Date(v as string).getTime();
type Fence = { nonce: string; at: number };
async function fenceOf(context: AuthContext, id: string): Promise<Fence | null> {
  const row = await context.internalAdapter.findVerificationValue(FENCE(id));
  return row ? (JSON.parse(row.value) as Fence) : null;
}
/** The user is still exactly as the fence left it: banned by it, and not changed since (no unban, no re-ban). */
const holds = (user: Fenced, fence: Fence | null) =>
  !!fence &&
  isBanned(user as never) &&
  user.banReason === `account erasure ${fence.nonce}` &&
  at(user.updatedAt) === fence.at;

/**
 * The account-deletion plugin (ADR-0050). Every deletion path runs `prepare` after its own authorization and outside
 * Better Auth's deletion transaction:
 * - fence: ban the user with a fresh nonce in `banReason` (the Mantle adapter refuses the last admin in the same
 *   statement), read the ban back and record the fence. A fence that no longer holds (the user was unbanned, re-banned
 *   or changed) is replaced by a new one, whose new request id runs the SQL again.
 * - end the user's sessions, erase under the fence's request id and check the receipt, then record the evidence.
 * Better Auth's user delete hook deletes an identity only with that evidence under a fence that still holds, so a path
 * that skipped `prepare` (the raw `/admin/remove-user` route, a replaced `beforeDelete`) fails closed.
 */
function prepareWith(erase: EraseAccount, planHash: string): Preparer {
  return async (context, id) => {
    const user = (await context.internalAdapter.findUserById(id)) as Fenced | null;
    if (!user) return;
    let fence = await fenceOf(context, id);
    if (!holds(user, fence)) {
      const nonce = crypto.randomUUID();
      await context.internalAdapter.updateUser(id, {
        banned: true,
        banReason: `account erasure ${nonce}`,
        banExpires: null,
        updatedAt: new Date(),
      });
      const fenced = (await context.internalAdapter.findUserById(id)) as Fenced | null;
      fence = { nonce, at: at(fenced?.updatedAt) };
      if (!fenced || !holds(fenced, fence))
        throw new ContractError("AUTH_CONFIGURATION_ERROR", "Account erasure could not ban the user.", "identity");
      await context.internalAdapter.deleteVerificationByIdentifier(FENCE(id));
      await context.internalAdapter.createVerificationValue({
        identifier: FENCE(id),
        value: JSON.stringify(fence),
        expiresAt: new Date(Date.now() + 10 * 365 * 86_400_000),
      });
    }
    await context.internalAdapter.deleteUserSessions(id);
    const requestId = await requestIdOf(context.secret, planHash, id, fence!.nonce);
    const receipt = await erase(id, { requestId });
    if (
      receipt?.requestId !== requestId ||
      receipt.planHash !== planHash ||
      typeof receipt.completedAt !== "string" ||
      !receipt.completedAt
    )
      throw new ContractError(
        "AUTH_CONFIGURATION_ERROR",
        "erase must return eraseSubject's completed receipt.",
        "identity",
      );
    await removeProofs(context, user.email);
    // ponytail: the evidence lives a minute, enough for the deletion that follows; a later attempt prepares again.
    await context.internalAdapter.deleteVerificationByIdentifier(ERASED(id));
    await context.internalAdapter.createVerificationValue({
      identifier: ERASED(id),
      value: requestId,
      expiresAt: new Date(Date.now() + 60_000),
    });
  };
}

// Application seam: applications depend on this. Do not remove or narrow it because Core has no internal use (CONTRIBUTING.md, "Application seams").
/**
 * A Better Auth plugin for self-service account deletion that erases the account's application data (ADR-0050). It
 * turns on `user.deleteUser` (confirmation stays Better Auth's: an emailed link or a fresh session) and makes every
 * deletion path, Mantle's `identity.deleteUser` included, erase before the identity goes. Needs the admin plugin's ban.
 */
export function accountDeletion(
  erase: EraseAccount,
  options: {
    /** `erasurePlan.planHash` from generated `erasure.ts`: a changed plan gives a retry a new request id. */
    readonly planHash: string;
    readonly sendDeleteAccountVerification?: DeleteUser["sendDeleteAccountVerification"];
    readonly deleteTokenExpiresIn?: number;
  },
) {
  if (typeof erase !== "function" || typeof options?.planHash !== "string" || !options.planHash)
    throw new Error("accountDeletion(erase, { planHash }) needs the erase function and the generated plan hash.");
  const { planHash, ...deleteUser } = options;
  const prepare = prepareWith(erase, planHash);
  return {
    id: ERASURE,
    prepare,
    init(context: AuthContext) {
      if (!context.options.plugins?.some(p => p.id === "admin"))
        throw new Error("accountDeletion needs Better Auth's admin plugin: erasure bans the user first.");
      return {
        options: {
          user: {
            deleteUser: {
              ...deleteUser,
              enabled: true,
              beforeDelete: async (user: { id: string }) =>
                prepare(
                  ((await import("@better-auth/core/context")).getCurrentAuthEndpointContext() as Context).context,
                  user.id,
                ),
            },
          },
          databaseHooks: {
            user: {
              delete: {
                // Inside Better Auth's deletion transaction, through its own adapter: no other connection is used.
                before: async (user: Record<string, unknown>) => {
                  const id = user.id as string,
                    fence = await fenceOf(context, id),
                    done = await context.internalAdapter.findVerificationValue(ERASED(id));
                  if (
                    !holds(user as Fenced, fence) ||
                    !done ||
                    at(done.expiresAt) <= Date.now() ||
                    done.value !== (await requestIdOf(context.secret, planHash, id, fence!.nonce))
                  )
                    throw new APIError("CONFLICT", {
                      code: "ERASURE_REQUIRED",
                      message:
                        "Erase the account before deleting it: use Mantle's identity.deleteUser or self-service deletion.",
                    });
                  // The user row goes here, in one statement that requires the fence (ban, nonce, timestamp): D1 has no transaction between this
                  // hook and Better Auth's own delete, so an unban in between must leave the identity (sessions and
                  // accounts follow by ON DELETE CASCADE; Better Auth's own deletes then find nothing).
                  const deleted = await (
                    await (await import("@better-auth/core/context")).getCurrentAdapter(context.adapter)
                  ).deleteMany({
                    model: "user",
                    where: [
                      { field: "id", value: id },
                      { field: "banned", value: true },
                      { field: "banReason", value: `account erasure ${fence!.nonce}` },
                      // the fence's own write: an unban and a re-ban with a copied reason change it
                      { field: "updatedAt", value: new Date(fence!.at) },
                    ],
                  });
                  if (!deleted)
                    throw new APIError("CONFLICT", {
                      code: "ERASURE_FENCE_STALE",
                      message: "The user changed during deletion; delete again to ban and erase afresh.",
                    });
                  // An OTP issued since the preparation goes too; then the server-only rows.
                  await removeProofs(context, user.email as string);
                  for (const identifier of [FENCE(id), ERASED(id)])
                    await context.internalAdapter.deleteVerificationByIdentifier(identifier);
                },
              },
            },
          },
        },
      };
    },
  } satisfies BetterAuthPlugin & { prepare: Preparer };
}
type DeleteUser = NonNullable<NonNullable<BetterAuthOptions["user"]>["deleteUser"]>;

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
      // Better Auth refuses self-removal too, but only after Mantle would have banned and erased the account.
      if (_caller.kind === "user" && _caller.subject === id)
        throw new ContractError("YOU_CANNOT_REMOVE_YOURSELF", "You cannot remove yourself.", "identity", {
          status: 400,
        });
      const found = await find(id);
      if (!found) return false;
      const prepare = preparerOf(auth.options);
      if (prepare) await api(async () => prepare(await context(), id));
      // Better Auth deletes sessions and accounts before the adapter refuses the last admin row; refuse first.
      else if (
        adminLayerOf(found, options) &&
        !(
          await read(
            `SELECT 1 FROM ${table("user")} WHERE ${privileged} AND ${col("id")} <> ${d.param(1)} AND COALESCE(${col("banned")}, ${d === sqlite.dialect ? "0" : "FALSE"}) = ${d === sqlite.dialect ? "0" : "FALSE"} LIMIT 1`,
            [id],
          )
        ).length
      )
        throw new ContractError(
          "CONFLICT",
          "This is the last admin; promote another admin before removing this one.",
          "identity",
          { status: 409 },
        );
      await api(() => auth.api.removeUser({ headers, body: { userId: id } }));
      if (!prepare) await removeProofs(await context(), found.email);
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
