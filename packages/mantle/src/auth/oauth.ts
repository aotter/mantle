/** Optional provider integration. Better Auth owns signatures, PKCE, redirects and token rotation. */
import type { AuthContext, BetterAuthOptions, BetterAuthPlugin } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { getCurrentAdapter } from "@better-auth/core/context";
import type { oauthProvider } from "@better-auth/oauth-provider";
import { isBanned, type AuthInstance } from "./caller.js";
import { nativeAuthRead } from "./adapter.js";
import { ContractError } from "../kernel/contracts.js";
import { escapeLike } from "../kernel/dialect/common.js";
import { likeTooLong } from "../kernel/where.js";

const pair = (field: string, value: string) => ({ field, value });
const array = (value: unknown): string[] | null => {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(parsed) && parsed.every(x => typeof x === "string") ? parsed : null;
  } catch {
    return null;
  }
};

type Extension = NonNullable<Parameters<typeof oauthProvider>[0]["extensions"]>[number];
type GrantInput = Parameters<NonNullable<Extension["grants"]>[string]>[0];
type IssueParams = Parameters<GrantInput["provider"]["issueTokens"]>[0];

const MANAGED = "oauthManagedGrant";
/** Connected-app ids of managed grants; consent and managed-grant ids come from different tables and may coincide. */
const MANAGED_PREFIX = "managed:",
  MANAGED_ID = `'${MANAGED_PREFIX}'`;
/** The opt-in: `oauthGrantRevocation({ managedGrants: true })` declares the managed-grant table. */
const managedGrants = (options: BetterAuthOptions) =>
  !!options.plugins?.some(plugin => plugin.id === OAUTH_GRANT_REVOCATION && plugin.schema?.[MANAGED]);
/** The managed grant an `issueManagedGrant` call is minting on this request; read by `oauthGrantExtension`. */
const minting = new WeakMap<object, string>();

/**
 * Fail closed for unbound tokens; reconsent cannot resurrect an issued JWT. As in Better Auth, an `offline_access` grant outlives
 * the browser session: without a live session it stands on an unrevoked, unexpired offline refresh token for the same user and client.
 * With managed grants enabled, a token naming one (`mantle_managed_grant`) stands on that live record alone: no session, consent
 * or refresh token. A claim is never enough: the stored record must match user, client, resource and scopes.
 */
