---
description: "How users sign in to a `mantle init` app: email and password by default, first admin setup, the limits that come with passwords, and recipes for email codes, GitHub and other Better Auth methods."
---
# Choose how users sign in

`mantle init` enables email and password through Better Auth. Admin's `/admin/sign-in` and the `/api/auth/*` endpoints
allow registration and sign-in without an email sender. This also applies to apps without a member page.
Choose a method before users sign up. An account created with a password cannot later sign in with GitHub on the same
address (Better Auth answers "account not linked").

| | Email and password (the default) | Email one-time code | GitHub sign-in |
| --- | --- | --- | --- |
| You set up | Nothing outside the app | An email sender ([below](#email-one-time-code)) | A GitHub OAuth App: client ID, client secret, callback URL |
| The app stores | A hash of every password | Hashed one-time codes, for minutes | No password: the GitHub account id, profile and GitHub's access token, encrypted |
| Who can join | Anyone who types an address: addresses are not checked | Anyone who receives mail at the address, unless `src/signup.ts` restricts it | Anyone with a GitHub account, unless `src/signup.ts` restricts it |
| What it costs | Workers Paid, from $5 a month ([pricing](https://developers.cloudflare.com/workers/platform/pricing/)); only an admin can reset a password | A sender; Cloudflare's own needs your domain on Cloudflare | Every user needs a GitHub account |
| If it is misconfigured | On Workers Free, sign-up and sign-in fail on the CPU limit under load (error 1102) | No code arrives: nobody signs in, the admin included | GitHub refuses the callback or the secret: nobody signs in |

Set up [the first admin](#the-first-admin) for the method you choose before opening registration.

**For production, consider GitHub sign-in or email codes.** With them the application never holds a password, so a
copied database or log leaks none, and the address is proven: GitHub checks it and can require two-factor sign-in.
Better Auth has more methods (magic links, passkeys, other OAuth providers); Admin renders magic links, passkeys through
the `SignIn` slot ([Customising Admin](../guides/native-admin.md#sign-in)), and any OAuth provider Better Auth supports.

Each recipe starts from a fresh `mantle init` app. Template edits are diffs; new files are complete. Then run
`pnpm generate`, `pnpm types`, `pnpm check` and `pnpm smoke`, and follow
[the first deploy](deploy-and-operate.md#before-the-first-deploy).

## Email and password

The shell sets `emailAndPassword: { enabled: true, minPasswordLength: 12 }` in `src/auth.ts` and lists
`{ kind: "email-password" }` for Admin in `src/service.ts`. The generated `schema.sql` includes `account.password`.

- **Workers Paid.** Better Auth hashes each password with scrypt, and every sign-up and sign-in computes one. On a
  deployed Worker one hash took about 75–100 ms of CPU (median; up to 175 ms). Workers Free allows 10 ms of CPU per
  request, Paid 30 s ([limits](https://developers.cloudflare.com/workers/platform/limits/#cpu-time)). On Free, single
  sign-ins may pass, but with 10 at a time about one in five failed with error 1102; on Paid none did. Do not lower the
  hash cost to fit.
- **Addresses are not checked.** Without an email sender nothing proves an address, so whoever types one first owns it,
  even one that `src/signup.ts` allows by exact address. Do not trust `email` for access. For a closed group, turn off
  sign-up and create accounts as an admin ([below](#a-closed-group)), or use a method that proves the address.
- **No self-service reset.** A reset link needs an email sender ([below](#forgotten-passwords-and-new-accounts)).
- **Guessing.** Better Auth allows 3 sign-in or sign-up requests per 10 seconds per client IP; nothing limits one
  account across many IPs. On a custom domain, a Cloudflare
  [rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) on `/api/auth/sign-in` adds one.

### Optional member page

The shell leaves `/sign-in` free. To add the recipes example's password page, copy one file from the installed SDK.

```sh
cp node_modules/@aotter/mantle/docs/examples/recipes/src/sign-in.ts src/sign-in.ts
```

In `src/routes.ts`, import the page and serve it in `appRoutes` before the fallback.

```diff
+import { signInPage } from "./sign-in.js";
@@
+  if (request.method === "GET" && new URL(request.url).pathname === "/sign-in") return signInPage();
   return undefined;
```

For member-only pages, return `signInRedirect(request)` from the same module for anonymous visitors.
The form returns the visitor to the requested page after sign-in, registration or a password change.
Changing the password requires the current one and signs out other devices.

### A closed group

Once you are admin, turn off sign-up in `src/auth.ts` and tell Admin, so its sign-in page offers no sign-up, then deploy
again. Sign-up then answers 400, and an admin creates each account with a temporary password
([below](#forgotten-passwords-and-new-accounts)). If you use the [member page](#optional-member-page), remove its
**Create account** button too.

```diff
-    emailAndPassword: { enabled: true, minPasswordLength: 12 },
+    emailAndPassword: { enabled: true, minPasswordLength: 12, disableSignUp: true },
```

```diff
-authRoutes(auth!, { methods: [{ kind: "email-password" }], resolver: caller })
+authRoutes(auth!, { methods: [{ kind: "email-password", signUp: false }], resolver: caller })
```

### Forgotten passwords and new accounts

There is no self-service reset: a reset link needs an email sender (Better Auth's `sendResetPassword`, wired as in
[transactional email](../guides/email.md)), and Admin has no reset button. An admin sets a temporary password, tells the
person, and the person changes it through the [member page](#optional-member-page) or your own UI.
Both calls run in the browser console on an `/admin` page while you are
signed in as admin; type them yourself and never paste code someone sends you. The id comes from
`/admin/api/members?search=<email>`:

```js
// a new account (closed group)
await fetch("/api/auth/admin/create-user", { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ email: "<email>", name: "<name>", password: "<temporary password>", role: "user" }) });
// a forgotten password: also signs that person out everywhere and ends their MCP connections
await fetch("/api/auth/admin/set-user-password", { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ userId: "<id>", newPassword: "<temporary password>" }) });
```

Locally, `pnpm smoke` and `pnpm accept` exercise the same first sign-in on a fresh database with test credentials.

Verified on `wrangler dev --local`: sign-up, sign-in, change, create-user and set-user-password. The CPU figures are
from a deployed Worker on Workers Free and Paid (Better Auth 1.7.14).

## The first admin

For the default password shell, configure these values before serving a **fresh database**.

1. Set `ADMIN_EMAIL` in Wrangler vars and `ADMIN_PASSWORD` in the Worker secret store. For local development set both
   in the ignored `.dev.vars`. Use a unique random initial password (12–128 characters). Never put it in source,
   Wrangler vars, logs or chat. The email is reserved even if the secret is absent.
2. At `/admin/sign-in`, choose **Sign in**, using those credentials. The shell creates one admin through Better Auth.
   A public sign-up cannot claim the reserved email. This proves knowledge of the secret, not ownership of the mailbox.
3. Change the initial password when prompted or use **Account → Change password**. This signs out other sessions
   and revokes OAuth grants. Sign in with the new password to verify it, then remove `ADMIN_PASSWORD`
   from `secrets.required` in `wrangler.jsonc` and from the secret store. Run `pnpm types` after the config change.
   Wrangler reads the initial password from `.dev.vars` only while its name is declared.
   Removing the secret alone does not rotate the stored password. Removing `ADMIN_EMAIL` releases the reservation.
4. Grant additional admins via **More → Members**. Confirm the person's identity first. Invitations require email delivery.

The app's `src/auth.ts` reserves a single durable claim in Better Auth's database-backed verification store before
creating the account. A repeat sign-in, redeploy or changed secret never resets a password or promotes an existing user.
Keep the verification data across deployments. If setup stops after reservation, inspect the account and database
before recovery. A second bootstrap is deliberately blocked. Use the existing admin or trusted operator recovery
for an established installation. Existing applications own their auth configuration.

When replacing password sign-in entirely, remove the password setup hook, reserved-address check and required `ADMIN_PASSWORD` binding too.
For email OTP follow the verified-email example below. For an OAuth-only app, explicitly configure Better Auth's
`adminUserIds` with a trusted account id after confirming the identity. Never grant access based on an unverified address.

## Email one-time code

Better Auth's `emailOTP` signs in with a code sent by email, and proves the address. Locally the code prints in the
`pnpm dev` log; a deployment needs a real sender. `docs/examples/club-events` ships this setup complete, with a sign-up
list that relies on proven addresses. From the template, `src/auth.ts` swaps passwords for codes:

```diff
-import { admin, jwt } from "better-auth/plugins";
+import { admin, emailOTP, jwt } from "better-auth/plugins";
…
-import { authHardening } from "@aotter/mantle/auth/hardening";
+import { authHardening, hashEmailOtp } from "@aotter/mantle/auth/hardening";
…
     admin({ … }),
+    emailOTP({ storeOTP: { hash: otp => hashEmailOtp(secret, otp) }, sendVerificationOTP: async ({ email, otp }) => {
+      // AGENT: replace with a real sender (see docs/handbook/guides/email.md) before deploying.
+      if (!/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) throw new Error("Configure a production email sender.");
+      console.log(`${email}: one-time code is ${otp}`);
+    } }),
…
-    emailAndPassword: { enabled: true, minPasswordLength: 12 },
…
-    // Trusted client IP header and Better Auth's database rate limiter (3 sign-in or sign-up requests per 10 seconds per IP).
+    // Trusted client IP header and Better Auth's database rate limiter (3 OTP requests per minute per IP).
```

`src/service.ts` lists the method Admin's sign-in page shows. For the [optional member page](#optional-member-page),
use `docs/examples/club-events/src/sign-in.ts` in place of the password form.

```diff
-authRoutes(auth!, { methods: [{ kind: "email-password" }], resolver: caller })
+authRoutes(auth!, { methods: [{ kind: "email-otp" }], resolver: caller })
```

The sender, wired as in [transactional email](../guides/email.md):

- **Cloudflare Email Service** (the `send_email` binding): "You must be using Cloudflare DNS to use Email Service", so
  the sending domain is a zone on your account ([send emails](https://developers.cloudflare.com/email-service/get-started/send-emails/)).
  Sending to any recipient needs Workers Paid; on Free it reaches only verified addresses of your own account
  ([pricing](https://developers.cloudflare.com/email-service/platform/pricing/)). It is in beta.
- **Another provider's HTTP API**, called from your `EmailSender`: the domain need not be on Cloudflare; the provider's
  domain rules apply, and its API key is one more secret.

`pnpm smoke` and `pnpm accept` read the code from the dev log. Follow `club-events` to promote the first verified
`ADMIN_EMAIL` sign-in with `d1BootstrapAdmin`
([Identity helpers](authentication.md#identity-helpers)).

Verified: the dev-log code with `pnpm smoke` and `pnpm accept`; no production sender was exercised.

## GitHub sign-in

`src/auth.ts` adds GitHub and encrypts GitHub's token at rest with `BETTER_AUTH_SECRET`. Passwords stay on a local
origin only, so `pnpm smoke` and `pnpm accept` still sign in without GitHub:

```diff
+  const local = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
…
   return { database: d1Adapter(env.DB), secret, baseURL: origin, basePath: "/api/auth", plugins,
-    emailAndPassword: { enabled: true, minPasswordLength: 12 },
+    // Passwords for local runs only (pnpm smoke, pnpm accept); a deployment signs in with GitHub only.
+    emailAndPassword: { enabled: local, minPasswordLength: 12 },
+    // Sign in with GitHub: an OAuth App whose callback URL is ${PUBLIC_ORIGIN}/api/auth/callback/github.
+    socialProviders: { github: { clientId: env.GITHUB_CLIENT_ID || "schema-generation-placeholder", clientSecret: env.GITHUB_CLIENT_SECRET || "schema-generation-placeholder" } },
+    account: { encryptOAuthTokens: true },
   …
-  if (!env.BETTER_AUTH_SECRET || !env.PUBLIC_ORIGIN) throw new Error("Authentication setup is incomplete.");
+  if (!env.BETTER_AUTH_SECRET || !env.PUBLIC_ORIGIN || !env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) throw new Error("Authentication setup is incomplete.");
```

`src/service.ts` lists the methods Admin's sign-in page shows:

```diff
-authRoutes(auth!, { methods: [{ kind: "email-password" }], resolver: caller })
+authRoutes(auth!, { methods: [{ kind: "social", provider: "github" }, ...(/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(env.PUBLIC_ORIGIN) ? [{ kind: "email-password" as const }] : [])], resolver: caller })
```

If you have a member page, link it to GitHub with a form that POSTs
`{ provider: "github", callbackURL }` to `/api/auth/sign-in/social` and follows the returned `url`.
`wrangler.jsonc` makes a deploy refuse to upload without the two secrets. Add both to
`.dev.vars`, then run `pnpm types`. Placeholder values are enough locally, because local runs sign in with a password:

```diff
       "BETTER_AUTH_SECRET",
-      "PUBLIC_ORIGIN"
+      "PUBLIC_ORIGIN",
+      "GITHUB_CLIENT_ID",
+      "GITHUB_CLIENT_SECRET"
```

```sh
printf 'GITHUB_CLIENT_ID=local-placeholder\nGITHUB_CLIENT_SECRET=local-placeholder\n' >> .dev.vars
```

The OAuth App ([GitHub's steps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)):
Settings → Developer settings → OAuth Apps → New OAuth App, with Homepage URL `PUBLIC_ORIGIN` and Authorization callback
URL `PUBLIC_ORIGIN` followed by `/api/auth/callback/github`; then generate a client secret, which GitHub shows once.
Create the production one at the deploy, once the origin is settled
([step 6](deploy-and-operate.md#before-the-first-deploy)). To try the GitHub button locally, create a second one for
`http://127.0.0.1:8787` and put its values in `.dev.vars`; the production secret never goes there.

For [the first admin](#the-first-admin), use the OAuth-only setup if you disable passwords.

> **Verification status:** the GitHub social-provider recipe has not yet been exercised end to end against a real
> GitHub OAuth App. Verified locally: everything short of GitHub's own redirect and callback.

## Other methods

Better Auth's plugins add the rest; each needs its plugin in `src/auth.ts` and its method in `src/service.ts`
(`authRoutes` `methods`), which is what Admin's sign-in page renders:

| Method | Better Auth | `methods` entry | Needs |
| --- | --- | --- | --- |
| Magic link | `magicLink` plugin | `{ kind: "magic-link" }` | An email sender |
| Another OAuth provider (Google, Microsoft, …) | `socialProviders.<name>` | `{ kind: "social", provider: "<name>" }` | The provider's app: client ID and secret |
| Any OAuth 2.0 / OIDC provider | `genericOAuth` plugin | `{ kind: "oauth2", providerId: "<id>" }` | The provider's app |
| Passkeys | `@better-auth/passkey` | `{ kind: "passkey" }`, rendered by your `SignIn` slot | Another method to create the account first |

[Authentication](authentication.md) has the
`auth.ts` contract these changes keep.
