# App shell

The wiring every Mantle Cloudflare app needs, ready to copy: Better Auth (email and password, admin + user roles),
one Worker fetch (auth routes → your routes → Admin → MCP → generated REST), the Admin console assets, and a
local acceptance kit. It has no business manifests: add your own, taking patterns from the examples (`mantle help examples`).

## Start an app

```sh
npx @aotter/mantle@<exact version> init my-app   # writes this shell once, Mantle packages pinned to that version
cd my-app
pnpm install
# add manifests/*.yaml (mantle help four-atoms; patterns: mantle help examples)
pnpm generate          # writes generated/ and lists any `handler: { ref }` to implement in src/handlers.ts
pnpm types && pnpm check       # each builds once (see Which steps build)
cp .dev.vars.example .dev.vars  # set the auth secret, ADMIN_EMAIL and a unique ADMIN_PASSWORD
pnpm db:init                   # optional seed.sql for static reference data, then pnpm db:seed (see Seed data)
pnpm dev                       # builds, rebuilds on change; sign in at /admin/sign-in (see Sign-in)
pnpm smoke                     # builds; runs smoke.mjs, which you write on smoke-kit.mjs (init does not create it)
pnpm accept                    # builds; prints a signed-in URL per role for fresh evaluators (see Independent acceptance)
pnpm test                      # Admin MCP App check of the last build: needs Chrome (npx playwright-core install chromium, or MANTLE_TEST_CHROMIUM=<executable>)
```

### Which steps build

`wrangler.jsonc` sets `mantle bundle src/index.ts dist` as Wrangler's custom build. These steps run it (marked
**builds**); the others do not:

| Step | Builds? |
|---|---|
| `pnpm generate`, `pnpm db:init`, `pnpm db:seed` | no |
| `pnpm test` | no; it tests the last build |
| `pnpm types` (`wrangler types`) | **builds**: Wrangler reads the built entry's exports for Durable Object and service binding types |
| `pnpm check` | **builds** once, in `wrangler types --check`; `generate --check` and `tsc` do not |
| `pnpm build` | **builds** |
| `pnpm dev` | **builds** at start, then again on every change under `src/` or `generated/` |
| `pnpm smoke`, `pnpm accept` | **build** once each: both start `wrangler dev` |

Wrangler has no option to skip the custom build for `wrangler types`. The Admin console is rebuilt only when the
installed Admin packages change or the app has `src/admin.tsx`, so a repeated build mostly rebuilds the Worker.

First run, after `pnpm install` and your manifests: `pnpm generate`, `pnpm types`, `pnpm check`,
`cp .dev.vars.example .dev.vars` (`pnpm dev` needs the secrets `wrangler.jsonc` requires), `pnpm db:init`, then
`pnpm dev` or `pnpm smoke`. Right after `pnpm types`, `pnpm check` repeats its build; run it anyway, because it is the
same check CI and hand-off use.

Routine edit, with `pnpm dev` running:

1. Edit `manifests/*.yaml`, then `pnpm generate`. Wrangler does not watch `manifests/`, so the last build keeps
   serving until something under `src/` or `generated/` changes. From the next change under `src/` until you
   generate, each change prints one line, `Generated output in generated is stale (...)`, and the dev server holds
   requests instead of running stale code. Writing `generated/` rebuilds. If you undo the manifest edit instead,
   nothing rebuilds until the next change under `src/` or a restart of `pnpm dev`.
2. `pnpm types` only when `generate` or you changed `wrangler.jsonc` (bindings, secrets, vars).
3. Edits under `src/` rebuild by themselves.
4. Before handing off: `pnpm check`, then `pnpm smoke`.

npm works too (`npm install`, `npm run …`). `package.json` pins `@better-auth/core` and `@better-auth/utils` even though
the shell does not import them: they are the exact versions the SDK's Better Auth peers require, and without them a fresh
install resolves newer ones (npm ERESOLVE, or a second Better Auth type tree under pnpm). Keep every Better Auth package
on one version.

## Files you edit

