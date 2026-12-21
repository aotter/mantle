/** Application-owned Better Auth; this module loads only on an auth request. */
import { betterAuth } from "better-auth/minimal";
import { admin, jwt } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements } from "better-auth/plugins/admin/access";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { oauthGrantExtension, oauthGrantRevocation } from "@aotter/mantle/auth/oauth";
import { d1Adapter } from "@aotter/mantle/auth/adapter";
import { authHardening } from "@aotter/mantle/auth/hardening";
import { APIError } from "better-auth/api";
import type { BetterAuthOptions } from "better-auth/types";

const ac = createAccessControl(defaultStatements);
/** Schema generation (`mantle generate --auth src/auth.ts`) reads these options without constructing Better Auth. */
export function authOptions(env: Env) {
  const origin = env.PUBLIC_ORIGIN || "https://example.invalid";
  const secret = env.BETTER_AUTH_SECRET || "schema-generation-placeholder-secret";
  // Admins by user id (Better Auth's adminUserIds): sign up, copy the id from /api/auth/get-session, set ADMIN_USER_IDS
  // (comma-separated) and deploy again. An id, unlike an unverified address, is the account itself.
  const adminUserIds = (env.ADMIN_USER_IDS ?? "").split(",").map(id => id.trim()).filter(Boolean);
  // Sign-up gate: runs only when Better Auth creates a user (never at schema generation). src/signup.ts loads lazily
  // because it may import generated code. Passwords prove no address: the gate cannot trust the email it is given.
  const admit = async (user: { email: string }) => {
    if (await (await import("./signup.js")).allowSignUp(env, user.email)) return;
    throw new APIError("FORBIDDEN", { message: "Sign-up is limited to invited members." });
  };
  const plugins = [
    // Two roles: admin (the admin layer: Admin console, admin MCP, `surface: admin`) and user (every signed-in member).
    admin({ defaultRole: "user", adminRoles: ["admin"], adminUserIds, ac, roles: { admin: ac.newRole(defaultStatements), user: ac.newRole({ user: [], session: [] }) } }),
    // --- MCP / OAuth (deliberate exception): remove only when the app intentionally chooses asymmetric exposure.
    jwt({ disableSettingJwtHeader: true }),
    // Ends a user's OAuth grants (offline ones too) on password reset, admin ban or session revocation.
    oauthGrantRevocation(),
    // The client must request and consent to offline_access to receive a rotating refresh token.
    mcp({ loginPage: "/admin/sign-in", consentPage: "/admin/oauth/consent", resource: `${origin}/mcp`, scopes: ["mcp", "offline_access"], clientRegistrationDefaultScopes: ["mcp", "offline_access"], extensions: [oauthGrantExtension], allowDynamicClientRegistration: true, allowUnauthenticatedClientRegistration: true, allowPublicClientPrelogin: true, clientRegistrationClientSecretExpiration: "90d" }),
    cimd({ fetchClientMetadataResource: (input, init) => fetch(input, { ...init, redirect: "manual" }), metadataProfile: "mcp-2026-07-28" }),
    // --- end MCP / OAuth
  ];
  return { database: d1Adapter(env.DB), secret, baseURL: origin, basePath: "/api/auth", plugins,
    // Email and password, with no email sender: addresses are not verified and there is no self-service reset. Each
    // hash costs about 75-100 ms of CPU, so deploy on Workers Paid (Free allows 10 ms). AGENT: for other sign-in methods
    // (email code, magic link, GitHub, passkeys) run: mantle help cloudflare/sign-in-methods
    emailAndPassword: { enabled: true, minPasswordLength: 12 },
    // The jwt plugin's cookie-to-JWT endpoint is unused; OAuth tokens come from the provider.
    disabledPaths: ["/token"],
    // Trusted client IP header and Better Auth's database rate limiter (3 sign-in or sign-up requests per 10 seconds per IP).
    ...authHardening({ ipAddressHeaders: ["cf-connecting-ip"], baseURL: origin, errorURL: "/admin/sign-in" }),
    databaseHooks: { user: { create: { before: admit } } },
    session: { storeSessionInDatabase: true }, verification: { storeInDatabase: true },
  } satisfies BetterAuthOptions;
}
export function createAuth(env: Env) {
  if (!env.BETTER_AUTH_SECRET || !env.PUBLIC_ORIGIN) throw new Error("Authentication setup is incomplete.");
  return betterAuth(authOptions(env));
}