export async function assertActiveUserGrant(
  auth: AuthInstance,
  claims: Record<string, unknown>,
  audience: string | readonly string[],
) {
  const {
    sub,
    azp,
    sid,
    mantle_consent_id: id,
    mantle_consent_reference: reference,
    mantle_skip_consent: skip,
    mantle_managed_grant: managed,
  } = claims;
  const tokenScopes =
    typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : array(claims.scope);
  const offline = !!tokenScopes?.includes("offline_access");
  const requested = typeof audience === "string" ? [audience] : audience;
  const tokenAudiences = typeof claims.aud === "string" ? [claims.aud] : (array(claims.aud) ?? []);
  const covers = (resources: string[] | null, scopes: string[] | null | undefined) =>
    !!resources &&
    !!scopes &&
    !!tokenScopes &&
    requested.some(x => resources.includes(x) && tokenAudiences.includes(x)) &&
    tokenScopes.every(x => scopes.includes(x));
  const subject = [sub, azp].every(x => typeof x === "string" && x.length);
  if (managed !== undefined && managedGrants(auth.options)) {
    if (!subject || typeof managed !== "string" || !managed)
      throw new ContractError("UNAUTHENTICATED", "OAuth token is not bound to a user session.");
    const { exec, param, table, column } = nativeAuthRead(auth.options);
    const g = (field: string) => `g.${column(MANAGED, field)}`,
      client = (field: string) => `client.${column("oauthClient", field)}`;
    const { rows } = await exec(
      `SELECT ${g("resources")} AS resources, ${g("scopes")} AS scopes, ${client("disabled")} AS disabled
      FROM ${table(MANAGED)} g JOIN ${table("oauthClient")} client ON ${client("clientId")} = ${g("clientId")}
      WHERE ${g("id")} = ${param(1)} AND ${g("userId")} = ${param(2)} AND ${g("clientId")} = ${param(3)} AND ${g("revoked")} IS NULL`,
      [managed, sub, azp],
    );
    const grant = rows[0];
    if (!grant || grant.disabled || !covers(array(grant.resources), array(grant.scopes)))
      throw new ContractError("UNAUTHENTICATED", "OAuth authorization grant is no longer active.");
    return { id: sub as string };
  }
  if (
    !subject ||
    !((offline && sid == null) || (typeof sid === "string" && sid.length)) ||
    !((skip === true && id === null) || (typeof id === "string" && id.length))
  )
    throw new ContractError("UNAUTHENTICATED", "OAuth token is not bound to a user session.");
  const { exec, param, now, table, column } = nativeAuthRead(auth.options);
  const at = now(Date.now());
  const c = (field: string) => `c.${column("oauthConsent", field)}`,
    s = (field: string) => `s.${column("session", field)}`,
    client = (field: string) => `client.${column("oauthClient", field)}`,
    r = (field: string) => column("oauthRefreshToken", field);
  const { rows } = await exec(
    `SELECT ${s("id")} AS session, ${c("id")} AS "consentId", ${c("referenceId")} AS reference, ${c("resources")} AS resources, ${c("scopes")} AS scopes,
      ${client("skipConsent")} AS "skipConsent", ${client("disabled")} AS disabled, ${client("scopes")} AS "clientScopes"
    FROM ${table("oauthClient")} client LEFT JOIN ${table("session")} s ON ${s("id")} = ${param(1)} AND ${s("userId")} = ${param(2)} AND ${s("expiresAt")} > ${param(3)}
    LEFT JOIN ${table("oauthConsent")} c ON ${c("id")} = ${param(4)} AND ${c("userId")} = ${param(2)} AND ${c("clientId")} = ${client("clientId")}
    WHERE ${client("clientId")} = ${param(5)}`,
    [sid ?? null, sub, at, id, azp],
  );
  const grant = rows[0];
  const live =
    !!grant?.session ||
    (offline &&
      !!grant &&
      (
        await exec(
          `SELECT ${r("scopes")} AS scopes FROM ${table("oauthRefreshToken")}
    WHERE ${r("userId")} = ${param(1)} AND ${r("clientId")} = ${param(2)} AND ${r("revoked")} IS NULL AND ${r("expiresAt")} > ${param(3)}`,
          [sub, azp, at],
        )
      ).rows.some(row => array(row.scopes)?.includes("offline_access")));
  const provider = auth.options.plugins?.find(plugin => plugin.id === "oauth-provider") as
    | { options?: { scopes?: string[] } }
    | undefined;
  const firstParty = skip === true && id === null && !!grant?.skipConsent;
  const resources = firstParty
    ? typeof claims.aud === "string"
      ? [claims.aud]
      : array(claims.aud)
    : array(grant?.resources);
  const scopes = firstParty ? (array(grant?.clientScopes) ?? provider?.options?.scopes) : array(grant?.scopes);
  if (
    !grant ||
    !live ||
    grant.disabled ||
    (!firstParty && (!grant.consentId || (grant.reference ?? null) !== reference)) ||
    !covers(resources, scopes)
  )
    throw new ContractError("UNAUTHENTICATED", "OAuth authorization grant is no longer active.");
  return { id: sub as string };
}