| File | What it is for |
|---|---|
| `manifests/*.yaml` | Your Schemas, Views, Procedures and Triggers. `pnpm generate` compiles every file here. |
| `src/handlers.ts` | Code for each `handler: { ref }` Procedure. The Store it receives is bound to the same caller. |
| `src/routes.ts` | App-owned routes: visitor pages, SEO files, webhooks and callbacks. |
| `src/admin.tsx` | Optional, not shipped: the Admin entry (`defineAdmin(admin, { nav, pages, home, components, plugins, mcp })`) `mantle bundle` builds instead of the built-in one. Add it to group the sidebar or replace Admin regions; see docs/handbook/guides/native-admin.md. |
| `src/sign-in.ts` | Member sign-in page at `/sign-in` (email and password: sign in, create an account or change the password, then back to `?return=`) and `signInRedirect(request)` for pages that need a signed-in visitor. Unstyled; delete it if the app has no member pages. |
| `src/schedule.ts` | Cron work. Add the cron to `wrangler.jsonc` `triggers.crons`. |
| `src/signup.ts` | `allowSignUp(env, email)`: who may create an account (allow-all by default). `auth.ts` calls it before Better Auth creates a user. Passwords prove no address, so an email allowlist here needs a sign-in method that does (see Sign-in). |
| `src/auth.ts` | Better Auth options. Two roles only: `admin` (the admin layer) and `user`. Email and password by default; the first admin signs in with the setup credentials. |
| `smoke.mjs` | Your acceptance steps on `smoke-kit.mjs` (fresh local D1, a signed-in session per user, REST/MCP/Admin calls). |
| `public/` | Optional static files. `mantle bundle` copies them into `dist/client`: `public/assets/*` is served at `/assets/*` by the edge without running the Worker; other files (for example `public/favicon.ico`) go through the Worker, which serves them from `ASSETS`. `public/admin` is reserved. Cloudflare's default is `Cache-Control: max-age=0, must-revalidate` with an ETag; for content-hashed files add a `public/_headers` rule with `max-age=86400, immutable` (a day, because the edge sends the rule on its 404 for a missing file too); `mantle bundle` appends Admin's `/admin/assets/*` rule, and with browser entries in `src/client/` the `/assets/client/h/*` rule for their content-hashed copies, to the copy in `dist/client` unless the file has one for that path. `wrangler dev` rebuilds on changes under `src` and `generated` only: after editing `public/`, save a file in `src` or restart it. |
| `accept.mjs` | Independent acceptance setup: one URL per role that carries its session, plus a minimal MCP client. Add a fixtures module for realistic data. |

