import { fixtureCaller } from "./apps/fixtures.js";
/**
 * resolveCaller / authLoader against a REAL Better Auth instance: emailOTP sign-in, admin plugin (role/banned), jwt and
 * oauthProvider, on the native d1Adapter over a bun:sqlite D1 shim. The auth handler is also served over a local HTTP
 * port for the OAuth authorization flow and remote-JWKS fixtures.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { generateOrThrow, writeGenerated } from "./apps/link.js";
import { authenticatedAs } from "../src/testing/index.js";
import { fieldsOf, rolesOf } from "../src/kernel/caller-identity.js";
import type { BetterAuthOptions } from "better-auth/types";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { betterAuth } from "better-auth/minimal";
import {
  admin as adminFunction,
  bearer,
  customSession,
  emailOTP,
  jwt,
  magicLink,
  phoneNumber,
} from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements } from "better-auth/plugins/admin/access";
import { oauthProvider } from "@better-auth/oauth-provider";
import {
  oauthGrantExtension,
  oauthGrantRevocation,
  oauthConsents,
  pruneLegacyOAuthClients,
} from "../src/auth/oauth.js";
import { authRoutes, loopbackClientsAreNative, normalizeAuthResponseCookies } from "../src/auth/routes.js";
import { ContractError } from "../src/kernel/contracts.js";
import { authLoader, resolveCaller, type AuthInstance } from "../src/auth/caller.js";
import { d1Adapter } from "../src/auth/adapter.js";
import { authSchemaSql } from "../src/infrastructure/authSchema.js";
import { d1Shim } from "./apps/d1-shim.js";
import {
  FORGED,
  inFlight,
  ISSUER,
  JWT_BEARER,
  managedGrantTestExtension,
  managedTokenRequest,
} from "./apps/managed-grant.js";
import { mcpInit } from "./mcp-wire.js";

const AUDIENCE = "https://api.example.test/mcp";
/** A second resource of the same authorization server, configured with managed grants. */
const OTHER_AUDIENCE = "https://api.example.test/admin/mcp";
const servers: { stop(force?: boolean): void }[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});

type App = Awaited<ReturnType<typeof makeApp>>;

async function makeApp(
  options: {
    cookiePrefix?: string;
    sessionTokenName?: string;
    sessionCache?: boolean;
    customAdmin?: boolean;
    additionalFields?: NonNullable<BetterAuthOptions["user"]>["additionalFields"];
    derivedRegion?: boolean;
    localOnly?: boolean;
    disableOtpSignUp?: boolean;
    magicLinkStore?: "plain" | "hashed";
    fullBaseURL?: boolean;
    basePath?: string;
    jwtOptions?: (baseURL: string) => Parameters<typeof jwt>[0];
    /** `oauthGrantRevocation({ managedGrants: true })`. */
    managedGrants?: boolean;
    /** `oauthGrantRevocation({ onGrantEnded })`. */
    onGrantEnded?: (userId: string, clientId?: string) => void;
    /** Better Auth's `bearer()` plugin. */
    bearer?: boolean;
    /** Adds the test extension grants (tests/apps/managed-grant.ts). */
    extensionGrants?: boolean;
    allowPublicClientPrelogin?: boolean;
  } = {},
) {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys = ON");
  const otps: { email: string; otp: string }[] = [],
    resets: string[] = [],
    phoneOtps: string[] = [],
    links: string[] = [];
  const statements: string[] = [],
    native = d1Shim(sqlite);
  // Serve the handler first: baseURL (and so the JWKS URL and token issuer) must name the real port.
  let handle: (request: Request) => Promise<Response> = async () => new Response("not ready", { status: 503 });
  const server = options.localOnly
    ? undefined
    : Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => handle(request) });
  if (server) servers.push(server);
  const origin = `http://127.0.0.1:${server?.port ?? 3000}`;
  const basePath = options.basePath ?? "/api/auth";
  const baseURL = `${origin}${basePath}`;
  const cache = new Map<string, string>();
  let cacheBroken = false;
  const ac = createAccessControl(defaultStatements);
  const betterAuthOptions = {
    user: { additionalFields: options.additionalFields },
    ...(options.sessionCache
      ? {
          verification: { storeInDatabase: true },
          session: { storeSessionInDatabase: true },
          secondaryStorage: {
            get: async (key: string) => cache.get(key) ?? null,
            set: async (key: string, value: string) => {
              if (cacheBroken) throw new Error("cache unavailable");
              cache.set(key, value);
            },
            delete: async (key: string) => {
              if (cacheBroken) throw new Error("cache unavailable");
              cache.delete(key);
            },
            getAndDelete: async () => {
              throw new Error("verification must remain in database");
            },
            increment: async () => {
              throw new Error("verification must remain in database");
            },
          },
        }
      : {}),
    ...(options.fullBaseURL ? { baseURL } : { baseURL: origin, basePath }),
    secret: "test-secret-test-secret-test-secret-0123456789",
    database: d1Adapter({
      prepare: sql => {
        statements.push(sql);
        return native.prepare(sql);
      },
    }),
    disabledPaths: ["/token"],
    emailAndPassword: {
      enabled: true,
      sendResetPassword: async ({ token }: { token: string }) => {
        resets.push(token);
      },
    },
    advanced: {
      ...(options.cookiePrefix ? { cookiePrefix: options.cookiePrefix } : {}),
      ...(options.sessionTokenName ? { cookies: { session_token: { name: options.sessionTokenName } } } : {}),
    },
    plugins: [
      ...(options.derivedRegion
        ? [customSession(async ({ user, session }) => ({ user: { ...user, region: ["TW"] }, session }))]
        : []),
      emailOTP({
        disableSignUp: options.disableOtpSignUp,
        sendVerificationOTP: async ({ email, otp }) => {
          otps.push({ email, otp });
        },
      }),
      phoneNumber({
        sendOTP: () => {},
        sendPasswordResetOTP: async ({ code }) => {
          phoneOtps.push(code);
        },
      }),
      magicLink({
        storeToken: options.magicLinkStore ?? "plain",
        sendMagicLink: async ({ token }) => {
          links.push(token);
        },
      }),
      options.customAdmin
        ? adminFunction({ adminRoles: ["admin"], ac, roles: { admin: ac.newRole(defaultStatements) } })
        : adminFunction(),
      jwt({ disableSettingJwtHeader: true, ...options.jwtOptions?.(baseURL) }),
      ...(options.bearer ? [bearer()] : []),
      oauthGrantRevocation({ managedGrants: options.managedGrants, onGrantEnded: options.onGrantEnded }),
      oauthProvider({
        loginPage: "/sign-in",
        consentPage: "/oauth/consent",
        extensions: [oauthGrantExtension, ...(options.extensionGrants ? [managedGrantTestExtension] : [])],
        scopes: ["mcp", "openid", "offline_access"],
        resources: options.managedGrants ? [AUDIENCE, OTHER_AUDIENCE] : [AUDIENCE],
        enforcePerClientResources: false,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        allowPublicClientPrelogin: options.allowPublicClientPrelogin ?? false,
      }),
    ],
  };
  for (const text of authSchemaSql(betterAuthOptions as never, "sqlite")) sqlite.run(text);
  const auth = betterAuth(betterAuthOptions);
  handle = async request => {
    if (new URL(request.url).pathname === "/external-jwks") {
      const keys = sqlite.query("SELECT id, publicKey, alg FROM jwks").all() as {
        id: string;
        publicKey: string;
        alg: string;
      }[];
      return Response.json({ keys: keys.map(key => ({ ...JSON.parse(key.publicKey), kid: key.id, alg: key.alg })) });
    }
    return auth.handler(request);
  };
  let loads = 0;
  const loader = authLoader(async () => {
    loads++;
    return auth as unknown as AuthInstance;
  }, options.cookiePrefix ?? "better-auth");
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    auth.handler(
      new Request(`${baseURL}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin, ...headers },
        body: JSON.stringify(body),
      }),
    );
  /** Email OTP sign-in through the real handler; returns the Cookie header and the user id. */
  async function signIn(email = "ada@example.test") {
    expect((await post("/email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(200);
    const otp = otps.findLast(entry => entry.email === email)!.otp;
    const response = await post("/sign-in/email-otp", { email, otp });
    expect(response.status).toBe(200);
    const cookie = response.headers
      .getSetCookie()
      .map(line => line.split(";")[0])
      .join("; ");
    const body = (await response.json()) as { user: { id: string } };
    return { cookie, userId: body.user.id, setCookies: response.headers.getSetCookie() };
  }
  const request = (headers: Record<string, string> = {}) => new Request(`${origin}/some/route`, { headers });
  return {
    sqlite,
    auth,
    loader,
    post,
    signIn,
    request,
    baseURL,
    resets,
    otps,
    phoneOtps,
    links,
    origin,
    loads: () => loads,
    breakCache: () => {
      cacheBroken = true;
    },
    cache,
    statements,
  };
}

describe("resolveCaller: session cookie", () => {
  test("3. email OTP sign-in -> user caller with session id and user role", async () => {
    const app = await makeApp();
    const { cookie, userId } = await app.signIn();
    const sessionId = (app.sqlite.query("SELECT id FROM session WHERE userId = ?").get(userId) as { id: string }).id;
    const caller = await resolveCaller(app.request({ cookie }), app.loader);
    expect(caller).toEqual(
      fixtureCaller({
        kind: "user",
        subject: userId,
        role: "user",
        admin: false,
        scopes: [],
        credential: "session",
        credentialId: sessionId,
        clientId: null,
      }),
    );
    expect(app.loads()).toBe(1);
  });

  test("5b. auth.api.revokeSession revokes it too", async () => {
    const app = await makeApp();
    const { cookie } = await app.signIn();
    const headers = new Headers({ cookie });
    const token = decodeURIComponent(cookie.split("=")[1]!).split(".")[0]!;
    await app.auth.api.revokeSession({ headers, body: { token } });
    expect(await resolveCaller(app.request({ cookie }), app.loader)).toEqual({ kind: "anonymous" });
  });

  test("6b. admin plugin banUser revokes the user's sessions -> anonymous", async () => {
    const app = await makeApp();
    const { cookie, userId } = await app.signIn();
    const admin = await app.signIn("root@example.test");
    app.sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [
      (app.sqlite.query("SELECT id FROM user WHERE email = 'root@example.test'").get() as { id: string }).id,
    ]);
    await app.auth.api.banUser({ headers: new Headers({ cookie: admin.cookie }), body: { userId } });
    expect(await resolveCaller(app.request({ cookie }), app.loader)).toEqual({ kind: "anonymous" });
  });

  test("7. authLoader refuses a mismatched cookiePrefix and a renamed session cookie; a retried get re-runs load", async () => {
    const app = await makeApp();
    let calls = 0;
    const mismatched = authLoader(async () => {
      calls++;
      return app.auth as unknown as AuthInstance;
    }, "app");
    await expect(mismatched.get()).rejects.toThrow(/cookiePrefix 'app'/);
    await expect(mismatched.get()).rejects.toThrow(/cookiePrefix 'app'/);
    expect(calls).toBe(2);
    const renamed = await makeApp({ sessionTokenName: "my_session" });
    let renamedCalls = 0;
    const loader = authLoader(async () => {
      renamedCalls++;
      return renamed.auth as unknown as AuthInstance;
    });
    await expect(loader.get()).rejects.toThrow(/session_token\.name/);
    await expect(loader.get()).rejects.toThrow(/session_token\.name/);
    expect(renamedCalls).toBe(2);
  });

  test("one primary result is the authority snapshot; a later revoke applies to the next request", async () => {
    const app = await makeApp(),
      { cookie, userId } = await app.signIn();
    let revoked = false;
    const instance: AuthInstance = {
      options: app.auth.options,
      $context: app.auth.$context,
      api: {
        getSession: async input => {
          const result = await app.auth.api.getSession(input);
          if (!revoked) {
            app.sqlite.run("DELETE FROM session");
            revoked = true;
          }
          return result;
        },
      },
    };
    const loader = authLoader(async () => instance);
    app.statements.length = 0;
    expect(await resolveCaller(app.request({ cookie }), loader)).toMatchObject({ kind: "user", subject: userId });
    expect(app.statements.filter(text => /^\s*(SELECT|WITH)\b/i.test(text))).toHaveLength(2);
    expect(await resolveCaller(app.request({ cookie }), loader)).toEqual({ kind: "anonymous" });
  });

  test("real SDK refresh cookies survive merged headers; revocation wins over the secondary snapshot", async () => {
    const app = await makeApp({ sessionCache: true }),
      { cookie } = await app.signIn();
    app.sqlite.run("UPDATE session SET expiresAt = ?", [new Date(Date.now() + 60_000).toISOString()]);
    for (const [key, text] of app.cache) {
      const value = JSON.parse(text);
      if (value.session) {
        value.session.expiresAt = new Date(Date.now() + 60_000).toISOString();
        app.cache.set(key, JSON.stringify(value));
      }
    }
    let revoked = false;
    const instance: AuthInstance = {
      options: app.auth.options,
      $context: app.auth.$context,
      api: {
        getSession: async input => {
          const result = await app.auth.api.getSession(input);
          if (revoked) app.sqlite.run("DELETE FROM session");
          const headers = new Headers({
            "set-cookie": `${result.headers.getSetCookie().join(", ")}, state=fixture; Path=/; Expires=Wed, 21 Oct 2030 07:28:00 GMT`,
          });
          return { ...result, headers };
        },
      },
    };
    const loader = authLoader(async () => instance),
      responseHeaders = new Headers({ "set-cookie": "existing=fixture; Path=/" });
    expect((await resolveCaller(app.request({ cookie }), loader, { responseHeaders })).kind).toBe("user");
    expect(responseHeaders.getSetCookie()).toHaveLength(3);
    expect(responseHeaders.getSetCookie()[2]).toBe("state=fixture; Path=/; Expires=Wed, 21 Oct 2030 07:28:00 GMT");
    revoked = true;
    const denied = new Headers();
    expect(await resolveCaller(app.request({ cookie }), loader, { responseHeaders: denied })).toEqual({
      kind: "anonymous",
    });
    expect(denied.has("set-cookie")).toBe(false);
  });
});

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const REDIRECT = "https://client.example.test/callback";

/** An authorization request with PKCE; the location is the consent page, or the client callback with a code when consent exists. */
async function authorize(app: App, cookie: string, clientId: string, scope: string) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope,
    state: "s1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: AUDIENCE,
  });
  const response = await fetch(`${app.baseURL}/oauth2/authorize?${query}`, { headers: { cookie }, redirect: "manual" });
  return { location: response.headers.get("location") ?? "", verifier };
}
const exchange = (app: App, clientId: string, code: string, verifier: string) =>
  fetch(`${app.baseURL}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: AUDIENCE,
    }),
  });

