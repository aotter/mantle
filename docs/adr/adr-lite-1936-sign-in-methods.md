# ADR-lite: Sign-in methods beyond email OTP

**Status:** Accepted (revision 5), issue #1936. Builds on ADR-0014. Later amendments supersede earlier defaults.
Better Auth owns sign-in. Applications build passkey experiences on the existing seams.

## Decision

1. **A `passkey` sign-in method entry.** `authRoutes` `methods` accepts `{ kind: "passkey" }` when the application
   enables `@better-auth/passkey` in its own `auth.ts`. Admin lists it to the slot below and renders nothing for it.
2. **A sign-in page slot.** `SignIn` receives the methods, the return path, the OAuth authorize query and the email
   field's `autocomplete`. An application adds or replaces methods there without forking Admin.
3. **A post-sign-in step.** `onSignedIn(next)` runs after an in-page sign-in. An application may run its own step and
   then continue to `next` unchanged: Better Auth's OAuth authorize continuation (for example an MCP connector's) or the
   return path.
4. **`rpID` defaults to the auth host.**

Email OTP stays the first sign-in and the recovery path in the app shell.

## Constraints recorded

- **`rpID`.** A passkey is usable by every origin under its `rpID`, so a parent-domain `rpID` is acceptable only when
  the deployment owns the whole registrable domain.
- **No enforced user verification.** Better Auth 1.7's passkey plugin verifies sign-in with
  `requireUserVerification: false`; a user-presence-only assertion signs in. Its sign-in endpoint therefore does not
  prove that the person is present and is not an approval verifier (ADR-lite #1937).
- **Fresh session.** The plugin registers a passkey only for a recent session. Where an application lets people add or
  remove passkeys, a short window (minutes), refusal under impersonation and a notice to the person are advisable.
- **One WebAuthn request at a time.** A browser runs one; a page that starts a conditional (autofill) request aborts it
  before starting another.

## Out of scope for Core and Admin

Passkey sign-in UI, autofill, an "add a passkey" prompt, passkey sign-in inside an OAuth authorize flow, passkey
management screens, and a password method. Password sign-in remains plain Better Auth configuration in an application's
own `auth.ts`; Core's grant revocation on password reset and change already applies.

## Acceptance

- `methods` with `{ kind: "passkey" }` reaches the slot; the default renders nothing for it.
- The slot changes the email input and adds a method without a fork, and still mounts with no methods.
- `onSignedIn` receives Better Auth's continuation unchanged.
- The handbook states the `rpID` rule and that the plugin's sign-in does not enforce user verification.

## Amendment (revision 4, 2026-12-21): email and password by default

The project owner chose email and password as the app shell's default sign-in, built from Better Auth's own
capabilities only. This supersedes "keeps the app shell passwordless by default", "Email OTP stays the first sign-in
and the recovery path in the app shell" and "a password method" under Out of scope. Passkey UI stays out of scope.

1. **An `email-password` method entry.** `authRoutes` `methods` accepts `{ kind: "email-password", signUp?: boolean }`
   when the application enables Better Auth's `emailAndPassword`. Admin renders it: sign in, and create an account
   unless `signUp: false` (for `disableSignUp`), both at Better Auth's own endpoints. Like the email code, it passes the
   OAuth authorize query on and calls `onSignedIn` with Better Auth's continuation.
2. **The app shell.** It enables `emailAndPassword` (12 characters at least) and names its admins with the admin
   plugin's `adminUserIds`, read from `ADMIN_USER_IDS`. It no longer promotes `ADMIN_EMAIL` with `d1BootstrapAdmin`:
   a password proves no address, and an id is the account itself.

Constraints recorded, and stated in the handbook ("Choose how users sign in"):

- **Workers Paid.** scrypt costs about 75–100 ms of CPU per sign-up or sign-in; Workers Free allows 10 ms.
- **Unverified addresses.** A sign-up gate cannot trust the email it is given. An app that admits by address uses a
  method that proves it; `club-events` keeps email OTP for its members list.
- **No self-service reset** without an email sender; an admin sets a temporary password.

Acceptance: an Admin browser test signs in, signs up, continues an OAuth authorization and hides sign-up when told to;
the `recipes` example's smoke runs on the password shell and `club-events` on email codes. The Deploy to Cloudflare
templates pin a published release and keep email codes until they move to one with this method.

## Amendment (revision 5, 2026-12-24) — first admin and password rotation

The owner chose one first sign-in at the normal endpoint in place of the revision 4 id lookup and redeploy.
The default shell reserves `ADMIN_EMAIL` against sign-up. On an exact credential match, a server-only call to
Better Auth creates a new administrator. No existing user is promoted. The application claims initialization once
using Better Auth's database-backed reservation before creation. A partial failure requires operator recovery.
This favors a closed setup over silently granting access again. The initial secret cannot reset credentials.
Remove it after rotating the password. The SDK still honors applications that configure `adminUserIds`.

The shell marks the first successful response with `X-Mantle-Initial-Password: 1` to suggest rotation.
Admin offers password changes only for the advertised password method, preserves the sign-in continuation and
requests revocation of other sessions. OTP and OAuth hosts need no password setup. The recipes smoke and Admin
browser tests cover these boundaries. No new CLI command, schema or auth endpoint.