// Application seam: applications depend on this. Do not remove or narrow it because Core has no internal use (CONTRIBUTING.md, "Application seams").
/** Add first to oauthProvider/mcp extensions; Better Auth retains ownership of referenceId. */
export const oauthGrantExtension: Extension = {
  claims: {
    accessToken: async ({ ctx, user, client, referenceId, grantType, scopes, sessionId }) => {
      const managed = minting.get(ctx);
      if (managed) return { mantle_managed_grant: managed };
      // Narrowing away offline_access on refresh would mint a session-bound token for a session that has already ended.
      if (grantType === "refresh_token" && !scopes.includes("offline_access")) {
        const session = sessionId
          ? await ctx.context.adapter.findOne<{ expiresAt: Date | string }>({
              model: "session",
              where: [pair("id", sessionId)],
            })
          : null;
        if (!session || new Date(session.expiresAt).getTime() <= Date.now())
          throw ctx.error("BAD_REQUEST", {
            error: "invalid_grant",
            error_description: "The browser session for this grant has ended; keep offline_access or sign in again.",
          });
      }
      if (client.skipConsent) return { mantle_consent_id: null, mantle_skip_consent: true };
      const consent =
        user &&
        (await ctx.context.adapter.findOne<{ id: string }>({
          model: "oauthConsent",
          where: [
            pair("userId", user.id),
            pair("clientId", client.clientId),
            { field: "referenceId", value: referenceId ?? null },
          ],
        }));
      return { mantle_consent_id: consent?.id ?? null, mantle_consent_reference: referenceId ?? null };
    },
  },
};

// Application seam: applications depend on this. Do not remove or narrow it because Core has no internal use (CONTRIBUTING.md, "Application seams").
/**
 * For an adopter's own extension grant handler (for example a jwt-bearer / ID-JAG grant), after the handler has validated the
 * assertion, authenticated the client and matched the user: records or renews the managed grant of that user, client and
 * resource set, and issues its tokens without a consent screen, a browser session or a refresh token (`offline_access` is
 * dropped, so Better Auth issues none; a new assertion is the renewal). A banned user is refused. A refused request changes no
 * grant, and one the user's grants are ended during fails with invalid_grant. Requires
 * `oauthGrantRevocation({ managedGrants: true })` and resources, so the access token is a JWT for those audiences. Core
 * validates no assertion and trusts no issuer: `issuer` is kept for audit.
 */
export async function issueManagedGrant(
  { ctx, provider, grantType }: GrantInput,
  grant: Pick<IssueParams, "client"> & {
    user: NonNullable<IssueParams["user"]>;
    scopes: string[];
    resources: string[];
    issuer: string;
  },
) {
  if (!managedGrants(ctx.context.options))
    throw new ContractError(
      "AUTH_CONFIGURATION_ERROR",
      "issueManagedGrant requires oauthGrantRevocation({ managedGrants: true }) and its table.",
      "auth:oauth",
    );
  const { client, user, resources, issuer } = grant;
  const db = ctx.context.adapter;
  const scopes = grant.scopes.filter(scope => scope !== "offline_access");
  const now = new Date();
  const data = { scopes, resources, grantType, issuer, updatedAt: now };
  // One live record per user, client and resource set: a client's grants for two resources never replace each other.
  const key = (list: string[]) => JSON.stringify([...new Set(list)].sort());
  const live = await db.findMany<{ id: string; resources: string[] }>({
    model: MANAGED,
    where: [pair("userId", user.id), pair("clientId", client.clientId), { field: "revoked", value: null }],
  });
  const current = live.find(record => key(array(record.resources) ?? []) === key(resources));
  // A first grant needs its id for the token, so it is created live before the ban check: from here on a ban, reset or
  // disconnect reaches it through endGrants and the guarded update below refuses. No token names it until issuance returns;
  // until then it may show on connected apps, and disconnecting it there ends this request too.
  const id =
    current?.id ??
    (
      await db.create<{ id: string }>({
        model: MANAGED,
        data: { ...data, userId: user.id, clientId: client.clientId, createdAt: now, revoked: null },
      })
    ).id;
  let tokens: Awaited<ReturnType<typeof provider.issueTokens>>;
  try {
    // A ban ends grants only when it happens; one asserted during the ban would otherwise pass again after an unban.
    const stored = await ctx.context.internalAdapter.findUserById(user.id);
    if (!stored || isBanned(stored))
      throw ctx.error("BAD_REQUEST", {
        error: "invalid_grant",
        error_description: "The user may not be granted access.",
      });
    minting.set(ctx, id);
    tokens = await provider.issueTokens({ client, user, scopes, resources });
  } catch (error) {
    if (!current) await db.delete({ model: MANAGED, where: [pair("id", id)] });
    throw error;
  } finally {
    minting.delete(ctx);
  }
  const saved = await db.update({
    model: MANAGED,
    where: [pair("id", id), { field: "revoked", value: null }],
    update: data,
  });
  // Disconnected while this request was issuing: the tokens name an ended grant, so do not hand them out.
  if (!saved)
    throw ctx.error("BAD_REQUEST", { error: "invalid_grant", error_description: "The grant ended during issuance." });
  return tokens;
}