`src/service.ts` and `src/index.ts` rarely change. The default shell mounts REST and MCP together. If the app deliberately
chooses asymmetric exposure, delete the blocks marked `MCP / OAuth (deliberate exception)` in `auth.ts` and `service.ts`;
HTTP-only Procedures will keep generating with a warning. `fetchService` gives a response that states no
`Cache-Control` `private, no-store`, so a cache in front of the Worker never keeps it by default; the smoke kit fails a
response without one ([caching](../../handbook/guides/caching.md)). The SDK reads the local issuer's keys in process
([Verifying access tokens on Workers](../../handbook/cloudflare/authentication.md#verifying-access-tokens-on-workers)).
The Worker opts in to `enable_request_signal` so MCP tools can stop cancellable work when the client disconnects.
See [progress and cancellation](../../handbook/guides/mcp-apps.md#progress-and-cancellation) for deployed behavior.

Search for `AGENT:` to find what an app must fill in.

## Seed data

Create test records through the app: your `smoke.mjs` or an `accept.mjs` fixtures module calls the app's own REST, MCP
or Admin operations as a signed-in user, so Mantle fills `id`, `version`, `created_at`, `updated_at`, `author_id`
and the publishing `status`/`published_at`. Keep `seed.sql` for static reference data no surface writes; native SQL
must set those columns itself, timestamps as integer microseconds on D1. An omitted `updated_at` stores `0`, which
Admin shows as 1970. `mantle help local-testing` (Seed data) has a complete seed:

```sql
INSERT INTO categories (id, version, created_at, updated_at, name) VALUES
  ('books', 1, 1767225600000000, 1767225600000000, 'Books');
```

## Sign-in

The shell signs people in with email and password through Better Auth (`emailAndPassword` in `src/auth.ts`): Admin's
sign-in page at `/admin/sign-in` and the member page at `/sign-in` both create accounts and sign in, and need no email
sender. Know its limits before you deploy:

- **Workers Paid.** Better Auth hashes passwords with scrypt, about 75–100 ms of CPU per sign-in or sign-up. The Workers
  Free plan allows 10 ms of CPU per request, so sign-in fails there. Use a paid plan, or a sign-in method that does not
  hash on the Worker.
- **Addresses are not verified.** Whoever types an address first owns that account, so `allowSignUp` cannot admit by
  email. For a closed group, set `disableSignUp: true` in `emailAndPassword` and `{ kind: "email-password", signUp: false }`
  in `src/service.ts` (Admin then offers no sign-up) and create the accounts yourself, or use a method that proves the
  address.
- **No self-service reset.** A forgotten password needs an email sender (`sendResetPassword`); until you add one, an admin
  sets a new one with Better Auth's admin `setUserPassword`. A signed-in member changes their own on `/sign-in`.

**The first admin.** On an empty database set `ADMIN_EMAIL` and a unique initial `ADMIN_PASSWORD` (12–128 characters)
in ignored `.dev.vars`. In production use a Worker secret for the password. Choose **Sign in** at `/admin/sign-in`.
Change the password when prompted or in the account menu, verify the new one and remove `ADMIN_PASSWORD`
from `secrets.required` in `wrangler.jsonc` and the secret store. Run `pnpm types` after the edit.
Public registration cannot claim the reserved email. Setup runs once and never changes existing accounts.
See `mantle help cloudflare/sign-in-methods` for deployment and other sign-in methods.

**Other methods.** Email codes, magic links, GitHub and other OAuth providers, and passkeys are Better Auth plugins
Mantle's Admin already renders: `mantle help cloudflare/sign-in-methods` has each one, with the files to change.

## Local testing notes

- Better Auth allows 3 sign-in or sign-up requests per 10 seconds per client IP. `smoke-kit.mjs` signs each user in
  from its own `cf-connecting-ip`; when testing by hand, wait a few seconds or vary that header.
- `smoke-kit.mjs` signs the owner in with local test credentials, exercising the real first sign-in.
- More administrators: in Admin, **More → Members** grants Admin to an existing member. `docs/handbook/cloudflare/authentication.md` (Identity helpers) has the same operations as an API.
- Admin HTTP routes are listed in `docs/handbook/guides/native-admin.md`.

`mantle help local-testing` lists what the smoke covers: every Procedure at its edges, each caller's isolation,
visitor pages without JavaScript, MCP discovery and Admin's MCP App.
Scripted smoke is not independent acceptance; before reporting a user-facing
deliverable done, follow the independent acceptance guide: `mantle help agent-workflow-acceptance`. Hand off with
its layered report ("Report done-ness in layers"): smoke and `pnpm test` are layer 2, `pnpm accept` rounds layer 3.

### Independent acceptance

`pnpm accept` (optionally `pnpm accept --fixtures fixtures.mjs --user member@example.test`, and `--open` to open the signed-in admin's Developer UI in your browser; with npm, `npm run accept -- --fixtures …`) starts the app on a fresh local D1,
signs the admin in, runs your fixtures module, signs the user in and prints one local URL per role:

```text
visitor (anonymous): http://127.0.0.1:18741
admin (owner@example.test): http://127.0.0.1:46467  MCP http://127.0.0.1:46467/mcp/admin  Admin http://127.0.0.1:46467/admin
user (member@example.test): http://127.0.0.1:42607  MCP http://127.0.0.1:42607/mcp
```

Each URL forwards to the app with that role's session; the evaluator never sees a cookie, and the URL refuses
`/api/auth/*`, so it cannot sign out, sign in as someone else or mint credentials. Give an evaluator only its role's URL:

- MCP: configure the URL as a streamable HTTP MCP server, or, without an MCP client,
  `node accept.mjs mcp <url>/mcp` lists the tools and `node accept.mjs mcp <url>/mcp <tool> '<json>'` calls one.
- Admin and member pages: open the URL in a browser (a person's, or Playwright for an agent); it is already
  signed in.
- REST: send requests to the URL with no credential.

The fixtures module's default export receives `{ call, mcp, signIn, sql, sessions, user }` and runs between the two
sign-ins, so an invite-only app can admit the user first. Create records through the app's own REST/MCP as real
users (other members' records, several states, more than one page); `sql` is for what no surface may write, and returns storage column names (lower case unless aliased).
Ctrl-C stops the app and deletes its data. To accept an external MCP host's OAuth connection instead, see the guide.

### MCP acceptance

Generation declares tools; the app owns whether and where a remote endpoint is mounted.
In your `smoke.mjs`, reuse the generated static tool names rather than maintaining a second list:

```js
import assert from "node:assert/strict";
import { assertMcpDiscovery, smoke } from "./smoke-kit.mjs";
import { developerConsole } from "./generated/admin-descriptors.ts";

await smoke(async ({ origin, owner, signIn, mcp }) => {
  const cookie = await signIn(owner);
  const tools = developerConsole.interfaces.callable.filter(tool => tool.surface === "admin");
  await assertMcpDiscovery(`${origin}/mcp/admin`, { tools, headers: { cookie, origin } });
  // Denial is a separate assertion, not successful discovery.
  assert.equal((await mcp("/mcp/admin")).status, 401);
});
```

Node 22.22+ can read this pure static
TypeScript descriptor directly; no generated request handlers are executed to derive expected names.
A TypeScript smoke scenario can instead import `tools` from generated `mcp.ts`.
Explicitly select the permitted subset if the app narrows authorization, and include any app-composed tools.
Mantle serves both MCP protocol eras. The kit shipped with new apps speaks revision 2026-07-28 (`mcpRequest` in the
kit builds one such request): the assertion checks `server/discover`, forwards supplied identity/session headers, reads
all tools/list pages, then checks that a 2025-era `initialize` is served too, and compares exact names without calling
business tools. JSON/SSE protocol failures, missing routes, unexpected/missing tools and repeated/excessive pagination
fail; it never obtains credentials or mounts routes.

An app made by an earlier `mantle init` owns copies of `smoke-kit.mjs` and `accept.mjs` that speak the 2025 form (an
`initialize` handshake, requests without the `_meta` envelope). That older kit keeps working: Core's tests run the kit
released with 0.2.2-alpha.7 against the current Core. Replace it with this shell's only if you want the 2026-07-28
form or the two-era assertion.

This local cookie test does not prove OAuth Bearer or an external client's connection. Test those separately
with supplied credentials and record their results as layer 4 of the layered report. For each declared interface,
the existing handoff/README/test report must say verified (command, identity and result), intentionally not exposed,
or deferred/unverified with a reason. WebMCP-only applications remain valid; an interrupted preview must retain the remote acceptance item
as deferred rather than silently claiming completion.