/** The official authorization-code + PKCE flow against the live instance; returns the access token. */
async function oauthAccessToken(
  app: App,
  cookie: string,
  scope = "mcp",
  proof?: (url: string, method: string, token?: string) => Promise<string>,
  skipConsent = false,
) {
  const registered = await app.post("/oauth2/register", {
    client_name: "test",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
    grant_types: scope.includes("offline_access") ? ["authorization_code", "refresh_token"] : ["authorization_code"],
    response_types: ["code"],
    scope,
  });
  expect(registered.status).toBe(201);
  const client = (await registered.json()) as { client_id: string };

  if (skipConsent)
    await (await app.auth.$context).adapter.update({
      model: "oauthClient",
      where: [{ field: "clientId", value: client.client_id }],
      update: { skipConsent: true },
    });

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    scope,
    state: "s1",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: AUDIENCE,
  });
  const authorize = await fetch(`${app.baseURL}/oauth2/authorize?${query}`, {
    headers: { cookie },
    redirect: "manual",
  });
  const consentUrl = authorize.headers.get("location") ?? "";
  if (!skipConsent) expect(consentUrl).toContain("/oauth/consent?");
  const consent = oauthConsents(app.auth as unknown as AuthInstance & { handler(request: Request): Promise<Response> });
  const location = skipConsent
    ? consentUrl
    : await consent.completeOAuthConsent(
        new Request(`${app.baseURL}/oauth/consent`, {
          method: "POST",
          headers: { cookie, origin: new URL(app.baseURL).origin, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ oauth_query: new URL(consentUrl, app.baseURL).search.slice(1) }).toString(),
        }),
        true,
      );
  expect(location).toStartWith(REDIRECT);
  const code = new URL(location).searchParams.get("code")!;
  expect(code).toBeTruthy();
  const exchange = await fetch(`${app.baseURL}/oauth2/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(proof ? { DPoP: await proof(`${app.baseURL}/oauth2/token`, "POST") } : {}),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: AUDIENCE,
    }),
  });
  const token = (await exchange.json()) as { access_token?: string; refresh_token?: string; scope?: string };
  expect(exchange.status, JSON.stringify(token)).toBe(200);
  return {
    accessToken: token.access_token!,
    refreshToken: token.refresh_token,
    clientId: client.client_id,
    scope: token.scope,
  };
}

describe("resolveCaller: OAuth bearer", () => {
  const bearer = (app: App, token: string) => app.request({ authorization: `Bearer ${token}` });
  const code = (promise: Promise<unknown>) =>
    promise.then(
      () => "resolved",
      (error: unknown) => (error instanceof ContractError ? error.code : `other: ${String(error)}`),
    );

  test.each([
    ["origin + basePath (shipped app-shell)", {}],
    ["full-path baseURL", { fullBaseURL: true }],
    ["custom auth path", { basePath: "/identity" }],
    [
      "custom JWT issuer and JWKS path",
      { jwtOptions: () => ({ jwt: { issuer: "https://issuer.example.test" }, jwks: { jwksPath: "/keys" } }) },
    ],
    [
      "remote JWKS URL",
      {
        jwtOptions: (baseURL: string) => ({
          jwks: { remoteUrl: `${new URL(baseURL).origin}/external-jwks`, keyPairConfig: { alg: "EdDSA" as const } },
        }),
      },
    ],
  ] as const)("issued bearer uses authoritative issuer and JWKS: %s", async (_name, options) => {
    const app = await makeApp(options),
      { cookie, userId } = await app.signIn();
    const { accessToken } = await oauthAccessToken(app, cookie);
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1]!, "base64url").toString());
    expect(await resolveCaller(bearer(app, accessToken), app.loader, { audience: AUDIENCE })).toMatchObject({
      subject: userId,
      issuer: claims.iss,
    });

    // Same valid signing key and live grant: only the issuer is wrong.
    const resigned = await app.auth.api.signJWT({ body: { payload: claims } });
    expect(await resolveCaller(bearer(app, resigned.token), app.loader, { audience: AUDIENCE })).toMatchObject({
      subject: userId,
    });
    const wrong = await app.auth.api.signJWT({
      body: { payload: { ...claims, iss: "https://wrong-issuer.example.test" } },
    });
    expect(JSON.parse(Buffer.from(wrong.token.split(".")[1]!, "base64url").toString())).toEqual({
      ...claims,
      iss: "https://wrong-issuer.example.test",
    });
    const failure = await resolveCaller(bearer(app, wrong.token), app.loader, { audience: AUDIENCE }).catch(
      error => error,
    );
    expect(failure).toMatchObject({ code: "UNAUTHENTICATED" });
  });

  test("local JWKS stay in process and refresh when the issuer rotates keys", async () => {
    const app = await makeApp(),
      { cookie, userId } = await app.signIn();
    const { accessToken } = await oauthAccessToken(app, cookie);
    const keys = spyOn(app.auth.api, "getJwks");
    const fetch = spyOn(globalThis, "fetch");
    const resolve = (token: string) => resolveCaller(bearer(app, token), app.loader, { audience: AUDIENCE });
    try {
      expect(await resolve(accessToken)).toMatchObject({ subject: userId, credential: "oauth" });
      expect(await resolve(accessToken)).toMatchObject({ subject: userId });
      expect(keys).toHaveBeenCalledTimes(1);

      app.sqlite.run("DELETE FROM jwks");
      const { accessToken: rotated } = await oauthAccessToken(app, cookie);
      expect(await resolve(rotated)).toMatchObject({ subject: userId });
      expect(keys).toHaveBeenCalledTimes(2);
      expect(
        fetch.mock.calls.some(([input]) => (input instanceof Request ? input.url : String(input)).endsWith("/jwks")),
      ).toBe(false);
    } finally {
      fetch.mockRestore();
      keys.mockRestore();
    }
  });

  test("local JWKS verification preserves the resource verifier's scope grammar", async () => {
    const app = await makeApp();
    const { cookie } = await app.signIn();
    const { accessToken } = await oauthAccessToken(app, cookie);
    const claims = JSON.parse(Buffer.from(accessToken.split(".")[1]!, "base64url").toString());
    for (const scope of [[], "", "mcp\tmcp"]) {
      const { token } = await app.auth.api.signJWT({ body: { payload: { ...claims, scope } } });
      await expect(resolveCaller(bearer(app, token), app.loader, { audience: AUDIENCE })).rejects.toMatchObject({
        code: "UNAUTHENTICATED",
      });
    }
  });

  test("app-shell issued bearer discovers MCP and lists Admin tools", async () => {
    const app = await makeApp(),
      { cookie, userId } = await app.signIn();
    app.sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [userId]);
    const { accessToken } = await oauthAccessToken(app, cookie);
    const files = await generateOrThrow("bun-sqlite", [
      {
        sourceId: "oauth-mcp.yaml",
        text: `apiVersion: cms.mantle.aotter.net/v2
kind: View
metadata: {name: admin-check}
spec: {surface: admin, sql: 'SELECT 1 AS answer'}
`,
      },
    ]);
    const dir = await mkdtemp(resolve(import.meta.dir, ".oauth-mcp-"));
    try {
      await writeGenerated(dir, files);
      const { mcp } = await import(resolve(dir, "mcp.ts"));
      const handle = mcp({
        db: () => app.sqlite,
        caller: (request: Request) => resolveCaller(request, app.loader, { audience: AUDIENCE }),
      });
      const call = async (method: string, params = {}) => {
        const response = await handle(
          new Request(
            `${app.origin}/mcp/admin`,
            mcpInit(
              { jsonrpc: "2.0", id: 1, method, params },
              {
                headers: {
                  authorization: `Bearer ${accessToken}`,
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                },
              },
            ),
          ),
          {},
        );
        expect(response.status).toBe(200);
        const text = await response.text();
        return JSON.parse(text.startsWith("event:") ? text.split("data: ")[1]!.split("\n")[0]! : text);
      };
      expect((await call("server/discover")).result.supportedVersions).toEqual(["2026-07-28"]);
      expect((await call("tools/list")).result.tools.map((tool: { name: string }) => tool.name)).toEqual([
        "admin_check",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("9. real access token -> oauth user caller; role re-read; wrong audience / garbage / banned / no audience option -> UNAUTHENTICATED", async () => {
    const app = await makeApp();
    const { cookie, userId } = await app.signIn();
    const { accessToken, clientId } = await oauthAccessToken(app, cookie);
    expect(accessToken.split(".")).toHaveLength(3);

    const caller = await resolveCaller(bearer(app, accessToken), app.loader, { audience: AUDIENCE });
    expect(caller).toMatchObject({
      kind: "user",
      subject: userId,
      role: "user",
      admin: false,
      scopes: ["mcp"],
      credential: "oauth",
      clientId,
      issuer: expect.any(String),
    });
    expect((caller as { credentialId: string | null }).credentialId).toBeTruthy();

    app.sqlite.run("UPDATE user SET role = 'editor' WHERE id = ?", [userId]);
    expect(await resolveCaller(bearer(app, accessToken), app.loader, { audience: AUDIENCE })).toMatchObject({
      role: "editor",
    });
    app.sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [userId]);
    expect(await resolveCaller(bearer(app, accessToken), app.loader, { audience: AUDIENCE })).toMatchObject({
      role: "admin",
    });

    expect(
      await code(resolveCaller(bearer(app, accessToken), app.loader, { audience: "https://other.example.test/mcp" })),
    ).toBe("UNAUTHENTICATED");
    expect(await code(resolveCaller(bearer(app, "not.a.jwt"), app.loader, { audience: AUDIENCE }))).toBe(
      "UNAUTHENTICATED",
    );
    expect(await code(resolveCaller(bearer(app, accessToken), app.loader))).toBe("UNAUTHENTICATED");
    expect(
      await code(
        resolveCaller(bearer(app, accessToken), app.loader, { audience: [AUDIENCE, "https://other.example.test/mcp"] }),
      ),
    ).toBe("resolved");

    app.sqlite.run("UPDATE user SET banned = 1 WHERE id = ?", [userId]);
    expect(await code(resolveCaller(bearer(app, accessToken), app.loader, { audience: AUDIENCE }))).toBe(
      "UNAUTHENTICATED",
    );
    app.sqlite.run("DELETE FROM user WHERE id = ?", [userId]);
    expect(await code(resolveCaller(bearer(app, accessToken), app.loader, { audience: AUDIENCE }))).toBe(
      "UNAUTHENTICATED",
    );
  });

  test("a Bearer header wins over a session cookie (an invalid token is never anonymous)", async () => {
    const app = await makeApp();
    const { cookie } = await app.signIn();
    expect(
      await code(
        resolveCaller(app.request({ cookie, authorization: "Basic junk" }), app.loader, { audience: AUDIENCE }),
      ),
    ).toBe("UNAUTHENTICATED");
    expect(
      await code(
        resolveCaller(app.request({ cookie, authorization: "Bearer junk" }), app.loader, { audience: AUDIENCE }),
      ),
    ).toBe("UNAUTHENTICATED");
  });
});

describe("OAuth grant revocation and consent routes", () => {
  test("revoke rejects issued JWT and does not resurrect it on reconsent", async () => {
    const app = await makeApp();
    const { cookie, userId } = await app.signIn();
    const { accessToken, clientId } = await oauthAccessToken(app, cookie);
    const request = app.request({ authorization: `Bearer ${accessToken}` });
    expect(await resolveCaller(request, app.loader, { audience: AUDIENCE, scopes: ["mcp"] })).toMatchObject({
      subject: userId,
    });
    await expect(resolveCaller(request, app.loader, { audience: AUDIENCE, scopes: ["other"] })).rejects.toMatchObject({
      code: "AUTH_DENIED",
    });
    const consents = oauthConsents(
      app.auth as unknown as AuthInstance & { handler(request: Request): Promise<Response> },
    );
    const [consent] = await consents.listOAuthConsents(userId);
    expect(consent!.clientId).toBe(clientId);
    app.sqlite.run("UPDATE oauthConsent SET referenceId = ? WHERE id = ?", ["other-reference", consent!.id]);
    await expect(resolveCaller(request, app.loader, { audience: AUDIENCE })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    app.sqlite.run("UPDATE oauthConsent SET referenceId = NULL WHERE id = ?", [consent!.id]);
    expect(await consents.revokeOAuthConsent("someone-else", consent!.id)).toBe(false);
    expect(await consents.revokeOAuthConsent(userId, consent!.id)).toBe(true);
    await expect(resolveCaller(request, app.loader, { audience: AUDIENCE })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    const { adapter } = await app.auth.$context;
    await adapter.create({
      model: "oauthConsent",
      data: { clientId, userId, scopes: ["mcp"], resources: [AUDIENCE], createdAt: new Date(), updatedAt: new Date() },
    });
    await expect(resolveCaller(request, app.loader, { audience: AUDIENCE })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });
  test("revoking a consent for long client and user ids ends only that client's unredeemed codes", async () => {
    const app = await makeApp();
    const { userId } = await app.signIn();
    const { adapter } = await app.auth.$context;
    const now = new Date(),
      expiresAt = new Date(Date.now() + 60_000);
    const longUser = `user_${"x".repeat(55)}`;
    await adapter.create({
      model: "user",
      data: {
        id: longUser,
        name: "Long",
        email: "long@example.test",
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      forceAllowId: true,
    });
    const long = "https://client.example.com/oauth/client-metadata.json";
    for (const clientId of [long, "other-client"])
      await adapter.create({
        model: "oauthClient",
        data: { clientId, name: clientId, redirectUris: [REDIRECT], createdAt: now, updatedAt: now },
      });
    // More than one page of codes (100 rows) for the long user id.
    const codes = [userId, longUser].flatMap(user =>
      [long, ...Array<string>(user === longUser ? 101 : 1).fill("other-client")].map((clientId, i) => ({
        identifier: `code-${user === longUser ? "long" : "short"}-${clientId === long ? "long" : i}`,
        value: JSON.stringify({ type: "authorization_code", userId: user, query: { client_id: clientId } }),
      })),
    );
    for (const data of codes)
      await adapter.create({ model: "verification", data: { ...data, expiresAt, createdAt: now, updatedAt: now } });
    for (const user of [longUser, userId]) {
      const consent = await adapter.create<{ id: string }>({
        model: "oauthConsent",
        data: { clientId: long, userId: user, scopes: ["mcp"], resources: [AUDIENCE], createdAt: now, updatedAt: now },
      });
      expect(await oauthConsents(app.auth as never).revokeOAuthConsent(user, consent.id)).toBe(true);
    }
    expect(
      (await adapter.findMany<{ identifier: string }>({ model: "verification", limit: 1000 }))
        .map(v => v.identifier)
        .filter(x => x.startsWith("code-"))
        .sort(),
    ).toEqual(
      codes
        .map(c => c.identifier)
        .filter(x => !x.endsWith("-long"))
        .sort(),
    );
  });
  test("keyset pagination in revokeOAuthConsent does not skip codes when an earlier row is deleted concurrently", async () => {
    const app = await makeApp();
    const { userId } = await app.signIn();
    const { adapter } = await app.auth.$context;
    const now = new Date(),
      expiresAt = new Date(Date.now() + 60_000);
    const targetClient = "https://client.example.com/oauth/client-metadata.json";
    for (const clientId of [targetClient, "other-client"])
      await adapter.create({
        model: "oauthClient",
        data: { clientId, name: clientId, redirectUris: [REDIRECT], createdAt: now, updatedAt: now },
      });
    // 100 rows on page 1 for other-client, plus row #101 (v-100) for targetClient.
    for (let i = 0; i <= 100; i++) {
      const id = `v-${String(i).padStart(3, "0")}`;
      const clientId = i === 100 ? targetClient : "other-client";
      await adapter.create({
        model: "verification",
        data: {
          id,
          identifier: `code-${id}`,
          value: JSON.stringify({ type: "authorization_code", userId, query: { client_id: clientId } }),
          expiresAt,
          createdAt: now,
          updatedAt: now,
        },
        forceAllowId: true,
      });
    }
    const consent = await adapter.create<{ id: string }>({
      model: "oauthConsent",
      data: { clientId: targetClient, userId, scopes: ["mcp"], resources: [AUDIENCE], createdAt: now, updatedAt: now },
    });
    // Simulate a concurrent redemption deleting an earlier row between page 1 and page 2.
    const realFindMany = adapter.findMany.bind(adapter);
    let simulated = false;
    adapter.findMany = (async (query: Parameters<typeof adapter.findMany>[0]) => {
      const rows = await realFindMany(query);
      if (!simulated && query.model === "verification" && rows.length === 100) {
        simulated = true;
        await adapter.deleteMany({ model: "verification", where: [{ field: "id", value: "v-000" }] });
      }
      return rows;
    }) as typeof adapter.findMany;
    try {
      expect(await oauthConsents(app.auth as never).revokeOAuthConsent(userId, consent.id)).toBe(true);
    } finally {
      adapter.findMany = realFindMany;
    }
    expect(simulated).toBe(true);
    const remaining = (await adapter.findMany<{ id: string }>({ model: "verification", limit: 1000 }))
      .map(v => v.id)
      .filter(id => id.startsWith("v-"));
    expect(remaining).not.toContain("v-100");
    expect(remaining).toHaveLength(99);
  });
  test("expired/deleted session and withdrawn scope fail on next bearer call", async () => {
    const app = await makeApp();
    const { cookie, userId } = await app.signIn();
    const { accessToken } = await oauthAccessToken(app, cookie);
    const request = app.request({ authorization: `Bearer ${accessToken}` });
    app.sqlite.run("UPDATE oauthConsent SET scopes = ?", ["[]"]);
    await expect(resolveCaller(request, app.loader, { audience: AUDIENCE })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    app.sqlite.run("UPDATE oauthConsent SET scopes = ?", ['["mcp"]']);
    app.sqlite.run("UPDATE session SET expiresAt = ? WHERE userId = ?", [new Date(0).toISOString(), userId]);
    await expect(resolveCaller(request, app.loader, { audience: AUDIENCE })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    app.sqlite.run("DELETE FROM session WHERE userId = ?", [userId]);
    await expect(resolveCaller(request, app.loader, { audience: AUDIENCE })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });
  test("offline_access outlives the browser session until its refresh lineage ends; session-bound refresh fails coherently", async () => {
    const app = await makeApp();
    const { cookie, userId } = await app.signIn();
    const url = app.request().url;
    expect((await oauthAccessToken(app, cookie)).refreshToken).toBeUndefined();
    const { accessToken, refreshToken, clientId } = await oauthAccessToken(app, cookie, "mcp offline_access");
    const claims = (token: string) =>
      JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { scope: string; sid?: string };
    expect(claims(accessToken).scope).toBe("mcp offline_access");
    expect(claims(accessToken).sid).toBeString();
    const use = (token: string) =>
      resolveCaller(new Request(url, { headers: { authorization: `Bearer ${token}` } }), app.loader, {
        audience: AUDIENCE,
      });
    const refresh = async (token: string, scope?: string) => {
      const response = await fetch(`${app.baseURL}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: token,
          client_id: clientId,
          resource: AUDIENCE,
          ...(scope ? { scope } : {}),
        }),
      });
      return {
        status: response.status,
        body: (await response.json()) as { access_token: string; refresh_token: string; error?: string },
      };
    };
    app.sqlite.run("UPDATE session SET expiresAt = ? WHERE userId = ?", [new Date(0).toISOString(), userId]);
    expect(await use(accessToken)).toMatchObject({ subject: userId, credential: "oauth" });
    const expired = await refresh(refreshToken!);
    expect(expired.status).toBe(200);
    // Better Auth omits sid when the session is no longer live. The offline grant still needs its refresh lineage.
    expect(claims(expired.body.access_token).sid).toBeUndefined();
    expect(await use(expired.body.access_token)).toMatchObject({ subject: userId });
    expect(await refresh(expired.body.refresh_token, "mcp")).toMatchObject({
      status: 400,
      body: { error: "invalid_grant" },
    });
    app.sqlite.run("DELETE FROM session WHERE userId = ?", [userId]);
    const deleted = await refresh(expired.body.refresh_token);
    expect(deleted.status).toBe(200);
    expect(claims(deleted.body.access_token).sid).toBeUndefined();
    expect(await use(deleted.body.access_token)).toMatchObject({ subject: userId });
    expect(await use(expired.body.access_token)).toMatchObject({ subject: userId });
    app.sqlite.run("UPDATE user SET banned = 1 WHERE id = ?", [userId]);
    await expect(use(deleted.body.access_token)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    app.sqlite.run("UPDATE user SET banned = 0 WHERE id = ?", [userId]);
    expect(await use(deleted.body.access_token)).toMatchObject({ subject: userId });
    app.sqlite.run("UPDATE oauthRefreshToken SET expiresAt = ? WHERE revoked IS NULL", [new Date(0).toISOString()]);
    await expect(use(deleted.body.access_token)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    app.sqlite.run("UPDATE oauthRefreshToken SET expiresAt = ? WHERE revoked IS NULL", [
      new Date(Date.now() + 60_000).toISOString(),
    ]);
    expect(await use(deleted.body.access_token)).toMatchObject({ subject: userId });
    const consent = (await oauthConsents(app.auth as never).listOAuthConsents(userId)).find(
      x => x.clientId === clientId,
    );
    expect(await oauthConsents(app.auth as never).revokeOAuthConsent(userId, consent!.id)).toBe(true);
    await expect(use(deleted.body.access_token)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect((await refresh(deleted.body.refresh_token)).status).toBe(400);
  });
  test("password resets, admin bans, session revocation and password changes end a user's grants for good", async () => {
    const told: string[] = [];
    const app = await makeApp({ onGrantEnded: userId => void told.push(userId) }),
      root = await app.signIn("root@example.test");
    app.sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [root.userId]);
    const asAdmin = (path: string, body: object) => app.post(path, body, { cookie: root.cookie });
    const use = (token: string) =>
      resolveCaller(app.request({ authorization: `Bearer ${token}` }), app.loader, { audience: AUDIENCE });
    const refresh = (grant: { refreshToken?: string; clientId: string }) =>
      fetch(`${app.baseURL}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: grant.refreshToken!,
          client_id: grant.clientId,
          resource: AUDIENCE,
        }),
      });
    const session = async (cookie: string) => !!(await app.auth.api.getSession({ headers: new Headers({ cookie }) }));
    const resetLink = async (email: string) => {
      await app.post("/request-password-reset", { email, redirectTo: "/" });
      return app.resets.at(-1)!;
    };
    const resetOtp = async (email: string) => {
      await app.post("/email-otp/request-password-reset", { email });
      return app.otps.findLast(x => x.email === email)!.otp;
    };
    const password = "another-password-123",
      cookieOf = (response: Response) =>
        response.headers
          .getSetCookie()
          .map(line => line.split(";")[0])
          .join("; ");
    const signUp = async (email: string) => {
      const response = await app.post("/sign-up/email", { email, password: "first-password-123", name: email });
      return { cookie: cookieOf(response), userId: ((await response.json()) as { user: { id: string } }).user.id };
    };
    type End = (user: { userId: string; email: string; cookie: string }) => Promise<Response>;
    const events: [string, End][] = [
      [
        "reset",
        async ({ email }) => app.post("/reset-password", { newPassword: password, token: await resetLink(email) }),
      ],
      [
        "query",
        async ({ email }) => app.post(`/reset-password?token=${await resetLink(email)}`, { newPassword: password }),
      ],
      [
        "email-otp",
        async ({ email }) => app.post("/email-otp/reset-password", { email, otp: await resetOtp(email), password }),
      ],
      [
        "phone",
        async ({ userId }) => {
          const phone = `+1555${userId.slice(0, 7)}`;
          app.sqlite.run("UPDATE user SET phoneNumber = ? WHERE id = ?", [phone, userId]);
          await app.post("/phone-number/request-password-reset", { phoneNumber: phone });
          return app.post("/phone-number/reset-password", {
            phoneNumber: phone,
            otp: app.phoneOtps.at(-1),
            newPassword: password,
          });
        },
      ],
      ["password", ({ userId }) => asAdmin("/admin/set-user-password", { userId, newPassword: password })],
      ["ban", ({ userId }) => asAdmin("/admin/ban-user", { userId })],
      ["update-ban", ({ userId }) => asAdmin("/admin/update-user", { userId, data: { banned: true } })],
      ["sessions", ({ userId }) => asAdmin("/admin/revoke-user-sessions", { userId })],
      [
        "change",
        ({ cookie }) =>
          app.post(
            "/change-password",
            { currentPassword: "first-password-123", newPassword: password, revokeOtherSessions: true },
            { cookie },
          ),
      ],
    ];
    for (const [name, end] of events) {
      const email = `${name}@example.test`;
      const { cookie, userId } = name === "change" ? await signUp(email) : await app.signIn(email);
      // An email OTP sign-in verifies the signed-up email, which ends that user's earlier sessions.
      const other =
        name === "change"
          ? cookieOf(await app.post("/sign-in/email", { email, password: "first-password-123" }))
          : (await app.signIn(email)).cookie;
      const grant = await oauthAccessToken(app, cookie, "mcp offline_access");
      // Consent exists, so this code is issued silently; it stays unredeemed across the event.
      const pending = await authorize(app, cookie, grant.clientId, "mcp offline_access");
      expect(pending.location, name).toStartWith(REDIRECT);
      // Redeeming would fail anyway once the code's session is gone, so check the row itself.
      const codes = () =>
        app.sqlite
          .query("SELECT count(*) AS n FROM verification WHERE value LIKE ? AND value LIKE '%authorization_code%'")
          .get(`%${userId}%`);
      expect(codes(), name).toEqual({ n: 1 });
      const ended = await end({ userId, email, cookie });
      expect(ended.status, name).toBe(200);
      expect(told, name).toContain(userId);
      // Better Auth replaces the current session of a password change with a new one; every other session ends.
      const current = name === "change" ? cookieOf(ended) : null;
      if (name.endsWith("ban")) expect((await asAdmin("/admin/unban-user", { userId })).status).toBe(200);
      expect((await refresh(grant)).status, name).not.toBe(200);
      expect(codes(), name).toEqual({ n: 0 });
      expect(
        (await exchange(app, grant.clientId, new URL(pending.location).searchParams.get("code")!, pending.verifier))
          .status,
        name,
      ).not.toBe(200);
      await expect(use(grant.accessToken), name).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      expect([await session(cookie), await session(other), !!current && (await session(current))], name).toEqual([
        false,
        false,
        name === "change",
      ]);
      // No silent re-grant: the next authorization for that client asks again.
      const again = current ?? (await app.signIn(email)).cookie;
      expect((await authorize(app, again, grant.clientId, "mcp offline_access")).location, name).toContain(
        "/oauth/consent?",
      );
    }
    // Failed resets, a non-ban update, sign-out, signing out everywhere and a password change that keeps other devices end nothing.
    const keeps: [string, End][] = [
      [
        "short-reset",
        async ({ email }) => app.post("/reset-password", { newPassword: "short", token: await resetLink(email) }),
      ],
      [
        "short-otp",
        async ({ email }) =>
          app.post("/email-otp/reset-password", { email, otp: await resetOtp(email), password: "short" }),
      ],
      [
        // Better Auth consumes the OTP row on every guess, before it checks the code.
        "wrong-otp",
        async ({ email }) => {
          const otp = (await resetOtp(email)) === "000000" ? "111111" : "000000";
          let last!: Response;
          for (let i = 0; i < 4; i++) last = await app.post("/email-otp/reset-password", { email, otp, password });
          return last;
        },
      ],
      ["rename", ({ userId }) => asAdmin("/admin/update-user", { userId, data: { name: "renamed" } })],
      ["sign-out", ({ cookie }) => app.post("/sign-out", {}, { cookie })],
      ["revoke-sessions", ({ cookie }) => app.post("/revoke-sessions", {}, { cookie })],
      ["revoke-other-sessions", ({ cookie }) => app.post("/revoke-other-sessions", {}, { cookie })],
      [
        "keep-change",
        ({ cookie }) =>
          app.post("/change-password", { currentPassword: "first-password-123", newPassword: password }, { cookie }),
      ],
    ];
    for (const [name, end] of keeps) {
      const email = `${name}@example.test`,
        { cookie, userId } = name === "keep-change" ? await signUp(email) : await app.signIn(email);
      const grant = await oauthAccessToken(app, cookie, "mcp offline_access");
      expect((await end({ userId, email, cookie })).status, name).toBe(
        name.startsWith("short") ? 400 : name === "wrong-otp" ? 403 : 200,
      );
      expect(told, name).not.toContain(userId);
      expect((await refresh(grant)).status, name).toBe(200);
      app.sqlite.run("DELETE FROM session WHERE userId = ?", [userId]);
      expect(await use(grant.accessToken), name).toMatchObject({ subject: userId });
      // keep-change signed up unverified: an email OTP sign-in would prove the address and end its grants (next test).
      const again =
        name === "keep-change"
          ? cookieOf(await app.post("/sign-in/email", { email, password }))
          : (await app.signIn(email)).cookie;
      expect((await authorize(app, again, grant.clientId, "mcp offline_access")).location, name).toStartWith(REDIRECT);
    }
  }, 30_000); // Real password hashing and all grant-ending paths also run under parallel workspace load.
  test("onGrantEnded hears of an ending before anything ends; when it throws nothing ends", async () => {
    const told: [string, string | undefined, number][] = [];
    let down = false;
    const app = await makeApp({
      onGrantEnded: (userId, clientId) => {
        if (down) throw new Error("host down");
        const { n } = app.sqlite.query("SELECT count(*) AS n FROM oauthConsent WHERE userId = ?").get(userId) as {
          n: number;
        };
        told.push([userId, clientId, n]);
      },
    });
    const root = await app.signIn("root@example.test");
    app.sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [root.userId]);
    const use = (token: string) =>
      resolveCaller(app.request({ authorization: `Bearer ${token}` }), app.loader, { audience: AUDIENCE });
    const { cookie, userId } = await app.signIn();
    const grant = await oauthAccessToken(app, cookie, "mcp offline_access");
    down = true;
    expect((await app.post("/admin/ban-user", { userId }, { cookie: root.cookie })).ok).toBe(false);
    expect(await use(grant.accessToken)).toMatchObject({ subject: userId });
    expect(app.sqlite.query("SELECT banned FROM user WHERE id = ?").get(userId)).toEqual({ banned: 0 });
    down = false;
    expect((await app.post("/admin/ban-user", { userId }, { cookie: root.cookie })).status).toBe(200);
    // Told before the consent went (it was still there), perhaps more than once.
    expect(told.length).toBeGreaterThan(0);
    expect(told.every(([user, client, n]) => user === userId && client === undefined && n === 1)).toBe(true);
    const before = told.length;
    await expect(use(grant.accessToken)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect((await app.post("/admin/unban-user", { userId }, { cookie: root.cookie })).status).toBe(200);
    // A disconnect names its client.
    const again = await oauthAccessToken(app, (await app.signIn()).cookie);
    const consents = oauthConsents(
      app.auth as unknown as AuthInstance & { handler(request: Request): Promise<Response> },
    );
    const [consent] = await consents.listOAuthConsents(userId);
    expect(await consents.revokeOAuthConsent(userId, consent!.id)).toBe(true);
    expect(told.slice(before)).toEqual([[userId, again.clientId, 1]]);
  });

  test("an expired reset token is refused, not looped through Better Auth's own cleanup", async () => {
    const app = await makeApp({ onGrantEnded: () => {} });
    await app.signIn("expired-reset@example.test");
    await app.post("/request-password-reset", { email: "expired-reset@example.test", redirectTo: "/" });
    app.sqlite.run("UPDATE verification SET expiresAt = ? WHERE identifier LIKE 'reset-password:%'", [
      new Date(0).toISOString(),
    ]);
    const reset = await app.post("/reset-password", { newPassword: "second-password-456", token: app.resets.at(-1)! });
    expect(reset.status).toBe(400);
  });

  test("an email OTP reset tells the host once the code is checked: when it throws, the password and the grant stay", async () => {
    let down = false;
    const told: string[] = [];
    const app = await makeApp({
      onGrantEnded: userId => {
        if (down) throw new Error("host down");
        told.push(userId);
      },
    });
    const email = "otp-reset@example.test";
    const signedUp = await app.post("/sign-up/email", { email, password: "first-password-123", name: "o" });
    const userId = ((await signedUp.json()) as { user: { id: string } }).user.id;
    const cookie = signedUp.headers
      .getSetCookie()
      .map(line => line.split(";")[0])
      .join("; ");
    await oauthAccessToken(app, cookie, "mcp offline_access");
    const otp = async () => {
      await app.post("/email-otp/request-password-reset", { email });
      return app.otps.findLast(x => x.email === email)!.otp;
    };
    down = true;
    expect(
      (await app.post("/email-otp/reset-password", { email, otp: await otp(), password: "second-password-456" })).ok,
    ).toBe(false);
    expect((await app.post("/sign-in/email", { email, password: "first-password-123" })).status).toBe(200);
    expect(app.sqlite.query("SELECT count(*) AS n FROM oauthConsent WHERE userId = ?").get(userId)).toEqual({ n: 1 });
    down = false;
    expect(
      (await app.post("/email-otp/reset-password", { email, otp: await otp(), password: "second-password-456" })).ok,
    ).toBe(true);
    expect(told).toContain(userId);
    expect(app.sqlite.query("SELECT count(*) AS n FROM oauthConsent WHERE userId = ?").get(userId)).toEqual({ n: 0 });
  });

  test("a bearer-only password change that signs out other devices tells the host before it writes anything", async () => {
    const told: [string, number][] = [];
    let down = false;
    const app = await makeApp({
      bearer: true,
      onGrantEnded: userId => {
        if (down) throw new Error("host down");
        const { n } = app.sqlite.query("SELECT count(*) AS n FROM oauthConsent WHERE userId = ?").get(userId) as {
          n: number;
        };
        told.push([userId, n]);
      },
    });
    const signedUp = await app.post("/sign-up/email", {
      email: "bearer@example.test",
      password: "first-password-123",
      name: "b",
    });
    const token = signedUp.headers.get("set-auth-token")!,
      userId = ((await signedUp.json()) as { user: { id: string } }).user.id;
    const cookie = signedUp.headers
      .getSetCookie()
      .map(line => line.split(";")[0])
      .join("; ");
    await oauthAccessToken(app, cookie, "mcp offline_access");
    down = true;
    const refused = await app.post(
      "/change-password",
      { currentPassword: "first-password-123", newPassword: "second-password-456", revokeOtherSessions: true },
      { authorization: `Bearer ${token}` },
    );
    expect(refused.ok).toBe(false);
    // Nothing changed: the password and the grant.
    expect(
      (await app.post("/sign-in/email", { email: "bearer@example.test", password: "first-password-123" })).status,
    ).toBe(200);
    expect(app.sqlite.query("SELECT count(*) AS n FROM oauthConsent WHERE userId = ?").get(userId)).toEqual({ n: 1 });
    down = false;
    told.length = 0;
    const changed = await app.post(
      "/change-password",
      { currentPassword: "first-password-123", newPassword: "second-password-456", revokeOtherSessions: true },
      { authorization: `Bearer ${token}` },
    );
    expect(changed.status).toBe(200);
    // Told once, before anything ended: the consent was still there.
    expect(told).toEqual([[userId, 1]]);
  });

  test("an email OTP or magic-link sign-in that proves an unverified address ends the grants of whoever signed it up first", async () => {
    for (const store of ["plain", "hashed"] as const) {
      const told: string[] = [];
      const app = await makeApp({ magicLinkStore: store, onGrantEnded: userId => void told.push(userId) });
      const cookieOf = (response: Response) =>
        response.headers
          .getSetCookie()
          .map(line => line.split(";")[0])
          .join("; ");
      const use = (token: string) =>
        resolveCaller(app.request({ authorization: `Bearer ${token}` }), app.loader, { audience: AUDIENCE });
      const refresh = (grant: { refreshToken?: string; clientId: string }) =>
        fetch(`${app.baseURL}/oauth2/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: grant.refreshToken!,
            client_id: grant.clientId,
            resource: AUDIENCE,
          }),
        });
      const link = async (email: string, callback: string) => {
        expect((await app.post("/sign-in/magic-link", { email })).status).toBe(200);
        return app.auth.handler(
          new Request(`${app.baseURL}/magic-link/verify?token=${app.links.at(-1)}${callback}`, {
            headers: { origin: app.origin },
          }),
        );
      };
      const proofs: [string, (email: string) => Promise<Response>][] = [
        [
          "otp",
          async email => {
            await app.post("/email-otp/send-verification-otp", { email, type: "sign-in" });
            return app.post("/sign-in/email-otp", { email, otp: app.otps.findLast(x => x.email === email)!.otp });
          },
        ],
        ["link", email => link(email, "")],
        ["link-redirect", email => link(email, "&callbackURL=%2Fhome")],
      ];
      for (const [kind, prove] of proofs) {
        const name = `${store}-${kind}`,
          email = `${name}@example.test`;
        // The attacker registers the owner's address first (unverified) and connects their own client.
        const signedUp = await app.post("/sign-up/email", { email, password: "attacker-password-1", name: "attacker" });
        expect(signedUp.status, name).toBe(200);
        const attacker = cookieOf(signedUp),
          userId = ((await signedUp.json()) as { user: { id: string } }).user.id;
        const grant = await oauthAccessToken(app, attacker, "mcp offline_access");
        const pending = await authorize(app, attacker, grant.clientId, "mcp offline_access");
        expect(pending.location, name).toStartWith(REDIRECT);
        const proved = await prove(email);
        expect(proved.status, name).toBe(kind === "link-redirect" ? 302 : 200);
        expect(told, name).toContain(userId);
        expect(app.sqlite.query("SELECT emailVerified AS v FROM user WHERE id = ?").get(userId), name).toEqual({
          v: 1,
        });
        expect((await refresh(grant)).status, name).not.toBe(200);
        expect(app.sqlite.query("SELECT count(*) AS n FROM oauthConsent WHERE userId = ?").get(userId), name).toEqual({
          n: 0,
        });
        expect(
          (await exchange(app, grant.clientId, new URL(pending.location).searchParams.get("code")!, pending.verifier))
            .status,
          name,
        ).not.toBe(200);
        await expect(use(grant.accessToken), name).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
        // The owner's own session works and their next grant survives a later sign-in of the now verified address.
        const owner = cookieOf(proved);
        expect(await app.auth.api.getSession({ headers: new Headers({ cookie: owner }) }), name).toMatchObject({
          user: { id: userId },
        });
        const own = await oauthAccessToken(app, owner, "mcp offline_access");
        expect((await prove(email)).status, name).toBe(kind === "link-redirect" ? 302 : 200);
        expect((await refresh(own)).status, name).toBe(200);
      }
    }
  }, 30_000); // Real password hashing under parallel workspace load.
  test("a proof whose grant ending fails leaves the user unverified, so the retry still ends the pre-registrant's grants", async () => {
    const app = await makeApp();
    const cookieOf = (response: Response) =>
      response.headers
        .getSetCookie()
        .map(line => line.split(";")[0])
        .join("; ");
    const refresh = (grant: { refreshToken?: string; clientId: string }) =>
      fetch(`${app.baseURL}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: grant.refreshToken!,
          client_id: grant.clientId,
          resource: AUDIENCE,
        }),
      });
    const proofs: [string, (email: string) => Promise<Response>][] = [
      [
        "otp",
        async email => {
          await app.post("/email-otp/send-verification-otp", { email, type: "sign-in" });
          return app.post("/sign-in/email-otp", { email, otp: app.otps.findLast(x => x.email === email)!.otp });
        },
      ],
      [
        "link",
        async email => {
          await app.post("/sign-in/magic-link", { email });
          return app.auth.handler(
            new Request(`${app.baseURL}/magic-link/verify?token=${app.links.at(-1)}`, {
              headers: { origin: app.origin },
            }),
          );
        },
      ],
    ];
    for (const [kind, prove] of proofs) {
      const email = `retry-${kind}@example.test`,
        signedUp = await app.post("/sign-up/email", { email, password: "attacker-password-1", name: "attacker" });
      const userId = ((await signedUp.json()) as { user: { id: string } }).user.id,
        grant = await oauthAccessToken(app, cookieOf(signedUp), "mcp offline_access");
      app.sqlite.run(
        "CREATE TRIGGER fail_consent BEFORE DELETE ON oauthConsent BEGIN SELECT RAISE(ABORT, 'consent delete failed'); END",
      );
      expect((await prove(email)).status, kind).toBeGreaterThanOrEqual(500);
      app.sqlite.run("DROP TRIGGER fail_consent");
      expect(app.sqlite.query("SELECT emailVerified AS v FROM user WHERE id = ?").get(userId), kind).toEqual({ v: 0 });
      expect((await prove(email)).status, kind).toBe(200);
      expect(app.sqlite.query("SELECT emailVerified AS v FROM user WHERE id = ?").get(userId), kind).toEqual({ v: 1 });
      expect(app.sqlite.query("SELECT count(*) AS n FROM oauthConsent WHERE userId = ?").get(userId), kind).toEqual({
        n: 0,
      });
      expect((await refresh(grant)).status, kind).not.toBe(200);
    }
  });
  test("a reset ends sessions before grants, so a failure in between cannot leave the old sessions alive", async () => {
    const app = await makeApp(),
      { cookie, userId } = await app.signIn("order@example.test");
    await oauthAccessToken(app, cookie, "mcp offline_access");
    app.sqlite.run(
      "CREATE TRIGGER fail_consent BEFORE DELETE ON oauthConsent BEGIN SELECT RAISE(ABORT, 'consent delete failed'); END",
    );
    await app.post("/request-password-reset", { email: "order@example.test", redirectTo: "/" });
    expect(
      (await app.post("/reset-password", { newPassword: "another-password-123", token: app.resets.at(-1) })).status,
    ).toBeGreaterThanOrEqual(500);
    expect(app.sqlite.query("SELECT count(*) AS n FROM session WHERE userId = ?").get(userId)).toEqual({ n: 0 });
  });
  test("sign-out follows Better Auth: session-bound grants end, offline_access refresh tokens survive", async () => {
    const app = await makeApp();
    const { cookie, userId } = await app.signIn();
    const online = await oauthAccessToken(app, cookie),
      offline = await oauthAccessToken(app, cookie, "mcp offline_access");
    expect((await app.post("/sign-out", {}, { cookie })).status).toBe(200);
    const use = (token: string) =>
      resolveCaller(app.request({ authorization: `Bearer ${token}` }), app.loader, { audience: AUDIENCE });
    await expect(use(online.accessToken)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    const response = await fetch(`${app.baseURL}/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: offline.refreshToken!,
        client_id: offline.clientId,
        resource: AUDIENCE,
      }),
    });
    expect(response.status).toBe(200);
    expect(await use(((await response.json()) as { access_token: string }).access_token)).toMatchObject({
      subject: userId,
    });
  });
  test("changing consent language and theme preserves the signed authorization request", async () => {
    const app = await makeApp({ allowPublicClientPrelogin: true });
    const { cookie } = await app.signIn();
    const registered = await app.post("/oauth2/register", {
      client_name: "Example",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      scope: "mcp",
    });
    expect(registered.status).toBe(201);
    const client = (await registered.json()) as { client_id: string };
    const { location } = await authorize(app, cookie, client.client_id, "mcp");
    const url = new URL(location, app.origin);
    const signed = url.search.slice(1);
    const routes = authRoutes(app.loader as never, { methods: [] });
    const original = await routes(new Request(url.href, { headers: { cookie, "accept-language": "en" } }));
    expect(original?.status).toBe(200);
    url.search = `?mantle_ui=zh-CN.light&${signed}`;
    const page = await routes(new Request(url.href, { headers: { cookie } }));
    expect(page?.status).toBe(200);
    const html = await page!.text();
    expect(html).toContain('lang="zh-Hans-CN"');
    expect(html).toContain("要连接 Example 吗？");
    expect(html).toContain('data-theme="light"');
    const field = /name="oauth_query" value="([^"]*)"/.exec(html)?.[1];
    expect(field?.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))).toBe(signed);
    const rtl = await routes(
      new Request(new URL(location, app.origin).href, { headers: { cookie, "accept-language": "en;q=0.2, ar;q=0.9" } }),
    );
    expect(await rtl!.text()).toContain('lang="ar" dir="rtl" data-theme="system"');
    url.search = `?mantle_ui=zh-CN.dark&${signed}`;
    const dark = await routes(new Request(url.href, { headers: { cookie } }));
    expect(await dark!.text()).toContain('data-theme="dark" class="dark"');
  });

  test("methods never loads auth; session-only connected apps, localized HTML and origin-checked writes", async () => {
    const app = await makeApp();
    const routes = authRoutes(app.loader as never, { methods: [{ kind: "email-otp" }] });
    expect(await (await routes(new Request(`${app.baseURL}/methods`)))!.json()).toEqual({
      methods: [{ kind: "email-otp" }],
    });
    expect(app.loads()).toBe(0);
    expect(await routes(new Request("https://service.test/unowned"))).toBeNull();
    const { cookie, userId } = await app.signIn();
    const { accessToken } = await oauthAccessToken(app, cookie);
    const origin = new URL(app.baseURL).origin;
    const page = await routes(
      new Request(`${origin}/oauth/consents`, { headers: { cookie, "accept-language": "zh-TW" } }),
    );
    expect(page!.status).toBe(200);
    const body = await page!.text();
    expect(body).toContain("中斷連線");
    expect(body).not.toContain("<script");
    expect(page!.headers.get("content-security-policy")).toContain("script-src 'none'");
    expect(
      (await routes(
        new Request(`${origin}/oauth/consents/data`, { headers: { authorization: `Bearer ${accessToken}` } }),
      ))!.status,
    ).toBe(401);
    const [consent] = await oauthConsents(app.auth as never).listOAuthConsents(userId);
    expect(
      (await routes(
        new Request(`${origin}/oauth/consents/revoke`, {
          method: "POST",
          headers: { cookie, origin: "https://evil.test" },
          body: `consent_id=${consent!.id}`,
        }),
      ))!.status,
    ).toBe(403);
    expect(
      (await routes(
        new Request(`${origin}/oauth/consents/revoke`, {
          method: "POST",
          headers: { cookie, origin },
          body: `consent_id=${consent!.id}`,
        }),
      ))!.status,
    ).toBe(303);
    const redirected = authRoutes(app.loader as never, { methods: [], connectedAppsPage: "/admin/connected-apps" });
    expect(
      (await redirected(new Request(`${origin}/oauth/consents`, { headers: { cookie } })))!.headers.get("location"),
    ).toBe("/admin/connected-apps");
  });
  test("DPoP with session KV cache is bound to request and single-use database proof", async () => {
    const app = await makeApp({ sessionCache: true });
    const { cookie, userId } = await app.signIn();
    const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = await crypto.subtle.exportKey("jwk", key.publicKey);
    const proof = async (url: string, method: string, token?: string) => {
      const header = Buffer.from(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk })).toString("base64url");
      const payload = Buffer.from(
        JSON.stringify({
          jti: crypto.randomUUID(),
          iat: Math.floor(Date.now() / 1000),
          htm: method,
          htu: url,
          ...(token
            ? { ath: b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))) }
            : {}),
        }),
      ).toString("base64url");
      return `${header}.${payload}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(`${header}.${payload}`))))}`;
    };
    const { accessToken } = await oauthAccessToken(app, cookie, "mcp", proof);
    const url = app.request().url;
    const dpop = await proof(url, "GET", accessToken);
    const request = new Request(url, { headers: { authorization: `DPoP ${accessToken}`, dpop } });
    expect(await resolveCaller(request, app.loader, { audience: AUDIENCE })).toMatchObject({ credential: "oauth" });
    await expect(resolveCaller(request, app.loader, { audience: AUDIENCE })).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    await expect(
      resolveCaller(
        new Request(url, {
          method: "POST",
          headers: { authorization: `DPoP ${accessToken}`, dpop: await proof(url, "GET", accessToken) },
        }),
        app.loader,
        { audience: AUDIENCE },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(
      resolveCaller(app.request({ authorization: `Bearer ${accessToken}` }), app.loader, { audience: AUDIENCE }),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    const consents = oauthConsents(app.auth as never);
    const [consent] = await consents.listOAuthConsents(userId);
    expect(await consents.revokeOAuthConsent(userId, consent!.id)).toBe(true);
    await expect(
      resolveCaller(
        new Request(url, {
          headers: { authorization: `DPoP ${accessToken}`, dpop: await proof(url, "GET", accessToken) },
        }),
        app.loader,
        { audience: AUDIENCE },
      ),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });
  test("consent boundary rejects oversized streaming bodies, invalid decisions and invalid signed query", async () => {
    const app = await makeApp({ localOnly: true });
    const { cookie } = await app.signIn();
    const origin = new URL(app.baseURL).origin;
    const routes = authRoutes(app.loader as never, { methods: [] });
    expect((await routes(new Request(`${origin}/oauth/consent/data`, { headers: { cookie } })))!.status).toBe(400);
    expect(
      (await routes(
        new Request(`${origin}/oauth/consent`, { method: "POST", headers: { cookie, origin }, body: "decision=other" }),
      ))!.status,
    ).toBe(400);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1_048_577));
        controller.close();
      },
    });
    const response = await routes(
      new Request(`${origin}/oauth/consents/revoke`, {
        method: "POST",
        headers: { cookie, origin },
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(response!.status).toBe(400);
    expect(response!.headers.get("cache-control")).toContain("no-store");
    // Valid JSON that is only too large: Better Auth would accept it, so only the cap can refuse it.
    const json = new TextEncoder().encode(
      JSON.stringify({ email: "a@example.test", type: "sign-in", pad: "x".repeat(1_100_000) }),
    );
    const raw = new ReadableStream({
      start(controller) {
        controller.enqueue(json);
        controller.close();
      },
    });
    const capped = await routes(
      new Request(`${app.baseURL}/email-otp/send-verification-otp`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: raw,
        duplex: "half",
      } as RequestInit),
    );
    expect(capped!.status).toBe(400);
    expect(await capped!.text()).toContain("Request body exceeds 1 MiB.");
    expect(() => authRoutes(app.loader as never, { methods: [], connectedAppsPage: "/\\evil.test" })).toThrow(
      "same-origin",
    );
  });
  test("the consent pages show the application's escaped brand and load only its checked logo (#1943)", async () => {
    const app = await makeApp();
    const origin = new URL(app.baseURL).origin;
    const brand = {
      name: `Acme <script>alert("x")</script> & 'co'`,
      logo: 'https://cdn.example.test/brand/logo.svg?v=1&x="',
      primary: "#0f766e",
      primaryForeground: "oklch(98% 0.01 180 / 90%)",
    };
    const routes = authRoutes(app.loader as never, { methods: [], brand });
    const invalid = await routes(new Request(`${origin}/oauth/consent`, { headers: { "accept-language": "en" } }));
    expect(invalid!.status).toBe(400);
    const html = await invalid!.text();
    expect(html).not.toContain("<script");
    expect(html).toContain("<span>Acme &#60;script&#62;alert(&#34;x&#34;)&#60;/script&#62; &#38; &#39;co&#39;</span>");
    expect(html).toContain(`<img src="https://cdn.example.test/brand/logo.svg?v=1&#38;x=&#34;" alt=""/>`);
    expect(html).toContain("<title>Invalid authorization request · Acme &#60;script&#62;");
    expect(html).toContain(
      "html:root[data-theme]{--primary:#0f766e;--ring:#0f766e;--primary-foreground:oklch(98% 0.01 180 / 90%);}",
    );
    expect(invalid!.headers.get("content-security-policy")).toBe(
      "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src https://cdn.example.test; frame-ancestors 'none'; base-uri 'none'",
    );
    const { cookie } = await app.signIn();
    const local = authRoutes(app.loader as never, { methods: [], brand: { logo: "/brand.svg" } });
    const apps = await local(new Request(`${origin}/oauth/consents`, { headers: { cookie } }));
    expect(await apps!.text()).toContain('<header><div class="b"><img src="/brand.svg" alt=""/></div><nav');
    expect(apps!.headers.get("content-security-policy")).toContain("img-src 'self';");
    // without a brand the pages load no image and add no header
    const plain = await authRoutes(app.loader as never, { methods: [] })(new Request(`${origin}/oauth/consent`));
    expect(await plain!.text()).not.toMatch(/<header|<img|--primary:#/);
    expect(plain!.headers.get("content-security-policy")).not.toContain("img-src");
    for (const logo of [
      "javascript:alert(1)",
      "//evil.test/logo.svg",
      "http://cdn.example.test/logo.svg",
      "data:image/svg+xml,<svg/>",
      "/a b.svg",
      "/\\evil.test",
    ])
      expect(() => authRoutes(app.loader as never, { methods: [], brand: { logo } })).toThrow("brand.logo");
    for (const primary of [
      "#abc",
      "#abcd",
      "#0F766E",
      "#0f766ecc",
      "rgb(1,2,3)",
      "rgba(1, 2, 3, .5)",
      "rgb(10% 20% 30% / 50%)",
      "hsl(210deg 50% 40%)",
      "hsl(0.5turn, 50%, 40%)",
      "hsla(-10 50% 40% / 0.8)",
      "oklch(0.6 0.2 240deg)",
      "oklch(60% 0.2 none)",
      "oklab(0.6 -0.1 1e-1)",
      "lab(50% 40 -20 / .5)",
      "lch(50 30 2rad)",
    ])
      expect(() =>
        authRoutes(app.loader as never, { methods: [], brand: { primary, primaryForeground: primary } }),
      ).not.toThrow();
    for (const primary of [
      "red",
      "#12345",
      "#0f766e;}body{display:none",
      "rgb(1 2 3);x:y",
      "url(https://evil.test)",
      "var(--x)",
      "rgb(1,2)",
      "rgb(1 2 3 4)",
      "rgb(1, 2 3)",
      "rgb(1,2,3,4,5)",
      "hsl(-)",
      "hsl(1 2 3 / )",
      "rgb(1 2 3 / 4 / 5)",
      "rgb(calc(1) 2 3)",
      "rgb(1 2 3)}",
      "rgb('1' 2 3)",
      "rgb(1 2 3\\)",
      "lab(1px 2 3)",
      "hwb(1 2% 3%)",
    ])
      expect(() => authRoutes(app.loader as never, { methods: [], brand: { primary } })).toThrow(
        /^brand\.primary must be a hex colour \(3, 4, 6 or 8 digits\) or rgb\(\)/,
      );
    expect(() => authRoutes(app.loader as never, { methods: [], brand: { primaryForeground: "rgb(1,2)" } })).toThrow(
      "brand.primaryForeground must be",
    );
  });
  test("a refused consent POST leaves no unread body", async () => {
    const app = await makeApp();
    const origin = new URL(app.baseURL).origin;
    const request = new Request(`${origin}/oauth/consent`, {
      method: "POST",
      headers: { origin },
      body: "decision=approve",
    });
    expect((await authRoutes(app.loader as never, { methods: [] })(request))!.status).toBe(401);
    expect(request.bodyUsed).toBe(true);
  });
  test("raw and encoded SDK admin routes ignore stale admin KV after demotion, ban or session deletion", async () => {
    const app = await makeApp({ sessionCache: true, customAdmin: true });
    const signed = await app.signIn();
    app.sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [signed.userId]);
    const { cookie } = await app.signIn();
    const routes = authRoutes(app.loader as never, { methods: [] });
    const call = (path = "/admin/list-users") =>
      routes(new Request(`${app.baseURL}${path}?limit=1`, { headers: { cookie } }));
    expect((await call())!.status).toBe(200);
    app.breakCache();
    app.sqlite.run("UPDATE user SET role = 'user' WHERE id = ?", [signed.userId]);
    // The exact SDK API still trusts its cached admin snapshot; our public HTTP boundary must not.
    expect(
      (
        (await app.auth.api.getSession({ headers: new Headers({ cookie }), query: { disableCookieCache: true } }))!
          .user as { role?: string }
      ).role,
    ).toBe("admin");
    expect((await call())!.status).toBe(403);
    expect((await call("/%61dmin/list-users"))!.status).toBe(403);
    app.sqlite.run("UPDATE user SET role = 'admin', banned = 1 WHERE id = ?", [signed.userId]);
    expect((await call())!.status).toBe(401);
    app.sqlite.run("UPDATE user SET banned = 0 WHERE id = ?", [signed.userId]);
    const hostile = await routes(
      new Request(`${app.baseURL}/%61dmin/set-role`, {
        method: "POST",
        headers: { cookie, origin: "https://evil.test", "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(hostile!.status).toBe(403);
    expect(((await hostile!.json()) as { error: { path: string } }).error.path).toBe("request:origin");
    app.sqlite.run("DELETE FROM session WHERE userId = ?", [signed.userId]);
    expect((await call())!.status).toBe(401);
    expect((await call("/%61dmin/list-users"))!.status).toBe(401);
  });
  test("an expired primary session cannot refresh from a still-valid KV snapshot", async () => {
    const app = await makeApp({ sessionCache: true, customAdmin: true });
    const signed = await app.signIn();
    app.sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [signed.userId]);
    const { cookie } = await app.signIn();
    for (const [key, text] of app.cache) {
      const value = JSON.parse(text);
      if (value.session?.userId === signed.userId) {
        value.session.expiresAt = new Date(Date.now() + 60000).toISOString();
        app.cache.set(key, JSON.stringify(value));
      }
    }
    const expired = new Date(Date.now() - 60000).toISOString();
    app.sqlite.run("UPDATE session SET expiresAt = ? WHERE userId = ?", [expired, signed.userId]);
    const responseHeaders = new Headers();
    expect(await resolveCaller(app.request({ cookie }), app.loader, { responseHeaders })).toEqual({
      kind: "anonymous",
    });
    expect(responseHeaders.has("set-cookie")).toBe(false);
    const routes = authRoutes(app.loader as never, { methods: [] });
    expect((await routes(new Request(`${app.baseURL}/%61dmin/list-users`, { headers: { cookie } })))!.status).toBe(401);
    expect(app.sqlite.query("SELECT expiresAt FROM session WHERE userId = ?").all(signed.userId)).toEqual([
      { expiresAt: expired },
      { expiresAt: expired },
    ]);
  });
  test("supported database-only auth config keeps raw SDK get-session under primary expiry", async () => {
    const app = await makeApp();
    const { cookie, userId } = await app.signIn();
    for (const [key, text] of app.cache) {
      const value = JSON.parse(text);
      if (value.session?.userId === userId) {
        value.session.expiresAt = new Date(Date.now() + 60000).toISOString();
        app.cache.set(key, JSON.stringify(value));
      }
    }
    const expired = new Date(Date.now() - 60000).toISOString();
    app.sqlite.run("UPDATE session SET expiresAt = ? WHERE userId = ?", [expired, userId]);
    const routes = authRoutes(app.loader as never, { methods: [] });
    const response = await routes(new Request(`${app.baseURL}/get-session`, { headers: { cookie } }));
    expect(response!.status).toBe(200);
    expect(await response!.json()).toBeNull();
    const rows = app.sqlite.query("SELECT expiresAt FROM session WHERE userId = ?").all(userId) as {
      expiresAt: string;
    }[];
    expect(rows.every(row => row.expiresAt === expired)).toBe(true);
    expect(await resolveCaller(app.request({ cookie }), app.loader)).toEqual({ kind: "anonymous" });
  });
  test("bearer authority checks the live grant and current user; connected apps is one JOIN in updated order", async () => {
    const app = await makeApp();
    const { cookie, userId } = await app.signIn();
    const { accessToken } = await oauthAccessToken(app, cookie);
    app.statements.length = 0;
    expect(
      await resolveCaller(app.request({ authorization: `Bearer ${accessToken}` }), app.loader, { audience: AUDIENCE }),
    ).toMatchObject({ subject: userId });
    expect(app.statements.filter(sql => sql.includes('LEFT JOIN "oauthConsent"'))).toHaveLength(1);
    expect(app.statements.some(sql => sql.includes('JOIN "session"'))).toBe(true);
    expect(app.statements.some(sql => /FROM "user"/.test(sql))).toBe(true);
    const { adapter } = await app.auth.$context;
    for (const [clientId, updatedAt] of [
      ["older", new Date(0)],
      ["newer", new Date(Date.now() + 60000)],
    ] as const) {
      await adapter.create({
        model: "oauthClient",
        data: { clientId, name: clientId, redirectUris: [REDIRECT], createdAt: new Date(), updatedAt },
      });
      await adapter.create({
        model: "oauthConsent",
        data: { clientId, userId, resources: [AUDIENCE], scopes: ["mcp"], createdAt: new Date(), updatedAt },
      });
    }
    app.statements.length = 0;
    const apps = await oauthConsents(app.auth as never).listOAuthConsents(userId);
    expect(apps.map(row => row.clientId)).toEqual(["newer", expect.any(String), "older"]);
    expect(apps.map(row => row.clientName)).toEqual(["newer", "test", "older"]);
    expect(app.statements).toHaveLength(1);
    expect(app.statements[0]).toContain('ORDER BY c."updatedAt" DESC');
  });
  test("merged Set-Cookie headers are split without breaking Expires commas", async () => {
    const response = await normalizeAuthResponseCookies(
      new Response("body", {
        status: 201,
        headers: { "set-cookie": "session=a; Path=/; Expires=Wed, 21 Oct 2030 07:28:00 GMT, state=b; Path=/" },
      }),
    );
    expect(response.status).toBe(201);
    expect(await response.text()).toBe("body");
    expect(response.headers.getSetCookie()).toEqual([
      "session=a; Path=/; Expires=Wed, 21 Oct 2030 07:28:00 GMT",
      "state=b; Path=/",
    ]);
    const legacy = new Response(null, { headers: { "set-cookie": "a=1; Path=/, b=2; Path=/" } });
    Object.defineProperty(legacy.headers, "getSetCookie", { value: undefined });
    expect((await normalizeAuthResponseCookies(legacy)).headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
  });
  test("secondary storage without primary sessions fails at loader setup with ContractError", async () => {
    const app = await makeApp();
    const loader = authLoader(
      async () =>
        ({
          ...app.auth,
          options: {
            ...app.auth.options,
            session: { storeSessionInDatabase: false },
            secondaryStorage: { get: async () => null, set: async () => {}, delete: async () => {} },
          },
        }) as unknown as AuthInstance,
    );
    await expect(loader.get()).rejects.toMatchObject({
      name: "ContractError",
      code: "AUTH_CONFIGURATION_ERROR",
      path: "auth:session",
    });
  });
  test("app-owned credential hook precedes OAuth/cookies and never falls back after denial", async () => {
    const app = await makeApp();
    const { cookie, userId } = await app.signIn();
    const credential = fixtureCaller({
      kind: "user",
      subject: userId,
      role: null,
      scopes: ["mcp"],
      credential: "api-key",
      credentialId: "key-id",
      clientId: null,
    } as const);
    expect(
      await resolveCaller(app.request({ cookie, authorization: "Bearer invalid" }), app.loader, {
        scopes: ["mcp"],
        resolveCredential: () => credential,
      }),
    ).toEqual({ ...credential, role: "user", roles: ["user"], admin: false });
    await expect(
      resolveCaller(app.request({ cookie }), app.loader, { scopes: ["other"], resolveCredential: () => credential }),
    ).rejects.toMatchObject({ code: "AUTH_DENIED" });
    await expect(
      resolveCaller(app.request({ cookie }), app.loader, {
        resolveCredential: () => {
          throw new ContractError("UNAUTHENTICATED", "Invalid key.");
        },
      }),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    // An application credential cannot pass for an OAuth token and so escape its scope allow-list.
    await expect(
      resolveCaller(app.request({ cookie }), app.loader, {
        resolveCredential: () => fixtureCaller({ ...credential, credential: "oauth" }),
      }),
    ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });
  test("scheduled legacy DCR pruning keeps new, owned, reference and CIMD clients", async () => {
    const app = await makeApp();
    const { adapter } = await app.auth.$context;
    const { userId } = await app.signIn();
    const old = new Date(0);
    for (const [clientId, extra] of [
      ["old", {}],
      ["new", { createdAt: new Date() }],
      ["owned", { userId }],
      ["reference", { referenceId: "ref" }],
      ["cimd", { clientDiscoveryId: "cimd" }],
    ] as const)
      await adapter.create({
        model: "oauthClient",
        data: { clientId, createdAt: old, updatedAt: old, redirectUris: [REDIRECT], ...extra },
      });
    expect(await pruneLegacyOAuthClients(app.auth as never)).toBe(1);
    expect(
      (await adapter.findMany<{ clientId: string }>({ model: "oauthClient" })).map(x => x.clientId).sort(),
    ).toEqual(["cimd", "new", "owned", "reference"]);
  });
  test("loopback DCR is native only for all valid loopback http callbacks; explicit types and mixed hosts untouched", async () => {
    const request = (body: unknown) =>
      new Request("https://service.test/api/auth/oauth2/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const rewritten = await loopbackClientsAreNative(
      request({ redirect_uris: ["http://localhost:123/cb", "http://127.0.0.1:456/cb", "http://[::1]:789/cb"] }),
    );
    expect(await rewritten.json()).toMatchObject({ application_type: "native" });
    for (const body of [
      { redirect_uris: ["http://localhost/cb", "https://evil.test/cb"] },
      { redirect_uris: ["http://127.0.0.1/cb"], application_type: "web" },
      { redirect_uris: [] },
      { redirect_uris: ["http://localhost.evil.test/cb"] },
    ]) {
      const req = request(body);
      expect(await loopbackClientsAreNative(req)).toBe(req);
    }
  });
});

describe("verified user field sources", () => {
  const fields = { region: { type: "string", multiple: true } } as const;
  test("session and test callers carry generated fields into a scoped View; copies are denied", async () => {
    const app = await makeApp({
      localOnly: true,
      additionalFields: { region: { type: "string[]", required: false, input: false } },
    });
    const { cookie, userId } = await app.signIn();
    await expect(
      app.auth.api.updateUser({ headers: new Headers({ cookie }), body: { region: { all: true } } as never }),
    ).rejects.toThrow("region is not allowed");
    const { internalAdapter } = await app.auth.$context;
    expect(((await internalAdapter.findUserById(userId)) as Record<string, unknown>).region).toBeNull();
    await internalAdapter.updateUser(userId, { region: ["TW"] } as never);
    const manifests = [
      {
        apiVersion: "cms.mantle.aotter.net/v2",
        kind: "Schema",
        metadata: { name: "orders" },
        spec: {
          title: "Orders",
          scope: "region IN auth.user('region')",
          schema: { type: "object", required: ["region"], properties: { region: { type: "string" } } },
          indexes: [["region", "id"]],
        },
      },
      {
        apiVersion: "cms.mantle.aotter.net/v2",
        kind: "View",
        metadata: { name: "orders" },
        spec: { surface: "internal", sql: "SELECT id, region FROM orders ORDER BY id" },
      },
    ];
    const files = await generateOrThrow("bun-sqlite", [
      { sourceId: "fields.yaml", text: manifests.map(m => JSON.stringify(m)).join("\n---\n") },
    ]);
    await mkdir(resolve(import.meta.dir, "apps/.generated"), { recursive: true });
    const dir = await mkdtemp(resolve(import.meta.dir, "apps/.generated/auth-fields-"));
    try {
      await writeGenerated(dir, files);
      const generated = await import(resolve(dir, "generated.ts"));
      expect(generated.userFields).toEqual(fields);
      app.sqlite.exec(files["schema.sql"]!);
      for (const region of ["TW", "JP"])
        await generated
          .store(app.sqlite, { kind: "system", reason: "fixture" })
          .collection("orders")
          .insert({ region });
      const caller = await resolveCaller(app.request({ cookie }), app.loader, { fields: generated.userFields });
      expect(fieldsOf(caller)).toEqual({ region: ["TW"] });
      const testCaller = authenticatedAs({ id: userId, region: ["TW"] }, { fields: generated.userFields });
      for (const original of [caller, testCaller]) {
        expect(
          (await generated.views.orders(app.sqlite, original, {})).map((row: { region: string }) => row.region),
        ).toEqual(["TW"]);
        await expect(generated.views.orders(app.sqlite, { ...original }, {})).rejects.toMatchObject({
          code: "AUTH_DENIED",
        });
      }
      const service = authenticatedAs({ id: userId, region: { all: true } }, { fields, credential: "api-key" });
      expect(
        fieldsOf(await resolveCaller(app.request(), app.loader, { fields, resolveCredential: () => service })),
      ).toEqual({ region: ["TW"] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("a field only a UserField declares reaches a session caller's fields, typed; a wrong value is refused", async () => {
    const app = await makeApp({
      localOnly: true,
      additionalFields: { duties: { type: "string[]", required: false, input: false } },
    });
    const { cookie, userId } = await app.signIn();
    const { internalAdapter } = await app.auth.$context;
    const doc = (kind: string, name: string, spec: object) =>
      JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind, metadata: { name }, spec });
    const files = await generateOrThrow("bun-sqlite", [
      {
        sourceId: "declared.yaml",
        text: [
          doc("Schema", "notes", {
            title: "Notes",
            lifecycle: "operational",
            schema: { type: "object", properties: { title: { type: "string" } } },
          }),
          doc("UserField", "duties", { type: "string", multiple: true, enum: ["orders", "refund_request"] }),
        ].join("\n---\n"),
      },
    ]);
    await mkdir(resolve(import.meta.dir, "apps/.generated"), { recursive: true });
    const dir = await mkdtemp(resolve(import.meta.dir, "apps/.generated/auth-declared-"));
    try {
      await writeGenerated(dir, files);
      const { userFields } = await import(resolve(dir, "generated.ts"));
      await internalAdapter.updateUser(userId, { duties: ["orders"] } as never);
      expect(fieldsOf(await resolveCaller(app.request({ cookie }), app.loader, { fields: userFields }))).toEqual({
        duties: ["orders"],
      });
      await internalAdapter.updateUser(userId, { duties: ["anything"] } as never);
      await expect(resolveCaller(app.request({ cookie }), app.loader, { fields: userFields })).rejects.toMatchObject({
        code: "USER_FIELD_INVALID",
        message: "User field 'duties' is outside its enum.",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("unsafe and missing sources fail before session resolution, even with customSession", async () => {
    for (const input of [true, undefined, "missing"] as const) {
      const app = await makeApp({
        localOnly: true,
        additionalFields:
          input === "missing"
            ? undefined
            : { region: { type: "string", required: false, ...(input === true ? { input } : {}) } },
        derivedRegion: input === true,
      });
      const { cookie } = await app.signIn();
      for (let i = 0; i < 2; i++) {
        const error = await resolveCaller(app.request({ cookie }), app.loader, { fields }).catch(error => error);
        expect(error.code).toBe("AUTH_CONFIGURATION_ERROR");
        expect(error.message).toContain("'region'");
      }
    }
  });
  test("customSession supplies server-derived fields", async () => {
    for (const sessionCache of [false, true]) {
      const app = await makeApp({ localOnly: true, derivedRegion: true, sessionCache });
      const { cookie } = await app.signIn();
      expect(fieldsOf(await resolveCaller(app.request({ cookie }), app.loader, { fields }))).toEqual({
        region: ["TW"],
      });
      const service = authenticatedAs(
        { id: (await app.auth.api.getSession({ headers: new Headers({ cookie }) }))!.user.id },
        { credential: "api-key" },
      );
      for (const requestOptions of [{ resolveCredential: () => service }, { audience: AUDIENCE }]) {
        await expect(
          resolveCaller(app.request({ authorization: "Bearer unused" }), app.loader, { fields, ...requestOptions }),
        ).rejects.toMatchObject({
          code: "AUTH_CONFIGURATION_ERROR",
          message: expect.stringContaining("customSession-only"),
        });
      }
    }
  });
});

test("all credentials load the same current roles, ban and JSON user fields", async () => {
  const fields = {
    region: { type: "string", multiple: true },
    assignments: {
      type: "record",
      multiple: true,
      properties: { unit: { type: "string" }, active: { type: "boolean" } },
    },
  } as const;
  const assignments = [
    { unit: "JP", active: true },
    { unit: "TW", active: false },
  ];
  const app = await makeApp({
    additionalFields: {
      assignments: { type: "json", required: false, input: false },
      region: { type: "json", required: false, input: false },
    },
  });
  const { cookie, userId } = await app.signIn();
  const { internalAdapter } = await app.auth.$context;
  const { accessToken } = await oauthAccessToken(app, cookie);
  const service = authenticatedAs({ id: userId, role: "admin", region: ["JP"] }, { fields, credential: "api-key" });
  const resolve = (withFields = true) =>
    Promise.all([
      resolveCaller(app.request({ cookie }), app.loader, { fields: withFields ? fields : undefined }),
      resolveCaller(app.request({ authorization: `Bearer ${accessToken}` }), app.loader, {
        audience: AUDIENCE,
        fields: withFields ? fields : undefined,
      }),
      resolveCaller(app.request(), app.loader, {
        fields: withFields ? fields : undefined,
        resolveCredential: () => service,
      }),
    ]);
  // Existing users have NULL in a newly added optional JSON field.
  for (const caller of await resolve()) {
    expect(caller.kind).toBe("user");
    expect(fieldsOf(caller)).toEqual({});
  }
  await internalAdapter.updateUser(userId, { role: "admin,editor", assignments, region: { all: true } } as never);
  for (const caller of await resolve()) {
    expect(rolesOf(caller)).toEqual(["admin", "editor"]);
    expect(fieldsOf(caller)).toEqual({ assignments, region: { all: true } });
  }
  app.sqlite.run("UPDATE user SET role = ?, region = ?, assignments = '[]' WHERE id = ?", [
    "editor",
    JSON.stringify(["TW"]),
    userId,
  ]);
  for (const caller of await resolve()) {
    expect(caller).toMatchObject({ admin: false, role: "editor" });
    expect(fieldsOf(caller)).toEqual({ region: ["TW"], assignments: [] });
  }
  expect((await resolve(false))[2]).toMatchObject({ admin: false, role: "editor" });
  await internalAdapter.updateUser(userId, { banned: true } as never);
  expect(await resolveCaller(app.request({ cookie }), app.loader)).toEqual({ kind: "anonymous" });
  await expect(resolveCaller(app.request(), app.loader, { resolveCredential: () => service })).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
  });
  await expect(
    resolveCaller(app.request({ authorization: `Bearer ${accessToken}` }), app.loader, { audience: AUDIENCE }),
  ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
});

test("impersonated sessions carry a real actor only on the branded identity", async () => {
  const app = await makeApp({ localOnly: true });
  const actor = await app.signIn("admin@example.test"),
    member = await app.signIn();
  await (await app.auth.$context).internalAdapter.updateUser(actor.userId, { role: "admin" } as never);
  const result = await app.auth.api.impersonateUser({
    headers: new Headers({ cookie: actor.cookie }),
    body: { userId: member.userId },
    returnHeaders: true,
  });
  const cookies = new Map(
    result.headers.getSetCookie().map(line => {
      const pair = line.split(";")[0]!;
      const index = pair.indexOf("=");
      return [pair.slice(0, index), pair.slice(index + 1)] as const;
    }),
  );
  const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  const caller = await resolveCaller(app.request({ cookie }), app.loader);
  expect(caller).toMatchObject({ subject: member.userId, impersonatedBy: actor.userId });
  expect("impersonatedBy" in { ...caller }).toBe(false);
  expect(Object.create(caller).impersonatedBy).toBeUndefined();
  expect(Object.isFrozen(caller)).toBe(true);
});

test("first-party skip_consent tokens require live client scopes and a live session", async () => {
  const app = await makeApp();
  const { cookie, userId } = await app.signIn();
  const { accessToken, clientId } = await oauthAccessToken(app, cookie, "mcp", undefined, true);
  const request = app.request({ authorization: `Bearer ${accessToken}` });
  const caller = () => resolveCaller(request, app.loader, { audience: AUDIENCE });
  expect(await caller()).toMatchObject({ subject: userId, credential: "oauth" });
  app.sqlite.run("UPDATE oauthClient SET scopes = ? WHERE clientId = ?", ["[]", clientId]);
  await expect(caller()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  app.sqlite.run("UPDATE oauthClient SET scopes = ?, skipConsent = 0 WHERE clientId = ?", ['["mcp"]', clientId]);
  await expect(caller()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  app.sqlite.run("UPDATE oauthClient SET skipConsent = 1 WHERE clientId = ?", [clientId]);
  expect(await caller()).toMatchObject({ subject: userId });
  app.sqlite.run("DELETE FROM session WHERE userId = ?", [userId]);
  await expect(caller()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
});

for (const basePath of ["/api/auth", "/staff", ""])
  test(`authRoutes uses one public OTP failure response at ${basePath || "/"}`, async () => {
    const app = await makeApp({ localOnly: true, disableOtpSignUp: true, basePath });
    const context = await app.auth.$context;
    const known = "member@example.test",
      unknown = "unknown@example.test";
    await context.internalAdapter.createUser(
      { email: known, name: "Member", emailVerified: true },
      { method: "admin" },
    );
    const routes = authRoutes(app.loader as never, { basePath, methods: [{ kind: "email-otp" }] });
    const post = async (path: string, body: unknown) =>
      (await routes(
        new Request(`${app.baseURL}${path}`, {
          method: "POST",
          headers: { origin: app.origin, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      ))!;
    const send = async (email: string) => {
      const response = await post("/email-otp/send-verification-otp", { email, type: "sign-in" });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true });
    };
    const reject = async (email: string) => {
      const response = await post("/sign-in/email-otp", { email, otp: "deliberately-invalid" });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: "INVALID_OTP", message: "Invalid OTP" });
      expect([...response.headers]).toEqual([
        ["cache-control", "private, no-store"],
        ["content-type", "application/json"],
      ]);
      expect(response.statusText).toBe("BAD_REQUEST");
    };
    await send(known);
    await send(unknown);
    expect(app.otps.some(entry => entry.email === unknown)).toBe(false);
    for (let attempt = 0; attempt < 5; attempt++) {
      await reject(known);
      await reject(unknown);
    }
    // A fresh request restores the legitimate path; expiry still rejects before login.
    await send(known);
    await context.adapter.updateMany({
      model: "verification",
      where: [],
      update: { expiresAt: new Date(Date.now() - 1000) },
    });
    await reject(known);
    await reject(unknown);
    await send(known);
    const response = await post("/sign-in/email-otp", {
      email: known,
      otp: app.otps.findLast(entry => entry.email === known)!.otp,
    });
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie().length).toBeGreaterThan(0);
  });

describe("managed grants (opt-in extension-grant binding)", () => {
  const claimsOf = (token: string) =>
    JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
  /** A user with no session, a public client allowed the extension grants and refresh tokens, and a token issuer. */
  async function managedApp() {
    const app = await makeApp({ managedGrants: true, extensionGrants: true });
    const context = await app.auth.$context;
    const email = "member@example.test";
    const user = await context.internalAdapter.createUser(
      { email, name: "Member", emailVerified: true },
      { method: "admin" },
    );
    const registered = await app.post("/oauth2/register", {
      client_name: "assistant",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", JWT_BEARER, FORGED, "refresh_token"],
      response_types: ["code"],
      scope: "mcp offline_access",
    });
    expect(registered.status, await registered.clone().text()).toBe(201);
    const clientId = ((await registered.json()) as { client_id: string }).client_id;
    type Fields = { scope?: string; grantType?: string; forge?: string; resource?: string };
    const request = (fields: Fields = {}) =>
      managedTokenRequest(app.baseURL, {
        clientId,
        email,
        resource: fields.resource ?? AUDIENCE,
        scope: fields.scope ?? "mcp",
        grantType: fields.grantType,
        forge: fields.forge,
      });
    const issue = async (fields: Fields = {}) => {
      const response = await request(fields);
      const body = (await response.json()) as { access_token: string; refresh_token?: string; scope: string };
      expect(response.status, JSON.stringify(body)).toBe(200);
      return body;
    };
    const use = (token: string, audience: string = AUDIENCE) =>
      resolveCaller(app.request({ authorization: `Bearer ${token}` }), app.loader, { audience });
    const records = () =>
      app.sqlite.query("SELECT * FROM oauthManagedGrant WHERE userId = ? ORDER BY createdAt").all(user.id) as Record<
        string,
        unknown
      >[];
    return { app, context, email, userId: user.id, clientId, request, issue, use, records };
  }

  test("a managed-grant token passes with no browser session and no refresh token, even when offline_access is asked", async () => {
    const { app, userId, clientId, issue, use, records } = await managedApp();
    const token = await issue({ scope: "mcp offline_access" });
    expect(token.refresh_token).toBeUndefined();
    expect(token.scope).toBe("mcp");
    const claims = claimsOf(token.access_token);
    expect(claims).toMatchObject({ sub: userId, azp: clientId, mantle_managed_grant: records()[0]!.id });
    expect(claims).not.toHaveProperty("sid");
    expect(claims).not.toHaveProperty("mantle_consent_id");
    expect(claims).not.toHaveProperty("mantle_skip_consent");
    expect(app.sqlite.query("SELECT count(*) AS n FROM session").get()).toEqual({ n: 0 });
    expect(app.sqlite.query("SELECT count(*) AS n FROM oauthRefreshToken").get()).toEqual({ n: 0 });
    expect(records()).toMatchObject([
      { clientId, scopes: '["mcp"]', resources: JSON.stringify([AUDIENCE]), grantType: JWT_BEARER, issuer: ISSUER },
    ]);
    expect(records()[0]!.revoked).toBeNull();
    app.statements.length = 0;
    expect(await use(token.access_token)).toMatchObject({ subject: userId, credential: "oauth", clientId });
    // The grant check is one single-row read; no session, consent or refresh-token query.
    expect(app.statements.filter(sql => sql.includes('"oauthManagedGrant"'))).toHaveLength(1);
    expect(app.statements.some(sql => /"session"|"oauthConsent"|"oauthRefreshToken"/.test(sql))).toBe(false);
    // A new assertion renews the same record instead of adding one.
    await issue();
    expect(records()).toHaveLength(1);
  });

  test("refused once the record ended, the client is disabled, or the audience or scopes leave the record", async () => {
    const { app, records, issue, use } = await managedApp();
    const { access_token: token } = await issue();
    const id = records()[0]!.id as string;
    const refused = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    const set = (sql: string, ...values: (string | null)[]) => app.sqlite.run(sql, [...values]);
    expect(await use(token)).toMatchObject({ kind: "user" });

    set("UPDATE oauthManagedGrant SET scopes = ? WHERE id = ?", '["other"]', id);
    await refused(use(token));
    set(
      "UPDATE oauthManagedGrant SET scopes = ?, resources = ? WHERE id = ?",
      '["mcp"]',
      '["https://other.test/mcp"]',
      id,
    );
    await refused(use(token));
    set("UPDATE oauthManagedGrant SET resources = ? WHERE id = ?", JSON.stringify([AUDIENCE]), id);
    expect(await use(token)).toMatchObject({ kind: "user" });

    set("UPDATE oauthClient SET disabled = 1");
    await refused(use(token));
    set("UPDATE oauthClient SET disabled = 0");
    expect(await use(token)).toMatchObject({ kind: "user" });

    set("UPDATE oauthManagedGrant SET revoked = ? WHERE id = ?", new Date().toISOString(), id);
    await refused(use(token));
  });

  test("a claim alone never passes: forged by the grant handler, signed directly, or naming someone else's record", async () => {
    const { app, userId, clientId, issue, use, records } = await managedApp();
    const refused = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    // The handler's per-issuance claims win over the extension's in Better Auth, so the stored record is the authority.
    const forged = await issue({ grantType: FORGED, forge: "no-such-record" });
    expect(claimsOf(forged.access_token).mantle_managed_grant).toBe("no-such-record");
    await refused(use(forged.access_token));
    const base = claimsOf(forged.access_token);
    expect(base).toMatchObject({ sub: userId, azp: clientId, aud: AUDIENCE, scope: "mcp" });
    const signed = async (claims: Record<string, unknown>) =>
      (await app.auth.api.signJWT({ body: { payload: { ...base, ...claims } } })).token;
    await refused(use(await signed({ mantle_managed_grant: "no-such-record" })));
    await refused(use(await signed({ mantle_managed_grant: 42 })));
    // A live record of the same user and client passes only within its own scopes.
    await issue();
    const id = records()[0]!.id;
    expect(await use(await signed({ mantle_managed_grant: id }))).toMatchObject({ subject: userId });
    await refused(use(await signed({ mantle_managed_grant: id, scope: "mcp offline_access" })));
    await refused(use(await signed({ mantle_managed_grant: id, sub: "someone-else" })));
    await refused(use(await signed({ mantle_managed_grant: id, azp: "another-client" })));
  });

  test("password reset and admin ban end managed grants for good; sign-out and session expiry do not", async () => {
    const { app, email, userId, issue, use, records } = await managedApp();
    const refused = (promise: Promise<unknown>) => expect(promise).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    let { access_token: token } = await issue();
    // The member's own browser session: signing out or expiring it leaves the managed grant alone.
    const member = await app.signIn(email);
    expect((await app.post("/sign-out", {}, { cookie: member.cookie })).status).toBe(200);
    app.sqlite.run("DELETE FROM session WHERE userId = ?", [userId]);
    expect(await use(token)).toMatchObject({ subject: userId });

    await app.post("/request-password-reset", { email, redirectTo: "/" });
    const reset = await app.post("/reset-password", { token: app.resets.at(-1)!, newPassword: "a-new-password-123" });
    expect(reset.status).toBe(200);
    await refused(use(token));
    expect(records().every(record => record.revoked !== null)).toBe(true);

    ({ access_token: token } = await issue());
    expect(await use(token)).toMatchObject({ subject: userId });
    const root = await app.signIn("root@example.test");
    app.sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [root.userId]);
    expect((await app.post("/admin/ban-user", { userId }, { cookie: root.cookie })).status).toBe(200);
    expect((await app.post("/admin/unban-user", { userId }, { cookie: root.cookie })).status).toBe(200);
    // Unbanning does not restore the grant.
    await refused(use(token));
    expect(records().every(record => record.revoked !== null)).toBe(true);
  });

  test("a client holds managed grants for several resources at once; renewing one leaves the other alone", async () => {
    const { app, userId, issue, use, records } = await managedApp();
    const first = await issue();
    const other = await issue({ resource: OTHER_AUDIENCE, scope: "mcp openid" });
    expect(await use(first.access_token)).toMatchObject({ subject: userId });
    expect(await use(other.access_token, OTHER_AUDIENCE)).toMatchObject({ subject: userId });
    await expect(use(other.access_token)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    // Renewing the first resource with fewer scopes changes only its own record.
    await issue();
    expect(await use(other.access_token, OTHER_AUDIENCE)).toMatchObject({ subject: userId });
    expect(records().map(record => [record.resources, record.revoked])).toEqual([
      [JSON.stringify([AUDIENCE]), null],
      [JSON.stringify([OTHER_AUDIENCE]), null],
    ]);
    // Connected apps shows the client once, with the scopes of both grants; disconnecting ends both.
    const consents = oauthConsents(app.auth as never);
    const listed = await consents.listOAuthConsents(userId);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.scopes.toSorted()).toEqual(["mcp", "openid"]);
    expect(await consents.revokeOAuthConsent(userId, listed[0]!.id)).toBe(true);
    await expect(use(first.access_token)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    await expect(use(other.access_token, OTHER_AUDIENCE)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  test("a token request Better Auth refuses changes no grant and leaves earlier tokens valid", async () => {
    const { userId, request, issue, use, records } = await managedApp();
    const refusedFirst = await request({ resource: "https://evil.test/mcp" });
    expect(refusedFirst.status).toBe(400);
    expect(((await refusedFirst.json()) as { error: string }).error).toBe("invalid_target");
    expect(records()).toEqual([]);
    const { access_token: token } = await issue();
    const before = records();
    const refusedRenewal = await request({ resource: "https://evil.test/mcp" });
    expect(refusedRenewal.status).toBe(400);
    expect(records()).toEqual(before);
    expect(await use(token)).toMatchObject({ subject: userId });
  });

  test("a banned user gets no managed grant, and none asserted during a ban passes after the unban", async () => {
    const { app, userId, request, issue, use, records } = await managedApp();
    const root = await app.signIn("root@example.test");
    app.sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [root.userId]);
    expect((await app.post("/admin/ban-user", { userId }, { cookie: root.cookie })).status).toBe(200);
    const during = await request();
    expect(during.status).toBe(400);
    expect(((await during.json()) as { error: string }).error).toBe("invalid_grant");
    expect(records()).toEqual([]);
    expect((await app.post("/admin/unban-user", { userId }, { cookie: root.cookie })).status).toBe(200);
    expect(records()).toEqual([]);
    // A lapsed ban no longer refuses; a fresh assertion after the unban is a new grant.
    app.sqlite.run("UPDATE user SET banned = 1, banExpires = ? WHERE id = ?", [Date.now() - 1000, userId]);
    expect(await use((await issue()).access_token)).toMatchObject({ subject: userId });
  });

  test("a ban, password reset or disconnect that lands while tokens are being issued ends the new grant", async () => {
    const { app, email, userId, request, issue, use, records } = await managedApp();
    const root = await app.signIn("root@example.test");
    app.sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [root.userId]);
    const ok = async (response: Promise<Response>) => expect((await response).status).toBe(200);
    const consents = oauthConsents(app.auth as never);
    const events: [string, () => Promise<void>][] = [
      [
        "ban and unban",
        async () => {
          await ok(app.post("/admin/ban-user", { userId }, { cookie: root.cookie }));
          await ok(app.post("/admin/unban-user", { userId }, { cookie: root.cookie }));
        },
      ],
      [
        "password reset",
        async () => {
          await app.post("/request-password-reset", { email, redirectTo: "/" });
          await ok(
            app.post("/reset-password", { token: app.resets.at(-1)!, newPassword: `pw-${crypto.randomUUID()}` }),
          );
        },
      ],
      [
        "disconnect",
        async () => {
          // The in-flight grant is listed, and disconnecting it is honoured.
          const [listed] = await consents.listOAuthConsents(userId);
          expect(await consents.revokeOAuthConsent(userId, listed!.id)).toBe(true);
        },
      ],
    ];
    for (const renewal of [false, true])
      for (const [name, event] of events) {
        app.sqlite.run("DELETE FROM oauthManagedGrant");
        if (renewal) await issue();
        let issued = "";
        inFlight.run = async () => {
          inFlight.run = undefined;
          await event();
        };
        try {
          const response = await request();
          const body = (await response.json()) as { error?: string; access_token?: string };
          issued = body.access_token ?? "";
          expect([name, renewal, response.status, body.error]).toEqual([name, renewal, 400, "invalid_grant"]);
        } finally {
          inFlight.run = undefined;
        }
        expect(records().every(record => record.revoked !== null)).toBe(true);
        if (issued) await expect(use(issued)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      }
    // Once the event has passed, a fresh assertion is a new grant.
    expect(await use((await issue()).access_token)).toMatchObject({ subject: userId });
  });

  test("an unverified-email proof ends the pre-registrant's managed grants", async () => {
    const { app, email, userId, issue, use } = await managedApp();
    const { access_token: token } = await issue();
    app.sqlite.run("UPDATE user SET emailVerified = 0 WHERE id = ?", [userId]);
    await app.post("/sign-in/email-otp", { email, otp: "deliberately-invalid" });
    await expect(use(token)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });

  test("connected apps lists a managed grant once per client and disconnecting it ends the grant", async () => {
    const { app, userId, clientId, issue, use } = await managedApp();
    const { access_token: token } = await issue();
    const consents = oauthConsents(app.auth as never);
    const [listed, ...rest] = await consents.listOAuthConsents(userId);
    expect(rest).toEqual([]);
    expect(listed).toEqual({
      id: expect.stringMatching(/^managed:/),
      clientId,
      clientName: "assistant",
      scopes: ["mcp"],
    });
    expect(await consents.revokeOAuthConsent("someone-else", listed!.id)).toBe(false);
    expect(await consents.revokeOAuthConsent(userId, listed!.id.slice("managed:".length))).toBe(false);
    expect(await consents.revokeOAuthConsent(userId, listed!.id)).toBe(true);
    await expect(use(token)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(await consents.listOAuthConsents(userId)).toEqual([]);
  });

  test("consent tokens are unchanged beside managed grants, and a consent hides the same client's managed row", async () => {
    const { app, userId, use } = await managedApp();
    const member = await app.signIn("member@example.test");
    expect(member.userId).toBe(userId);
    const { accessToken, clientId } = await oauthAccessToken(app, member.cookie);
    expect(await use(accessToken)).toMatchObject({ subject: userId });
    expect(claimsOf(accessToken)).not.toHaveProperty("mantle_managed_grant");
    const now = new Date().toISOString();
    app.sqlite.run(
      "INSERT INTO oauthManagedGrant (id, userId, clientId, scopes, resources, grantType, issuer, createdAt, updatedAt) VALUES ('m1', ?, ?, '[\"mcp\"]', ?, ?, ?, ?, ?)",
      [userId, clientId, JSON.stringify([AUDIENCE]), JWT_BEARER, ISSUER, now, now],
    );
    const listed = await oauthConsents(app.auth as never).listOAuthConsents(userId);
    expect(listed.filter(row => row.clientId === clientId)).toHaveLength(1);
    expect(listed.find(row => row.clientId === clientId)!.id).not.toStartWith("managed:");
  });

  test("unused, nothing changes: no table, a managed claim takes the consent path, the helper refuses", async () => {
    const app = await makeApp({ extensionGrants: true });
    expect(oauthGrantRevocation()).not.toHaveProperty("schema");
    expect(authSchemaSql(app.auth.options as never, "sqlite").some(sql => sql.includes("oauthManagedGrant"))).toBe(
      false,
    );
    const context = await app.auth.$context;
    const user = await context.internalAdapter.createUser(
      { email: "x@example.test", name: "X", emailVerified: true },
      { method: "admin" },
    );
    const registered = await app.post("/oauth2/register", {
      client_name: "assistant",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", JWT_BEARER, FORGED],
      response_types: ["code"],
      scope: "mcp",
    });
    const clientId = ((await registered.json()) as { client_id: string }).client_id;
    const fields = { clientId, email: "x@example.test", scope: "mcp", resource: AUDIENCE };
    expect((await managedTokenRequest(app.baseURL, fields)).status).toBe(500);
    const forged = (await (
      await managedTokenRequest(app.baseURL, { ...fields, grantType: FORGED, forge: "anything" })
    ).json()) as { access_token: string };
    const failure = await resolveCaller(app.request({ authorization: `Bearer ${forged.access_token}` }), app.loader, {
      audience: AUDIENCE,
    }).catch(error => error);
    expect(failure).toMatchObject({ code: "UNAUTHENTICATED", message: "OAuth token is not bound to a user session." });
    expect(user.id).toBeTruthy();
  });
});

test("managed-grant DDL is declared for both dialects only on opt-in", () => {
  const options = (managedGrants: boolean) =>
    ({
      plugins: [
        jwt(),
        managedGrants ? oauthGrantRevocation({ managedGrants: true }) : oauthGrantRevocation(),
        oauthProvider({ loginPage: "/l", consentPage: "/c" }),
      ],
    }) as never;
  for (const dialect of ["sqlite", "postgres"] as const) {
    const plain = authSchemaSql(options(false), dialect);
    const managed = authSchemaSql(options(true), dialect);
    expect(managed.filter(sql => !plain.includes(sql)).map(sql => sql.replace(/ \(.*/s, ""))).toEqual([
      'CREATE TABLE IF NOT EXISTS "oauthManagedGrant"',
      'CREATE INDEX IF NOT EXISTS "oauthManagedGrant_userId_idx" ON "oauthManagedGrant"',
      'CREATE INDEX IF NOT EXISTS "oauthManagedGrant_clientId_idx" ON "oauthManagedGrant"',
    ]);
    expect(managed.find(sql => sql.includes('TABLE IF NOT EXISTS "oauthManagedGrant"'))).toContain(
      'REFERENCES "oauthClient"("clientId") ON DELETE CASCADE',
    );
  }
});