export const OAUTH_GRANT_REVOCATION = "mantle-oauth-grant-revocation";
type GrantRevocationOptions = {
  managedGrants?: boolean;
  onGrantEnded?: (userId: string, clientId?: string) => Promise<void> | void;
};
const hostTold = (context: AuthContext) =>
  (
    context.options.plugins?.find(plugin => plugin.id === OAUTH_GRANT_REVOCATION) as
      | { options?: GrantRevocationOptions }
      | undefined
  )?.options?.onGrantEnded;
const grantEnded = (context: AuthContext, userId: string, clientId?: string) => hostTold(context)?.(userId, clientId);
/** Password resets (all channels) and an admin password change: the old credential may be compromised, so every session ends too. */
const RESETS = [
  "/reset-password",
  "/email-otp/reset-password",
  "/phone-number/reset-password",
  "/admin/set-user-password",
];
const ENDING = [...RESETS, "/change-password", "/admin/ban-user", "/admin/update-user", "/admin/revoke-user-sessions"];
type EndingContext = { path?: string; body?: unknown; query?: unknown; context: AuthContext };
// Per request: Better Auth shares `ctx.context` between an endpoint's database hooks and its after hooks.
/** The user an ending action acts on, resolved at its first write that names one. */
const acting = new WeakMap<object, string>();
const toldOf = new WeakMap<object, Set<string>>();
const resolving = new WeakSet<object>();
async function actingUser(ctx: EndingContext) {
  // Resolving can itself write (Better Auth deletes an expired token it reads): that nested write names no one.
  if (!acting.has(ctx.context) && !resolving.has(ctx.context)) {
    resolving.add(ctx.context);
    const userId =
      ctx.path === "/change-password"
        ? (ctx.body as { revokeOtherSessions?: unknown } | undefined)?.revokeOtherSessions === true
          ? ctx.context.session?.user.id
          : undefined
        : await endingUser(ctx).finally(() => resolving.delete(ctx.context));
    // Only a resolved user is kept: a later write may still name one.
    if (typeof userId === "string" && userId) acting.set(ctx.context, userId);
  }
  return acting.get(ctx.context);
}
/** Tells the host of each user once per request. */
async function tell(ctx: EndingContext, userId: string) {
  const told = toldOf.get(ctx.context) ?? new Set<string>();
  toldOf.set(ctx.context, told);
  if (told.has(userId)) return;
  told.add(userId);
  try {
    await grantEnded(ctx.context, userId);
  } catch (error) {
    told.delete(userId);
    throw error;
  }
}
/** Better Auth's email-proof sign-ins: on an unverified user they delete its accounts and sessions (revokeUnprovenAccountAccess). */
const PROVING = ["/sign-in/email-otp", "/magic-link/verify"];

