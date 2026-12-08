import { test, expect } from "bun:test";
import { SQL } from "bun";
import { betterAuth } from "better-auth/minimal";
import { jwt, phoneNumber } from "better-auth/plugins";
import { getCurrentAdapter } from "@better-auth/core/context";
import { oauthProvider } from "@better-auth/oauth-provider";
import { postgresAdapter } from "../src/auth/adapter.js";
import { authSchemaSql } from "../src/infrastructure/authSchema.js";
import { assertActiveUserGrant, oauthConsents, oauthGrantExtension, oauthGrantRevocation } from "../src/auth/oauth.js";
import { authLoader, resolveCaller, type AuthInstance } from "../src/auth/caller.js";
import { JWT_BEARER, managedGrantTestExtension, managedTokenRequest } from "./apps/managed-grant.js";

const url = process.env.MANTLE_NEXT_BUN_PG_URL;
(url ? test : test.skip)(
  "native PostgreSQL live grant, offline grant after session end, native JSON/date fields and revocation cascade",
  async () => {
    const schema = `oauth_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(url!);
    await admin.unsafe(`CREATE SCHEMA "${schema}"`);
    const sql = new SQL(url!, { max: 1 });
    await sql.unsafe(`SET search_path TO "${schema}"`);
    try {
      const options: import("@better-auth/core").BetterAuthOptions = {
        baseURL: "https://oauth.test",
        secret: "oauth-postgres-secret-oauth-postgres-secret",
        database: postgresAdapter(sql),
        plugins: [
          jwt({ disableSettingJwtHeader: true }),
          oauthProvider({ loginPage: "/login", consentPage: "/oauth/consent", extensions: [oauthGrantExtension] }),
        ],
      };
      for (const ddl of authSchemaSql(options, "postgres")) await sql.unsafe(ddl);
      const auth = betterAuth(options),
        { adapter } = await auth.$context;
      const now = new Date(),
        expiresAt = new Date(Date.now() + 60000);
      const user = await adapter.create<{ id: string }>({
        model: "user",
        data: { name: "User", email: "pg@example.test", emailVerified: true, createdAt: now, updatedAt: now },
      });
      const session = await adapter.create<{ id: string }>({
        model: "session",
        data: { userId: user.id, token: "native-pg-session", expiresAt, createdAt: now, updatedAt: now },
      });
      await adapter.create({
        model: "oauthClient",
        data: {
          clientId: "client",
          name: "PG client",
          redirectUris: ["https://client.test/cb"],
          createdAt: now,
          updatedAt: now,
        },
      });
      const consent = await adapter.create<{ id: string }>({
        model: "oauthConsent",
        data: {
          userId: user.id,
          clientId: "client",
          scopes: ["mcp"],
          resources: ["https://resource.test/mcp"],
          createdAt: now,
          updatedAt: now,
        },
      });
      const claims = {
        sub: user.id,
        azp: "client",
        sid: session.id,
        mantle_consent_id: consent.id,
        mantle_consent_reference: null,
        aud: "https://resource.test/mcp",
        scope: "mcp",
      };
      await assertActiveUserGrant(auth as never, claims, claims.aud);
      await expect(
        assertActiveUserGrant(auth as never, { ...claims, scope: "mcp other" }, claims.aud),
      ).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      await adapter.update({
        model: "oauthConsent",
        where: [{ field: "id", value: consent.id }],
        update: { scopes: ["mcp", "offline_access"] },
      });
      const refresh = await adapter.create<{ id: string }>({
        model: "oauthRefreshToken",
        data: {
          token: "native-pg-refresh",
          clientId: "client",
          sessionId: session.id,
          userId: user.id,
          scopes: ["mcp", "offline_access"],
          createdAt: now,
          expiresAt,
        },
      });
      const offline = { ...claims, scope: "mcp offline_access" };
      await adapter.update({
        model: "session",
        where: [{ field: "id", value: session.id }],
        update: { expiresAt: new Date(0) },
      });
      await expect(assertActiveUserGrant(auth as never, claims, claims.aud)).rejects.toMatchObject({
        code: "UNAUTHENTICATED",
      });
      await assertActiveUserGrant(auth as never, offline, claims.aud);
      await adapter.delete({ model: "session", where: [{ field: "id", value: session.id }] });
      await assertActiveUserGrant(auth as never, { ...offline, sid: null }, claims.aud);
      await adapter.update({
        model: "oauthRefreshToken",
        where: [{ field: "id", value: refresh.id }],
        update: { revoked: new Date() },
      });
      await expect(assertActiveUserGrant(auth as never, offline, claims.aud)).rejects.toMatchObject({
        code: "UNAUTHENTICATED",
      });
      await adapter.update({
        model: "oauthRefreshToken",
        where: [{ field: "id", value: refresh.id }],
        update: { revoked: null },
      });
      await assertActiveUserGrant(auth as never, offline, claims.aud);
      const consents = oauthConsents(auth as never);
      expect(await consents.listOAuthConsents(user.id)).toMatchObject([
        { clientId: "client", clientName: "PG client", scopes: ["mcp", "offline_access"] },
      ]);
      expect(await consents.revokeOAuthConsent("other", consent.id)).toBe(false);
      expect(await consents.revokeOAuthConsent(user.id, consent.id)).toBe(true);
      await expect(assertActiveUserGrant(auth as never, offline, claims.aud)).rejects.toMatchObject({
        code: "UNAUTHENTICATED",
      });
      expect(
        await adapter.findMany({ model: "verification", where: [{ field: "identifier", value: "pending" }] }),
      ).toEqual([]);
      // A client id longer than the adapter's search length limit: revocation ends only that client's codes.
      const long = "https://client.example.com/oauth/client-metadata.json";
      await adapter.create({
        model: "oauthClient",
        data: {
          clientId: long,
          name: "Long",
          redirectUris: ["https://client.test/cb"],
          createdAt: now,
          updatedAt: now,
        },
      });
      for (const clientId of [long, "client"])
        await adapter.create({
          model: "verification",
          data: {
            identifier: `code-${clientId}`,
            value: JSON.stringify({ type: "authorization_code", userId: user.id, query: { client_id: clientId } }),
            expiresAt,
            createdAt: now,
            updatedAt: now,
          },
        });
      const longConsent = await adapter.create<{ id: string }>({
        model: "oauthConsent",
        data: { userId: user.id, clientId: long, scopes: ["mcp"], resources: [], createdAt: now, updatedAt: now },
      });
      expect(await consents.revokeOAuthConsent(user.id, longConsent.id)).toBe(true);
      expect(
        (await adapter.findMany<{ identifier: string }>({ model: "verification" })).map(v => v.identifier),
      ).toEqual(["code-client"]);
      // Multi-page keyset scan on PostgreSQL: deleting an earlier row between pages must not skip the next page's code.
      await adapter.deleteMany({ model: "verification", where: [{ field: "identifier", value: "code-client" }] });
      for (let i = 0; i <= 100; i++) {
        const id = `pg-v-${String(i).padStart(3, "0")}`;
        await adapter.create({
          model: "verification",
          forceAllowId: true,
          data: {
            id,
            identifier: id,
            value: JSON.stringify({
              type: "authorization_code",
              userId: user.id,
              query: { client_id: i === 100 ? long : "client" },
            }),
            expiresAt,
            createdAt: now,
            updatedAt: now,
          },
        });
      }
      const pagedConsent = await adapter.create<{ id: string }>({
        model: "oauthConsent",
        data: { userId: user.id, clientId: long, scopes: ["mcp"], resources: [], createdAt: now, updatedAt: now },
      });
      const realFindMany = adapter.findMany.bind(adapter);
      let simulated = false;
      adapter.findMany = (async (query: Parameters<typeof adapter.findMany>[0]) => {
        const rows = await realFindMany(query);
        if (query.model === "verification" && !simulated && rows.length === 100) {
          simulated = true;
          await adapter.deleteMany({ model: "verification", where: [{ field: "id", value: "pg-v-000" }] });
        }
        return rows;
      }) as typeof adapter.findMany;
      try {
        expect(await consents.revokeOAuthConsent(user.id, pagedConsent.id)).toBe(true);
      } finally {
        adapter.findMany = realFindMany;
      }
      expect(simulated).toBe(true);
      const remaining = (await adapter.findMany<{ id: string }>({ model: "verification" })).map(v => v.id);
      expect(remaining).not.toContain("pg-v-100");
      expect(remaining).toHaveLength(99);
    } finally {
      await sql.close();
      await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.close();
    }
  },
  30_000,
);

(url ? test : test.skip)(
  "native PostgreSQL managed grant: issued without session or refresh token, per resource, resolved, listed and disconnected",
  async () => {
    const schema = `oauth_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(url!);
    await admin.unsafe(`CREATE SCHEMA "${schema}"`);
    const sql = new SQL(url!, { max: 1 });
    await sql.unsafe(`SET search_path TO "${schema}"`);
    let handle: (request: Request) => Promise<Response> = async () => new Response(null, { status: 503 });
    let down = false;
    const told: [string, string | undefined][] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => handle(request) });
    try {
      const origin = `http://127.0.0.1:${server.port}`,
        resource = `${origin}/mcp`,
        other = `${origin}/admin/mcp`;
      const options: import("@better-auth/core").BetterAuthOptions = {
        baseURL: origin,
        secret: "oauth-postgres-secret-oauth-postgres-secret",
        database: postgresAdapter(sql),
        plugins: [
          jwt({ disableSettingJwtHeader: true }),
          oauthGrantRevocation({
            managedGrants: true,
            onGrantEnded: (userId, clientId) => {
              if (down) throw new Error("host down");
              told.push([userId, clientId]);
            },
          }),
          oauthProvider({
            loginPage: "/login",
            consentPage: "/oauth/consent",
            extensions: [oauthGrantExtension, managedGrantTestExtension],
            scopes: ["mcp", "offline_access"],
            resources: [resource, other],
            enforcePerClientResources: false,
            allowDynamicClientRegistration: true,
            allowUnauthenticatedClientRegistration: true,
          }),
        ],
      };
      for (const ddl of authSchemaSql(options, "postgres")) await sql.unsafe(ddl);
      const auth = betterAuth(options);
      handle = request => auth.handler(request);
      const { internalAdapter } = await auth.$context;
      const user = await internalAdapter.createUser(
        { email: "pg@example.test", name: "PG", emailVerified: true },
        { method: "admin" },
      );
      const registered = await auth.handler(
        new Request(`${origin}/api/auth/oauth2/register`, {
          method: "POST",
          headers: { "content-type": "application/json", origin },
          body: JSON.stringify({
            client_name: "PG assistant",
            redirect_uris: ["https://client.test/cb"],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", JWT_BEARER, "refresh_token"],
            response_types: ["code"],
            scope: "mcp offline_access",
          }),
        }),
      );
      expect(registered.status).toBe(201);
      const clientId = ((await registered.json()) as { client_id: string }).client_id;
      const response = await managedTokenRequest(`${origin}/api/auth`, {
        clientId,
        email: "pg@example.test",
        scope: "mcp offline_access",
        resource,
      });
      const token = (await response.json()) as { access_token: string; refresh_token?: string };
      expect(response.status, JSON.stringify(token)).toBe(200);
      expect(token.refresh_token).toBeUndefined();
      expect(await sql`SELECT count(*)::int AS n FROM "session"`).toEqual([{ n: 0 }]);
      expect(await sql`SELECT count(*)::int AS n FROM "oauthRefreshToken"`).toEqual([{ n: 0 }]);
      const loader = authLoader(async () => auth as unknown as AuthInstance);
      const use = (accessToken = token.access_token, audience = resource) =>
        resolveCaller(new Request(`${origin}/mcp`, { headers: { authorization: `Bearer ${accessToken}` } }), loader, {
          audience,
        });
      expect(await use()).toMatchObject({ subject: user.id, credential: "oauth", clientId });
      // A grant for the second resource is its own record; a refused request changes neither.
      const issued = await managedTokenRequest(`${origin}/api/auth`, {
        clientId,
        email: "pg@example.test",
        scope: "mcp",
        resource: other,
      });
      const second = (await issued.json()) as { access_token: string };
      expect(issued.status, JSON.stringify(second)).toBe(200);
      const refused = await managedTokenRequest(`${origin}/api/auth`, {
        clientId,
        email: "pg@example.test",
        scope: "mcp",
        resource: "https://evil.test/mcp",
      });
      expect(refused.status).toBe(400);
      expect(await sql`SELECT count(*)::int AS n FROM "oauthManagedGrant" WHERE "revoked" IS NULL`).toEqual([{ n: 2 }]);
      expect(await use()).toMatchObject({ subject: user.id });
      expect(await use(second.access_token, other)).toMatchObject({ subject: user.id });
      await sql`UPDATE "oauthClient" SET disabled = true`;
      await expect(use()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      await sql`UPDATE "oauthClient" SET disabled = false`;
      expect(await use()).toMatchObject({ subject: user.id });
      const consents = oauthConsents(auth as never);
      const [listed] = await consents.listOAuthConsents(user.id);
      expect(listed).toMatchObject({ clientId, clientName: "PG assistant", scopes: ["mcp"] });
      // onGrantEnded: a throw ends nothing; otherwise it hears of the disconnect first.
      down = true;
      await expect(consents.revokeOAuthConsent(user.id, listed!.id)).rejects.toThrow("host down");
      expect(await use()).toMatchObject({ subject: user.id });
      down = false;
      expect(await consents.revokeOAuthConsent(user.id, listed!.id)).toBe(true);
      expect(told).toEqual([[user.id, clientId]]);
      await expect(use()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      await expect(use(second.access_token, other)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
      expect(await consents.listOAuthConsents(user.id)).toEqual([]);
    } finally {
      server.stop(true);
      await sql.close();
      await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.close();
    }
  },
  30_000,
);

(url ? test : test.skip)(
  "native PostgreSQL on one connection: a phone reset and a password change tell onGrantEnded, which reads through the endpoint connection",
  async () => {
    const schema = `oauth_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = new SQL(url!);
    await admin.unsafe(`CREATE SCHEMA "${schema}"`);
    const sql = new SQL(url!, { max: 1 });
    await sql.unsafe(`SET search_path TO "${schema}"`);
    try {
      const codes: string[] = [],
        told: [string, number][] = [];
      let auth: ReturnType<typeof betterAuth>;
      const options: import("@better-auth/core").BetterAuthOptions = {
        baseURL: "https://oauth.test",
        secret: "oauth-postgres-secret-oauth-postgres-secret",
        database: postgresAdapter(sql),
        emailAndPassword: { enabled: true },
        plugins: [
          jwt({ disableSettingJwtHeader: true }),
          oauthProvider({ loginPage: "/login", consentPage: "/oauth/consent", extensions: [oauthGrantExtension] }),
          phoneNumber({ sendOTP: () => {}, sendPasswordResetOTP: ({ code }) => void codes.push(code) }),
          oauthGrantRevocation({
            // A host reading the database here goes through the endpoint's own connection.
            onGrantEnded: async userId => {
              const adapter = await getCurrentAdapter((await auth.$context).adapter);
              told.push([
                userId,
                (await adapter.findMany({ model: "session", where: [{ field: "userId", value: userId }] })).length,
              ]);
            },
          }),
        ],
      };
      for (const ddl of authSchemaSql(options, "postgres")) await sql.unsafe(ddl);
      auth = betterAuth(options);
      const context = await auth.$context;
      const user = await context.internalAdapter.createUser(
        {
          email: "phone@example.test",
          name: "Phone",
          emailVerified: true,
          phoneNumber: "+886900000001",
          phoneNumberVerified: true,
        },
        { method: "admin" } as never,
      );
      await context.internalAdapter.linkAccount({
        userId: user.id,
        providerId: "credential",
        accountId: user.id,
        password: await context.password.hash("first-password-123"),
      });
      const post = (path: string, body: unknown) =>
        auth.handler(
          new Request(`https://oauth.test/api/auth${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: "https://oauth.test" },
            body: JSON.stringify(body),
          }),
        );
      expect((await post("/phone-number/request-password-reset", { phoneNumber: "+886900000001" })).status).toBe(200);
      const reset = await post("/phone-number/reset-password", {
        phoneNumber: "+886900000001",
        otp: codes.at(-1),
        newPassword: "second-password-456",
      });
      expect(reset.status).toBe(200);
      expect(told[0]?.[0]).toBe(user.id);
      // A password change that signs out other devices tells from inside its transaction.
      const signedIn = await post("/sign-in/email", { email: "phone@example.test", password: "second-password-456" });
      const cookie = signedIn.headers
        .getSetCookie()
        .map(line => line.split(";")[0])
        .join("; ");
      const changed = await auth.handler(
        new Request("https://oauth.test/api/auth/change-password", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://oauth.test", cookie },
          body: JSON.stringify({
            currentPassword: "second-password-456",
            newPassword: "third-password-789",
            revokeOtherSessions: true,
          }),
        }),
      );
      expect(changed.status).toBe(200);
      expect(told.at(-1)).toEqual([user.id, 1]);
    } finally {
      await sql.close();
      await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.close();
    }
  },
  30_000,
);