/**
 * Add to the Better Auth plugins with the OAuth provider. An `offline_access` grant outlives sign-out and session expiry
 * (as in Better Auth), but a successful password reset, a password change that signs out other devices, an admin ban
 * (`/admin/ban-user`, or `/admin/update-user` setting `banned: true`), an admin session revocation or an admin password
 * change ends every OAuth grant of that user: tokens, consents and unredeemed codes. So does an email OTP or magic-link
 * sign-in attempt on an unverified user: Better Auth strips what was set up before that proof, possibly by someone else
 * who registered the address first, and Mantle ends that party's grants before the attempt is checked.
 *
 * `managedGrants: true` opts in to managed grants (`issueManagedGrant`): it declares their table, so `schema.sql` gains it, and
 * the same events, and a disconnect, end them. Sign-out and session expiry do not.
 *
 * `onGrantEnded(userId, clientId?)` is told (perhaps more than once) before any of these, or a disconnect through
 * `oauthConsents`, ends a user's grants (one client's, or all with no `clientId`): before the action's first write, with
 * the user Better Auth acts on (an OTP reset: once its code is checked). If it throws, the
 * request fails and nothing is ended (an OTP reset's code may be spent). It
 * can run for a request that then fails or is refused: treat it as "stop answering from your own record until you know
 * the change is over", never as proof the grant is gone; a fresh read during the request can still see the grant. It
 * can run inside Better Auth's transaction: read the database there through `getCurrentAdapter`
 * (`@better-auth/core/context`), never a second connection. Better Auth's own endpoints that change a grant (`/oauth2/delete-consent`, `/oauth2/update-consent`,
 * `/oauth2/revoke`, client updates and deletion, user deletion) and session ends do not call it.
 */
// Application seam: applications depend on this. Do not remove or narrow it because Core has no internal use (CONTRIBUTING.md, "Application seams").
export function oauthGrantRevocation(options: GrantRevocationOptions = {}) {
  return {
    id: OAUTH_GRANT_REVOCATION,
    options,
    // The host hears of an ending action before its first write (a throw fails it, inside its transaction where it has
    // one), with the user Better Auth acts on: after its own request rewrites (bearer(), other plugins' hooks).
    init: () => {
      const before = async (_data: unknown, ctx: EndingContext | null) => {
        const userId = ctx && ENDING.includes(ctx.path ?? "") ? await actingUser(ctx) : undefined;
        if (userId) await tell(ctx!, userId);
      };
      return {
        options: {
          databaseHooks: {
            user: { update: { before } },
            session: { delete: { before } },
            account: { create: { before }, update: { before } },
            // A reset link is checked before its row is deleted; an OTP row is consumed before its code is checked, so an OTP
            // reset tells at its session or credential write, for the user named here: before Better Auth's own lookup, so an
            // email or phone change during the request cannot move the tell off the account it resets.
            verification: {
              delete: {
                before: async (data: unknown, ctx: EndingContext | null) => {
                  if (ctx?.path === "/reset-password") await before(data, ctx);
                  else if (ctx && ENDING.includes(ctx.path ?? "")) await actingUser(ctx);
                },
              },
            },
          },
        },
      };
    },
    ...(options.managedGrants ? { schema: MANAGED_SCHEMA } : {}),
    hooks: {
      before: [
        {
          // Better Auth's bulk session delete runs no database hook when its own lookup found no session: told first.
          matcher: ctx => ctx.path === "/admin/revoke-user-sessions",
          handler: createAuthMiddleware(async ctx => {
            const userId = (ctx.body as { userId?: unknown } | undefined)?.userId;
            if (typeof userId === "string" && userId) await tell(ctx, userId);
          }),
        },
        {
          matcher: ctx => PROVING.includes(ctx.path ?? ""),
          handler: createAuthMiddleware(async ctx => {
            // Before the endpoint, while the user is still unverified and the magic-link token is unconsumed: once Better Auth
            // marks the address verified, no later request would tell the pre-registrant's grants apart. A failure here fails
            // the request before verification, so a retry ends them. A failed attempt ends them too: an unverified user's grants
            // are exactly the pre-hijack risk.
            const email =
              ctx.path === "/sign-in/email-otp"
                ? (ctx.body as { email?: unknown } | undefined)?.email
                : await magicLinkEmail(ctx.context, (ctx.query as { token?: unknown } | undefined)?.token);
            const found =
              typeof email === "string" && email
                ? await ctx.context.internalAdapter.findUserByEmail(email.toLowerCase())
                : null;
            if (found && !found.user.emailVerified) await endGrants(ctx.context, found.user.id);
          }),
        },
      ],
      // After the endpoint: its own validation and permission checks have passed and it succeeded.
      after: [
        {
          matcher: ctx => ENDING.includes(ctx.path ?? ""),
          handler: createAuthMiddleware(async ctx => {
            const returned = ctx.context.returned,
              path = ctx.path ?? "";
            if (returned instanceof Error || (returned instanceof Response && !returned.ok)) return;
            // Told at the endpoint's first write; told now if it wrote nothing.
            const userId = await actingUser(ctx);
            if (!userId) return;
            await tell(ctx, userId);
            // Sessions first: a live session (perhaps the attacker's) could otherwise authorize a new grant after endGrants.
            if (RESETS.includes(path)) await ctx.context.internalAdapter.deleteUserSessions(userId);
            await endGrants(ctx.context, userId, undefined, false);
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

/** The user an ending action names before it runs, or none (an update that does not ban). */
async function endingUser(ctx: EndingContext): Promise<unknown> {
  const path = ctx.path ?? "";
  const body = ctx.body as
    | {
        userId?: unknown;
        data?: { banned?: unknown };
        email?: unknown;
        phoneNumber?: unknown;
        token?: unknown;
      }
    | undefined;
  if (path === "/reset-password") {
    // Better Auth reads the token from the body or the query, in that order.
    const token = body?.token || (ctx.query as { token?: unknown } | undefined)?.token;
    return typeof token === "string" && token
      ? (await ctx.context.internalAdapter.findVerificationValue(`reset-password:${token}`))?.value
      : undefined;
  }
  if (path === "/email-otp/reset-password")
    return typeof body?.email === "string"
      ? (await ctx.context.internalAdapter.findUserByEmail(body.email.toLowerCase()))?.user.id
      : undefined;
  if (path === "/phone-number/reset-password")
    return typeof body?.phoneNumber === "string"
      ? // Inside the endpoint's transaction: its connection, never a second one (a one-connection pool would wait forever).
        (
          await (
            await getCurrentAdapter(ctx.context.adapter)
          ).findOne<{ id: string }>({
            model: "user",
            where: [pair("phoneNumber", body.phoneNumber)],
          })
        )?.id
      : undefined;
  // Better Auth coerces an admin body's userId to a string.
  const userId = typeof body?.userId === "number" ? String(body.userId) : body?.userId;
  if (path === "/admin/update-user") return body?.data?.banned === true ? userId : undefined;
  return userId;
}

/** The email a magic-link token names, read without consuming it; the token is stored as the magic-link plugin's `storeToken` says. */
async function magicLinkEmail(context: AuthContext, token: unknown): Promise<unknown> {
  if (typeof token !== "string" || !token) return;
  const store =
    (
      context.options.plugins?.find(plugin => plugin.id === "magic-link") as
        | { options?: { storeToken?: unknown } }
        | undefined
    )?.options?.storeToken ?? "plain";
  const hash =
    typeof store === "object" && store && "hash" in store && typeof store.hash === "function"
      ? (store.hash as (token: string) => Promise<string>)
      : undefined;
  const stored =
    store === "plain"
      ? token
      : hash
        ? await hash(token)
        : store === "hashed"
          ? btoa(
              String.fromCharCode(
                ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))),
              ),
            )
              .replace(/\+/g, "-")
              .replace(/\//g, "_")
              .replace(/=+$/, "")
          : undefined;
  const value =
    stored === undefined ? null : await context.internalAdapter.findVerificationValue(`magic-link:${stored}`);
  try {
    return value ? (JSON.parse(value.value) as { email?: unknown }).email : undefined;
  } catch {
    return;
  }
}

const MANAGED_SCHEMA = {
  [MANAGED]: {
    fields: {
      userId: { type: "string", required: true, references: { model: "user", field: "id" }, index: true },
      clientId: {
        type: "string",
        required: true,
        references: { model: "oauthClient", field: "clientId" },
        index: true,
      },
      scopes: { type: "string[]", required: true },
      resources: { type: "string[]", required: true },
      grantType: { type: "string", required: true },
      issuer: { type: "string", required: true },
      revoked: { type: "date", required: false },
      createdAt: { type: "date", required: true },
      updatedAt: { type: "date", required: true },
    },
  },
} satisfies BetterAuthPlugin["schema"];

/** Ends a user's grants (for one client, or all): consents, managed grants, tokens and unredeemed authorization codes. */
async function endGrants(context: AuthContext, userId: string, clientId?: string, tell = true) {
  if (tell) await grantEnded(context, userId, clientId);
  const db = context.adapter;
  const where = [pair("userId", userId), ...(clientId ? [pair("clientId", clientId)] : [])];
  // Delete first: even if cleanup fails, every issued JWT fails the live-grant check immediately.
  await db.deleteMany({ model: "oauthConsent", where });
  const live = [...where, { field: "revoked", value: null }];
  if (managedGrants(context.options))
    await db.updateMany({ model: MANAGED, where: live, update: { revoked: new Date() } });
  for (const model of ["oauthRefreshToken", "oauthAccessToken"])
    await db.updateMany({ model, where: live, update: { revoked: new Date() } });
  // An unredeemed code would mint a new token lineage after reconsent.
  const code = (v: string) => {
    const x = authCode(v);
    return x?.userId === userId && (!clientId || x.query.client_id === clientId);
  };
  // Narrow by user, or by code type when the user id exceeds the adapter's search length limit; `code` matches exactly.
  const user = JSON.stringify(userId),
    term = likeTooLong(`%${escapeLike(user)}%`) ? '"type":"authorization_code"' : user;
  const codes = [{ field: "value", operator: "contains" as const, value: term }];
  for (let after: string | undefined; ; ) {
    const page = await db.findMany<{ id: string; value: string }>({
      model: "verification",
      where: after ? [...codes, { field: "id", operator: "gt" as const, value: after }] : codes,
      limit: 100,
      sortBy: { field: "id", direction: "asc" },
    });
    const ids = page.filter(v => code(v.value)).map(v => v.id);
    if (ids.length)
      await db.deleteMany({ model: "verification", where: [{ field: "id", operator: "in", value: ids }] });
    if (page.length < 100) break;
    after = page.at(-1)!.id;
  }
}

/** A verification value that is an authorization code, with its user and client; else undefined. */
function authCode(text: string): { userId: string; query: { client_id: string } } | undefined {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  return value?.type === "authorization_code" &&
    typeof value.userId === "string" &&
    typeof value.query?.client_id === "string"
    ? value
    : undefined;
}

export interface OAuthConsentRequest {
  readonly clientName: string;
  readonly redirectUri: string;
  readonly scopes: readonly string[];
  readonly oauthQuery: string;
}
export interface OAuthConsentInfo {
  readonly id: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly scopes: readonly string[];
}

/** Signed-query and consent APIs over the same application-owned instance and adapter (including renamed tables). */
export function oauthConsents(auth: AuthInstance & { handler(request: Request): Promise<Response> }) {
  const context = async () => (await auth.$context) as AuthContext;
  return {
    getOAuthConsentRequest: async (request: Request): Promise<OAuthConsentRequest | null> => {
      const url = new URL(request.url),
        clientId = url.searchParams.get("client_id");
      if (!clientId || !url.search) return null;
      const api = auth.api as unknown as {
        getOAuthClientPublicPrelogin(input: {
          headers: Headers;
          body: { client_id: string; oauth_query: string };
        }): Promise<{ client_name?: string; redirect_uris?: string[] }>;
      };
      const oauthQuery = url.search.slice(1);
      const client = await api.getOAuthClientPublicPrelogin({
        headers: request.headers,
        body: { client_id: clientId, oauth_query: oauthQuery },
      });
      return {
        clientName: client.client_name ?? clientId,
        redirectUri: url.searchParams.get("redirect_uri") ?? client.redirect_uris?.[0] ?? "",
        scopes: (url.searchParams.get("scope") ?? "").split(/\s+/).filter(Boolean),
        oauthQuery,
      };
    },
    completeOAuthConsent: async (request: Request, accept: boolean): Promise<string> => {
      const oauth_query = (await request.formData()).get("oauth_query");
      if (typeof oauth_query !== "string" || !oauth_query)
        throw new ContractError("INPUT_VALIDATION_FAILED", "Missing signed authorization request.");
      const headers = new Headers(request.headers);
      headers.set("content-type", "application/json");
      headers.delete("content-length");
      const response = await auth.handler(
        new Request(new URL(`${auth.options.basePath ?? "/api/auth"}/oauth2/consent`, request.url).href, {
          method: "POST",
          headers,
          body: JSON.stringify({ accept, oauth_query }),
        }),
      );
      const body = (await response.json()) as { url?: unknown };
      if (!response.ok || typeof body.url !== "string")
        throw new ContractError("INPUT_VALIDATION_FAILED", "Invalid authorization request.");
      return body.url;
    },
    listOAuthConsents: async (userId: string): Promise<OAuthConsentInfo[]> => {
      const { exec, param, table, column } = nativeAuthRead(auth.options);
      const c = (field: string) => `c.${column("oauthConsent", field)}`,
        client = (field: string) => `client.${column("oauthClient", field)}`;
      const { rows } = await exec(
        `SELECT ${c("id")} AS id, ${c("clientId")} AS "clientId", COALESCE(${client("name")}, ${c("clientId")}) AS "clientName", ${c("scopes")} AS scopes
        FROM ${table("oauthConsent")} c LEFT JOIN ${table("oauthClient")} client ON ${client("clientId")} = ${c("clientId")}
        WHERE ${c("userId")} = ${param(1)} ORDER BY ${c("updatedAt")} DESC, ${c("id")} ASC`,
        [userId],
      );
      if (managedGrants(auth.options)) {
        // Managed grants are listed once per client (one row for all its resources, with their scopes), under a prefixed id; a
        // client with a consent is already listed.
        const g = (field: string) => `g.${column(MANAGED, field)}`;
        const managed = await exec(
          `SELECT ${MANAGED_ID} || ${g("id")} AS id, ${g("clientId")} AS "clientId", COALESCE(${client("name")}, ${g("clientId")}) AS "clientName", ${g("scopes")} AS scopes
          FROM ${table(MANAGED)} g LEFT JOIN ${table("oauthClient")} client ON ${client("clientId")} = ${g("clientId")}
          WHERE ${g("userId")} = ${param(1)} AND ${g("revoked")} IS NULL ORDER BY ${g("updatedAt")} DESC, ${g("id")} ASC`,
          [userId],
        );
        const consented = new Set(rows.map(row => row.clientId));
        for (const row of managed.rows) {
          if (consented.has(row.clientId)) continue;
          const listed = rows.find(x => x.clientId === row.clientId);
          if (!listed) rows.push(row);
          else listed.scopes = [...new Set([...(array(listed.scopes) ?? []), ...(array(row.scopes) ?? [])])];
        }
      }
      return rows.map(row => ({
        id: row.id as string,
        clientId: row.clientId as string,
        clientName: row.clientName as string,
        scopes: array(row.scopes) ?? [],
      }));
    },
    revokeOAuthConsent: async (userId: string, consentId: string): Promise<boolean> => {
      const ctx = await context();
      const managed = consentId.startsWith(MANAGED_PREFIX) && managedGrants(auth.options);
      const grant = await ctx.adapter.findOne<{ clientId: string }>(
        managed
          ? {
              model: MANAGED,
              where: [
                pair("id", consentId.slice(MANAGED_PREFIX.length)),
                pair("userId", userId),
                { field: "revoked", value: null },
              ],
            }
          : { model: "oauthConsent", where: [pair("id", consentId), pair("userId", userId)] },
      );
      if (!grant) return false;
      await endGrants(ctx, userId, grant.clientId);
      return true;
    },
  };
}

/** Optional scheduled storage hygiene, not boot work or an authorization rule. Owned/CIMD clients survive. */
export async function pruneLegacyOAuthClients(auth: AuthInstance): Promise<number> {
  const { adapter } = (await auth.$context) as AuthContext;
  return adapter.deleteMany({
    model: "oauthClient",
    where: [
      { field: "clientDiscoveryId", value: null },
      { field: "userId", value: null },
      { field: "referenceId", value: null },
      { field: "createdAt", operator: "lt", value: new Date(Date.now() - 90 * 86400_000) },
    ],
  });
}
