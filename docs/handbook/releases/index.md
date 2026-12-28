---
description: Every Mantle release line — what 0.2.x changes, and what each stable 0.1.x release contained.
---
# Releases

Mantle publishes to npm under the `@aotter/*` scope. A **stable** release is a
plain `X.Y.Z` version on the `latest` dist-tag and is the only kind intended
for production. Prereleases (`alpha`, `rc`) let a release be prepared in the
open; installing one means choosing an exact version, not a channel.
[GitHub Releases](https://github.com/aotter/mantle/releases) is the canonical
change history; this page is the narrative one.

From 0.2.0-alpha.7, Mantle publishes three packages together at one version:
`@aotter/mantle` (native SDK, compiler and CLI), `@aotter/mantle-ui` (pure UI),
and `@aotter/mantle-admin` (optional Admin server, SPA and MCP App).
Pin every package you use to the same exact version and upgrade them together.

## Upgrade an application

1. Pin every Mantle package to the same exact published version; never follow a dist-tag. Read every release section
   between your version and the target, including its breaking changes.
2. Regenerate with the project's own command and review the emitted TypeScript, SQL and policy diffs. A schema change
   needs a data-preserving migration written with the host's tool and rehearsed on a copy
   ([Install and change schemas](../cloudflare/deploy-and-operate.md#install-and-change-schemas)); the initial
   `schema.sql` never rebuilds production tables.
3. Keep users, sessions, content and application code. Follow [Customising Admin](../guides/native-admin.md#customising-admin)
   for the application-built Admin; old UI subpaths have no aliases.
4. Re-run the project's checks, member and Admin sign-in, affected REST/MCP/Admin routes, private-field visibility, OCC and
   unknown outcomes, then [acceptance](../guides/agent-workflow-acceptance.md) before an authorized cutover. Updating a
   dependency never publishes a package.

From 0.1.x, follow [Upgrade 0.1 to 0.2](upgrade-0.1-to-0.2.md) instead: a new database, a reviewed and rehearsed data
move, and never booting 0.2 against a 0.1.x database.

## 0.2.3 — in preparation

### Upgrading to 0.2.3-alpha.16

Pin all Mantle packages you use to `0.2.3-alpha.16` together. Existing sign-in screens require no changes.
To enable code resend in `SignInFlow`, supply localized `resend` labels. Return `retryAfter` in seconds
when delivery is rate-limited. Verify that failed sends preserve the entered code and successful resends
clear it. Delivery through your email provider and its rate limits remain unverified.

### Upgrading to 0.2.3-alpha.15

Pin all Mantle packages you use to `0.2.3-alpha.15` together. Regenerate and verify sign-in, Admin operations,
MCP visibility and paging. Existing application data migrations and deployed latency remain unverified.

**Breaking:**

- Built-in `delete`, `detach`, `follow`, `ignore` and `anonymize` policies (#2340) →
  [custom erasure](../guides/account-erasure.md) with a reason and an idempotent `erase(db, request)` handler
  via `--erasure`. Keep `retain` reasons. Finish pending requests before upgrading. Own the transaction and
  deduplicate by `requestId`, review migrations and confirm the new plan and release.
- Unfiltered MCP discovery with `discovery: "authorized"` and no callback (#2341) → per-caller filtering.
  Set `discovery: "all"` for the full catalog.
- Mixed-type paging joins and ambiguous derived columns (#2345) → match declared key types for to-one joins
  and use distinct, explicit column aliases.
- Default `/sign-in` and copy-only `mantle init` in a directory with manifests (#2348) →
  [opt in to sign-in](../cloudflare/sign-in-methods.md) and preview with `mantle init --dry-run`.
  Manifest-driven initialization needs pnpm. Use an empty directory for the shell alone.
- Implicit native operations from Admin MCP triggers (#2351) → set `Procedure.spec.admin: true` to register
  a native operation. Keep the trigger for MCP and set `admin: false` for tool-only procedures.
- Scalar-only `UserField` and `UserValue` unions (#2353) → handle `type: "record"` and narrow array elements
  before treating them as scalars. Upgrade the runtime before generating [record fields](../reference/authorization.md),
  then refresh target pins. Existing scalar declarations need no changes.

### Upgrading to 0.2.3-alpha.14

Pin all Mantle packages you use to `0.2.3-alpha.14` together and regenerate. Test sign-in, draft saves and
publication with your data before upgrading. Production latency and existing application migrations remain unverified.

**Breaking:**

- `mantle init` defaults to email and password (#2320, #2338). Email code and verified-email promotion →
  [first sign-in](../cloudflare/sign-in-methods.md#the-first-admin) with `ADMIN_EMAIL` and the `ADMIN_PASSWORD`
  Worker secret. Use **Sign in**, change the password and remove the setup secret. No user id or second deploy
  to grant access. Admin offers **Change password** when the host advertises `email-password`.
  Passwords need Workers Paid, prove no address and have no self-service reset without a sender.
  Existing apps keep their own `src/auth.ts`. Preserve existing grants when migrating, as setup never promotes
  an existing account. `club-events` and the Deploy to Cloudflare templates keep email codes.
- describe's erasure plan publishes each `ignore` entry as an edge, like `follow` (#2316, #2321).
  `ignore: { field: reason }` → `ignore: [{ field, schema, column, partition?, reason }]`, sorted by field. A plan with
  `ignore` gets a new `planHash`, so a host re-reads describe and re-pins; retargeting an ignored reference now changes
  it too. A plan without `ignore` keeps its hash.
  - A detach that clears a field can now fail generation if a transition check forbids that change (#2319).
    If clearing the field is intended, `NEW.field = OLD.field` → `NEW.field = OLD.field OR NEW.field IS NULL`.
- Store now protects published rows by default, including system writes, batches and ref handlers (#2322).
  Review [live edits](../concepts/lifecycle-and-locales.md#editing-live-content) before upgrading.
  - For an intentional live change, `update(id, data, { lock })` → `update(id, data, { lock, live: true })`.
    Only set this in authorized application code. To permit all generic live edits including Admin, opt into
    `publishing.liveEdits` on the Schema. Keep draft changes separate if the current revision must stay online.
  - Editing archived content → call `unpublish` first to restore the draft. Deleting published content →
    call `unpublish` first. Use the new version for the following write.
  - For custom MCP host pins on Schema tools, `schema:<name>` → `admin:tool:<toolName>`. Authorization still
    receives the Schema target.
- Admin now writes through the generated Store (#2333, #2334). Old bindings lack `store` → run `mantle generate`
  with matching SDK and Admin versions before serving requests.
  - For direct users of `@aotter/mantle-admin/server/native`, `nativeEntryProcedure` and `nativeEntryData` →
    `store(db, caller).collection(name)`. Keep form and input validation in the caller.
  - `NativeProcedureAdapter` → `NativeAdapter`. `RefChecks` and `NativeEntryProcedures` → no replacement (#2334).
  - A live edit in Admin or a singleton's MCP tool can no longer clear a required `nullable` field of a published row
    (#2323). It is refused with `INPUT_VALIDATION_FAILED`, and publishing a draft with such a field empty names the field
    instead of answering `CONFLICT`. A published row that already lost one stays editable in Admin once the save fills it;
    an empty `readOnly` field, which no editor can fill, does not block the save.
  - The `publishing` lock has one message per case on every surface: "Only drafts may be edited. Unpublish or restore the
    entry first.", "Restore the archived entry before editing." or "Unpublish before deleting this entry." Match on
    `kind` and `lock`, not on the text.
  - Admin refuses a patch of a field-scoped Schema's scope column with `INPUT_VALIDATION_FAILED` (400), as the Store
    does, instead of `AUTH_DENIED` (403).

**Changes:**

- For SDK-only changes, the [performance guide](../guides/performance.md#when-to-run) covers growing tables and
  competing writers after functional tests (#2335).
- [Global singleton](../reference/schema.md#global-singleton) Schemas allow at most one row across callers
  (#2299, #2322). Reconcile existing rows before adding the unique index. Use `get()` to read, `lock: null`
  for the first save and the observed version for edits. Use a composite unique index for scoped uniqueness.
- The smoke kit signs in with the method the app serves (`GET /api/auth/methods`): email and password, or email code.
- `near()` generates and runs on every native target; before, a View using it failed to generate (#2317). A circle that reaches a pole or crosses the antimeridian reads every longitude in its band.

### Upgrading to 0.2.3-alpha.13

Pin the Mantle packages you use to `0.2.3-alpha.13` together and regenerate.

**Breaking:**

- Account erasure covers references (#2313, issue #2312,
  [ADR-0051](https://github.com/aotter/mantle/blob/v0.2.3-alpha.13/docs/adr/0051-account-erasure.md)). An app whose Schemas all
  declare `erasure` but that has an `x-mantle-ref` from a `delete` or `detach` Schema into a `delete` Schema loses
  erasure after regenerating (no `erasure` in describe, no `eraseSubject`; generate warns per reference). Before →
  after: an uncovered reference → list it in that Schema's `erasure.follow` (rows pointing at a deleted row get the
  Schema's action) or `erasure.ignore: { field: "reason" }`. An unchanged plan keeps its `planHash`; adding `follow`
  or `ignore` changes it, so a host re-reads describe and re-pins.
- Generate compares a `follow` or `ignore` join by stored type: an owner column is text whatever its declared `format`,
  so a `format: date` reference into one is refused (#2315).
- A `format: geo` field in `indexes`, `uniqueIndexes` or `scope` is refused: it is two
  columns, and such an index covered nothing (#2315).

### Upgrading to 0.2.3-alpha.12

Pin the Mantle packages you use to `0.2.3-alpha.12` together and regenerate.

**Breaking:**

- Three refusal messages now name what to use instead (#2131); their diagnostic codes are unchanged. Update tests that
  assert on the text:
  - `requires.guard` now points to the application's `authorize(target, caller)` instead of a custom handler.
  - A Trigger `lifecycle` source now points to database-event Triggers or a ref handler.
  - `SQL_RELATION` for an undeclared `user`, `member`, `invitation` or `organization` now says to declare the Schema,
    or, for the auth plugin's table, to carry memberships as user fields. Other names keep the old text.

Generate:

- Generate now always writes `generated/erasure.ts` (#2307). Until every Schema declares `erasure`, it holds only an
  `erasure` route that answers nothing, so an entry can mount the route before the plan is complete. The file's
  presence no longer means the app can erase: read `erasure` in describe. `ErasureReceipt` is exported from
  `@aotter/mantle/contracts`.
- New warning (#2171): a `sql` handler whose first statement is `INSERT … SELECT` over a declared Schema or View writes
  nothing when the SELECT finds no row, and the call still succeeds. If that means the request failed, write the handler
  as `steps` with `onNoRows: conflict`; a `steps` handler does not get the warning. Rewriting a handler moves its
  `targetHash`. The shipped examples now do this: purchasing answers an unknown department with 409 (`step: "budget"`)
  instead of 200 with no row, club-events refuses a closed or missing event, and the revisions guide answers an unknown
  post with 409. Applications that copied them keep the old behaviour until they make the same change.
- New warning (#2172): a `sql` or `steps` Procedure returns `{ results }`, so an authored `output` that names other
  fields (or a root `$ref` / `oneOf`) is not applied. Declare `output: { type: object }`.

Media (#2309):

- A commit checks each variant on the GET it copies (no HEAD first) and copies up to 4 variants totalling up to 24 MiB
  in parallel; larger groups are checked, then copied one at a time against the same R2 object version.
- When the request is wrapped in `withAuthTasks(ctx.waitUntil.bind(ctx), …)`, the staged uploads are removed after the
  response instead of before it; otherwise the commit waits for the removal as before. A custom `MediaStorage`'s
  `deleteObject` must therefore not rely on request-scoped resources. A failed removal is now logged.
- Error codes: an oversized stored variant reports `MEDIA_VARIANT_SIZE_EXCEEDED`; an object stored without a content type
  never matches (`MEDIA_MIME_REJECTED`); a concurrent losing commit whose own cleanup fails may report `OUTCOME_UNKNOWN`
  instead of `PARTIAL_FAILURE`.
- `@aotter/mantle/site` media code now imports `node:async_hooks`; `nodejs_compat` was already required.

Admin:

- `x-mcp-hint: quantity` groups a whole number's digits in the viewer's language (#2173); the input keeps plain digits.

### Upgrading to 0.2.3-alpha.11

Pin the Mantle packages you use to `0.2.3-alpha.11` together, and upgrade every Better Auth package you use to
`1.7.29` with them (#2304). Keep `@better-auth/utils` at `0.5.1`.

**Breaking:**

- `SiteConfig` (`@aotter/mantle/site`) gains `theme`, `logo` and `shareImage` (#2288,
  [ADR-0050](https://github.com/aotter/mantle/blob/v0.2.3-alpha.11/docs/adr/0050-site-theme-settings.md)). A
  `SiteConfig` built by hand adds `theme` (`{}` for none), `logo` and `shareImage` (`null` for none), as
  `site(db, caller).read()` returns them.
- The Better Auth family moves from `1.7.28` to `1.7.29` (#2304). Mixing versions leaves two `@better-auth/core`
  copies, and the build rejects their `BetterAuthOptions` types.

Site settings now store a theme, a logo and a share image, and Admin serves them publicly before sign-in
([Site configuration](../reference/site-config.md)). The site name and logo become public: `GET /admin/api/site-brand`
returns them before sign-in, and an application `Brand` slot now receives that name and icon. A site with no brand name
is named `AotterMantle` there. Applications may use the share image as their Open Graph fallback; Mantle writes no
Open Graph tags. Light-mode borders, rings and tints now derive from `--primary`, so an application that overrides only
`--primary` sees them follow it in browsers with relative colour syntax (the fixed blues otherwise; dark-mode borders
stay fixed). Rebuild Admin to pick these up. No migration is required.

Account erasure (#2301, #2305,
[ADR-0051](https://github.com/aotter/mantle/blob/v0.2.3-alpha.11/docs/adr/0051-account-erasure.md)) is opt-in. To use
it, declare `erasure` on every Schema, add the `_mantle_erasure` table from the regenerated `schema.sql` with your own
migration, then follow [Account erasure](../guides/account-erasure.md). Until then, `generate` warns once and
names each Schema without `erasure`. MCP host fallback and OAuth discovery guidance is new (#2303).

### Upgrading to 0.2.3-alpha.10

Pin the Mantle packages you use to `0.2.3-alpha.10` together. Rebuild Admin and regenerate its descriptors
to see scheduled and database Trigger paths in the developer diagram (#2282). The separate developer operations
panel is removed: schedules appear in the diagram, and retention is marked on the Schema and its expiration field.
Existing databases require no migration. A developer diagram with nothing visible to the signed-in account now
says so instead of showing a blank canvas, and an empty relation list no longer claims that the manifest declares
none (#2284).

Describe v1 adds `manifestCounts` (#2283). Update consumers that compare entire report files byte for byte.
Target hashes and `mantle describe --diff` are unchanged. Acceptance guidance now checks triggered writes, refused
transitions and rollback, and performance guidance covers scheduled load, backlog, and foreground contention
(#2281). Production scheduling and performance still depend on the host.

### Upgrading to 0.2.3-alpha.9

Pin the Mantle packages you use to `0.2.3-alpha.9` together. No migration is required from alpha.8.
If your host handles MCP discovery, set [`resourceMetadata: false`](../reference/authorization.md#gateway-mode)
in `mcp` (#2278). Defaults and authorization checks are unchanged. Verify the client-facing challenge on your host.
The [scheduled Trigger example](../reference/trigger.md#run-the-schedule) now includes a local D1 test (#2279).

### Upgrading to 0.2.3-alpha.8

Pin the three Mantle packages to `0.2.3-alpha.8`, upgrade Better Auth with them, and regenerate. PostgreSQL applications
using media must regenerate (or forward `options` in a hand-wired `MediaDatabase`) to pick up the upload serialization
fix. Applications without `transitionChecks`, database-event Triggers or scheduled Triggers keep identical generated
schemas and `access-targets.ts`.

- **Breaking: Better Auth peers (#2275).** `better-auth`, `@better-auth/core` and `@better-auth/oauth-provider`
  `1.7.27` → exact `1.7.28`. Upgrade installed `@better-auth/mcp`, `@better-auth/cimd` and `@better-auth/test-utils`
  together; keep `@better-auth/utils` at `0.5.1`. The auth schema is unchanged.
- **New: `Schema.spec.transitionChecks` and database-event Triggers (#2260, #2261, #2262; ADR-0048).** Enforce
  `OLD` → `NEW` update invariants in database triggers ([Transition checks](../reference/schema.md#transition-checks))
  and atomically append audit, ledger or outbox rows on `insert`, `update` or `delete` across D1, SQLite and PostgreSQL
  ([Database-event Triggers](../reference/trigger.md#database-event-triggers)).
- **New: scheduled Triggers and host-agnostic schedule contract (#2273; ADR-0049).** Declare
  `Trigger.spec.source.kind: schedule` with 5-field POSIX cron targeting a Procedure (`target.procedure`) or Schema TTL
  sweep (`target.ttl`), inspect schedules via `mantle describe` / `diffApp` (with `inputHash`) and Developer Console,
  and dispatch them sequentially from any host via generated `schedules.ts` and `@aotter/mantle/cron`
  ([Scheduled Triggers](../reference/trigger.md#scheduled-triggers)).
- **Fix: concurrent media uploads on PostgreSQL (#2251).** Media bookkeeping writes now run at `read committed` instead
  of `serializable`, stopping serialization `CONFLICT` failures under concurrency. Regenerate PostgreSQL applications so
  generated site wiring forwards `options`; a hand-wired `MediaDatabase` must forward the second `write(steps, options)`
  argument to `procedure(db, steps, path, options)`, otherwise it remains serializable without warning.
- **Docs: self-host quickstart and write-rule guidance (#2253, #2274).** Updated the README quickstart so a fresh
  `mantle init` project reaches a running app, and led every-write-path rules in the handbook to Schema constraints and
  database-event Triggers.

The release checks cover local PostgreSQL and D1, including packaged Worker consumers. Production upgrades,
Hyperdrive pooling and a production soak remain unverified.

### Upgrading to 0.2.3-alpha.7

Pin the three Mantle packages to `0.2.3-alpha.7` and regenerate. Nothing else changes for an existing application.

- **Fix: `onGrantEnded` is no longer called for a refused email or phone OTP reset (#2257).** Before, a single wrong
  reset code was enough to call it. An OTP reset now calls it once the code is checked; a reset link still calls it
  before its first write. If it throws during an OTP reset, nothing ends, but the code may be spent
  ([OAuth guide](../guides/oauth.md)).

The release checks cover local PostgreSQL and D1, including packaged Worker consumers. Production upgrades,
Hyperdrive pooling and a production soak remain unverified.

### Upgrading to 0.2.3-alpha.6

Pin the three Mantle packages to `0.2.3-alpha.6` and regenerate. Nothing else changes for an existing application.

- **New: `oauthGrantRevocation({ onGrantEnded })` (#2255).** Calls `onGrantEnded(userId, clientId?)` before a
  password reset, admin action, `oauthConsents` disconnect or unverified-address proof ends a user's OAuth grants;
  a throw fails the request and ends nothing. It is optional. Better Auth's own consent-deletion and token-revocation
  routes do not call it: a host relying on it handles or disables those separately. Use it as a reason to stop
  answering from a host's own record of live grants, never as proof that a grant ended
  ([OAuth guide](../guides/oauth.md)).

The release checks cover local PostgreSQL and D1, including packaged Worker consumers. Production upgrades,
Hyperdrive pooling and a production soak remain unverified.

### Upgrading to 0.2.3-alpha.5

Pin the three Mantle packages to `0.2.3-alpha.5`, upgrade Better Auth with them, and regenerate. Review the generated
MCP caller wiring if your host forwards user fields. Re-run the application's Admin authorization and sign-in checks.

- **Breaking: Admin site authorization (#2240, #2245, #2246).** Admin settings, media and identity routes previously
  bypassed app-level `authorize` → they now send `kind: "site"` targets. Handle `site` in exhaustive switches and
  grant each intended `read`, `create`, `update` or `delete` action
  ([Admin site targets](../reference/authorization.md#caller-conditions)).
  A settings update with write-only permission returns `{ "ok": true }` in place of the settings DTO; treat it as
  an acknowledgement. Media update and upload commit return `{ id }` for write-only callers.
- **Breaking: unknown schema keywords (#2241).** Unknown keywords in property schemas, View and Procedure inputs,
  and Procedure outputs were silently accepted → generation now rejects them at their manifest path. Correct typos
  to supported keywords and remove unsupported custom keywords.
- **Breaking: Better Auth peers (#2245).** `better-auth`, `@better-auth/core` and `@better-auth/oauth-provider`
  `1.7.20` → exact `1.7.27`. Upgrade installed `@better-auth/mcp`, `@better-auth/cimd` and `@better-auth/test-utils`
  together; keep `@better-auth/utils` at `0.5.1`. The auth schema is unchanged.

The release checks cover local PostgreSQL and D1, including packaged Worker consumers. Production upgrades,
Hyperdrive pooling and a production soak remain unverified.

### Upgrading to 0.2.3-alpha.4

Pin the three Mantle packages to `0.2.3-alpha.4` and regenerate. Without the new manifests and options below, generated
output, describe and every `targetHash` equal alpha.3's.

- **Declared user fields (#2203; ADR-0046, amended 2026-12-01).** A `kind: UserField` manifest declares a user field
  that no `scope` or `restrict` names, so a value used only in `authorize(target, caller)` reaches `caller.fields`,
  validated by type, `multiple` and `enum`, and `mantle describe` lists it
  ([declared user fields](../reference/authorization.md#declared-user-fields)). A declaration must agree with the field a
  scope or restrict infers (`USER_FIELD_CONFLICT`); a matching one changes no `targetHash`. Row isolation stays in
  `scope`/`restrict`.
- **A boolean user field refuses `{ all: true }` when the caller is built.** Before, alpha.3 accepted it there and
  refused it only when a bare restrict term bound the field (`AUTH_DENIED`); now an application caller gets 400
  `USER_FIELD_INVALID` and a host caller 412 `HOST_CONTRACT`. A boolean field holds `true` or `false`.
- **`mantle generate --migrations <dir>` (#2199; ADR-lite #2108, amended 2026-12-01).** Opt-in: `--check` fails, and
  writing warns, until the newest migration in `<dir>` records the generated `schema.sql`'s sha256 in its leading
  comment (`-- schema.sql sha256: <hex>`). It catches a forgotten migration, not a wrong one
  ([fail CI on a forgotten migration](../guides/migrations.md#fail-ci-on-a-forgotten-migration)).
- **Revoking an OAuth consent works for long client and user ids.** A URL-style client id, or a long custom user id,
  made revoking a consent fail with "Search text is too long".

### Upgrading to 0.2.3-alpha.3

Pin the three Mantle packages to `0.2.3-alpha.3` and regenerate. Nothing changes for an existing manifest: generated
output, describe and every `targetHash` equal alpha.2's.

- **A boolean user-field term in `restrict` (#2188; ADR-0046, amended 2026-11-30).** A `restrict` OR-clause may hold a
  bare `auth.user('<field>')`, true only when the caller's value is boolean `true`, so a caller allowed every row can be
  written in the manifest: `restrict: { quotations: "store IN auth.user('stores') OR auth.user('allStores')" }`
  ([View restrict](../reference/view.md#restrict), [every store](../reference/authorization.md#every-store)). The field
  is typed `boolean`; each clause holding it also needs a column term. An application caller's missing or `false` value
  makes it false; a gateway must forward the field (`false` for callers without it), or the request is 412
  `HOST_CONTRACT`. `{ all: true }` still never lifts a restrict term. Adding the term to a target is `widened` in
  `diffApp`.

### Upgrading to 0.2.3-alpha.2

Pin the three Mantle packages to `0.2.3-alpha.2`, move Better Auth with them, and regenerate with your application's
command: every generated `access-targets.ts` value recorded on alpha.1 changes again.

- **Breaking: Better Auth peers (#2179, #2182).** `better-auth`, `@better-auth/core` and `@better-auth/oauth-provider`
  `1.7.16` → `1.7.20`; move every Better Auth package you install (`@better-auth/mcp`, `@better-auth/cimd`,
  `@better-auth/test-utils` included) to exact `1.7.20` together, `@better-auth/utils` stays `0.5.1`; no replacement
  for `1.7.16`. The auth schema is unchanged, so no migration. An OAuth issuer configured with `http` on a non-loopback
  host is no longer advertised as `https`: configure its public HTTPS address.
- **Generated output no longer depends on source order.** `mantle generate` reads manifests in the order of their
  paths, whatever order the command line or a shell glob lists them in. An application that passed its manifests in
  another order regenerates once: declarations move inside the generated files, and `access-targets.ts` is unchanged.
- **Breaking: `targetHash` is back to the 0.2.2 formula (#2185; ADR-0047, amended 2026-11-30).** Formula 2 of alpha.1 → the
  0.2.2 formula, one hash over the target's whole definition; no replacement for formula 2. Every pin recorded on
  alpha.1, and every value in alpha.1's `access-targets.ts`, changes again: a host re-reads describe after upgrading,
  and one still holding an alpha.1 pin gets 412 `TARGET_HASH_MISMATCH` before any data. For an application without a
  GET View Trigger, describe output and `access-targets.ts` equal 0.2.2's, so pins recorded on 0.2.2 are valid again.
  Adding, removing or moving a GET View Trigger changes the pin of every target that lists it in `triggers`:
  `view:<name>`, the built-in `rest:GET /api/views/<name>`, Admin's `admin:GET /developer/views/:name` and its own `rest:GET` target, as an http Trigger's change moves its Procedure's pins.
- **Breaking: describe fingerprints are removed (#2185).** `_meta.behaviorHash`, `_meta.exposureHash`, `_meta.exposure`,
  `_meta.targetHashV1` and the report's `targetHashVersion` → absent; no replacement. Compare `targetHash` to see
  whether a target changed.
- **Breaking: `diffApp` reports as in 0.2.2 (#2185).** An http Trigger whose path alone changed, `triggers` `changed` →
  `triggers` `widened`; a `rest:` target that only moved, one `exposure` `changed` record → one removed (`narrowed`)
  and one added (`widened`) target; the `*` `targetHashVersion` line, `exposure` records and `unverified` → none; no
  replacement. `behavior` `changed` is reported when `targetHash` differs and nothing else was recorded for the
  target, so a diff against a report saved on alpha.1 reads `behavior` `changed` on every such target.

New in alpha.2, picked up by upgrading with no manifest change:

- **`matchVariant` (#2187).** `@aotter/mantle/describe` exports `matchVariant(describe, request)` beside `matchTarget`.
  It returns `{ target, variant }`:
  - `target` is the same object `matchTarget` returns.
  - `variant.id` is the canonical `view:<name>` or `procedure:<name>` that the Admin router dispatches on
    `/views/:name`, `/views/:name/export`, `/operations/:name` and `/webmcp/:tool`.
  - Other routes give `variant: null`, and a gateway then decides on `target`
    ([the named variant of an Admin route](../reference/describe.md#the-named-variant-of-an-admin-route)).
  - `matchTarget` is unchanged.
- **MCP `server` hook (#2189, ADR-lite #2189).** `mcp(tools, { server(server, { request, env, caller, surface }) })`
  hands the application each request's SDK `McpServer` after Core registers its tools, on both protocol eras, for
  example to register prompts.
  - Core keeps `tools/list` and `tools/call`, and every capability stays `listChanged: false`.
  - Without the hook, nothing changes
    ([prompts and other SDK features](../guides/mcp-apps.md#prompts-and-other-sdk-features-the-server-hook)).
- **`mantle generate` names a migration when `schema.sql` changes (#2181).** Rewriting an existing `generated/schema.sql`
  prints one warning that points to `mantle help migrations`.
- **Migration order around a deploy (#2184, #2186).**
  - [Schema migrations](../guides/migrations.md#order-with-a-deploy) splits a migration's changes: additive ones
    go before the deploy, and tightening ones (`NOT NULL`, a new check or unique index on a table running code writes)
    go after the new code is live.
  - [Acceptance](../guides/agent-workflow-acceptance.md#check-data-rules-where-they-hold) tests data rules where
    request validation is skipped, on a migrated database.
- **Developer UI shows where each data rule holds (#2190).** A field's required rule reads NOT NULL, to publish or
  input only; `enum`, `pattern` and bounds are marked input only; Schema `checks` are listed.

Not verified: production upgrade and soak. A gateway that authorizes per variant with `matchVariant` has been checked
only against the repository's conformance apps.

### Upgrading to 0.2.3-alpha.1

These notes describe alpha.1; alpha.2 withdraws its fingerprints, `targetHash` formula 2 and `diffApp` changes (above).

Pin the three Mantle packages to `0.2.3-alpha.1`, upgrade `@aotter/mantle/describe` wherever a gateway uses it at the
same time as Core, and regenerate with your application's command: every generated `access-targets.ts` value changes.

New: a Trigger can target a public View, `source: { kind: http, method: GET, path: /api/orders/{id} }` with
`target: { view: order-detail }`, giving it a second, resource-shaped route beside `GET /api/views/<name>` (#2176,
ADR-0047; [GET Triggers for a View](../reference/trigger.md#get-triggers-for-a-view)). The route reuses the View's
input reader, `requires`, scope and `restrict`, refuses ambiguous or unknown query keys with 400 before any data read,
and answers GET only. Every describe target also carries `behaviorHash` and `exposureHash`.

- **Breaking: `targetHash` formula 2 (#2176).** Every `_meta.targetHash` value, and so every value in the generated
  `access-targets.ts`, formula 1 → formula 2 (`hash(behaviorHash, exposureHash)`); regenerate, and a host re-reads
  describe after upgrading. A host still holding a formula-1 pin gets 412 `TARGET_HASH_MISMATCH` before any data. The
  formula-1 value stays readable as `_meta.targetHashV1`, and `targetHashVersion` is `2`.
- **Breaking: describe diff results (#2176).** An http Trigger whose path alone changed, `triggers` `widened` →
  `triggers` `changed`; a `rest:` target that only moved, one removed and one added target → one `exposure` `changed`
  record with the old and new ids; no replacement. A diff across the formula change compares formula 1 on every
  target ([describe](../reference/describe.md)).
- **Breaking: an older `matchTarget` and GET View Triggers (#2176).** An older matcher over a report declaring GET View
  Triggers matches `HEAD` on those paths, while Core answers 405 with `Allow: GET` → upgrade `matchTarget` from
  `@aotter/mantle/describe` together with Core before declaring one. The mismatch fails closed: no data is served.
- **Breaking: the removed-subpath stubs are deleted.** They shipped through 0.2.2 and now fail to resolve:
  `@aotter/mantle/json-body` → `body` from `@aotter/mantle/rest`; `@aotter/mantle/driver/postgres` → your own SQL in
  `store(db, caller).transaction((tx, db) => …)`; `@aotter/mantle/surface` → `convertInput`, `Conversions` and
  `ContractError` from `@aotter/mantle/contracts` (`decode`: no replacement).

An application without a GET View Trigger regenerates byte-identical modules except `access-targets.ts`. Not verified:
production upgrade and soak, and a host pinning targets across the formula change outside the repository's tests.

## 0.2.2 (2026-11-23)

Mantle 0.2.2 supports both the 2025 and 2026-07-28 MCP protocols, optional scoped application credentials and
managed OAuth grants, and private or downloadable media. Admin and its MCP App use the same operation forms:
an untouched required checkbox in an unbound operation submits its displayed value; an operation bound to an existing
row asks for a choice. Optional checkboxes can be cleared without turning an omitted value into false.

An existing application upgrades its own code and data. A local D1 rehearsal from 0.2.1 retained rows and sessions
and restored its pre-upgrade snapshot. It covered one application. The four native targets passed conformance,
including Workers with a local PostgreSQL connection. The OSS release gate does not include hosted platform
deployments or a production soak. Hyperdrive pooling and external MCP hosts need their own acceptance.

[GitHub Release](https://github.com/aotter/mantle/releases/tag/v0.2.2) lists the full change history since v0.2.1.

### Upgrading from 0.2.1

Pin each of the Mantle packages you use to exactly `0.2.2` and refresh the lockfile. Use the application's own
`mantle generate` command. Check the generated SQL, types and access targets. Rehearse any application-owned migration
on a copy and keep existing users, sessions and data; the generated `schema.sql` initializes an empty database.
See [migrations](../guides/migrations.md) and [Upgrade an application](#upgrade-an-application).

#### Breaking changes

- **Peers (#2071, #2114).** Move all selected Better Auth peers from `1.7.7` to `1.7.16` together, with
  `@better-auth/utils` at `0.5.1` when installed. If you serve MCP, move `@modelcontextprotocol/server` from
  `2.3.1` to exact `2.4.0`. Both protocol eras remain served.
- **Imports and generated options (#1967, #2024).** Use `body` from `@aotter/mantle/rest` for
  `@aotter/mantle/json-body`; use the native handle in `store(db, caller).transaction((tx, db) => …)` for
  `@aotter/mantle/driver/postgres`; use `convertInput`, `Conversions` and `ContractError` from
  `@aotter/mantle/contracts` for `@aotter/mantle/surface`. Those three old subpaths ship throwing migration stubs
  through this release. `surface.decode` has no replacement. Use types from `@aotter/mantle/mcp` in place of
  `@aotter/mantle/mcp-apps`, and `userOf` for `sessionUserOf`. Generated-code plumbing moves under
  `@aotter/mantle/internal/`; use documented public entries in application code. Drop the `fields` option from
  generated `rest`, `mcp` and `web`; the manifest supplies those fields. Replace MCP `onRefusal` with
  `onObservation` for `kind: "request-refused"` and its `reason`. Unused diagnostic codes have no replacement.
- **Grammar and validation (#1967, #1964, #2118, #2123).** `schedule` and lifecycle Triggers and `requires.guard`
  now fail at parsing, including in `mantle describe`. Wire the application's `scheduled()` or check authorization
  in its handler. NUL and unpaired surrogates now fail input validation; `maxLength` counts code points and
  `x-mantle-maxBytes` limits bytes. Escaped LIKE patterns over the D1 limit now fail on every target; use a shorter
  pattern. A Store write and a flat `restrict` cannot name one column in two spellings. Use the declared
  spelling once; complex row policy can use `OR` and parentheses.
- **Transactions and ref handlers (#2017, #2070).** Catching a failed statement no longer lets the outer Store
  transaction commit earlier steps or report success. Handle the rollback; use a separate transaction for an
  independent write. Declare `spec.db: native` on a ref Procedure that reads `ctx.db` or needs the native handle
  in its transaction callback. Prefer the caller-bound Store when direct SQL is unnecessary.
- **Application credentials (#1979).** A Caller with `credential: "api-key"` or `"personal-token"` can reach
  generated REST, MCP and web targets only when the target explicitly requires a scope it holds. Add
  `ctx.auth.scope` in the target's `requires`, or `scopes` on a hand-written MCP tool. They cannot use the
  built-in Admin endpoints. The `resolveCredential` hook no longer accepts `credential: "oauth"`; use the
  verified OAuth flow for that identity.
- **HTTP routing and authorizer errors (#1967, #2132, #2103).** Admin's unknown paths, methods and malformed paths
  return 404, 405 with `Allow`, and 400 before checking authentication, with REST diagnostic paths. MCP checks
  authorization before input validation; `nativeRest` runs a route's check and its declared target authorization.
  An `authorize` rejection with status 429 now keeps its code, message and `retryAfter`. Gateway observation
  records an error and Admin View batch reports `error: true`; other non-authorization errors still refuse with 403.
  Admin entry read/write uses one Schema read authorization check where it previously used two. Treat a
  `describe` diff for a removed user-field restriction as `changed`, and review whether it widens access.
  Auth and MCP responses previously missing a cache policy now carry `private, no-store`. Older app shells
  should adopt [the shell's response default](../guides/caching.md#the-shells-default) for their own routes.
- **Host access contract (#2133).** Remove `dryRun` from forwarded host props; any value now fails
  `HOST_CONTRACT` (412). `HostProps`, `Caller`, `AccessEvent` and the REST/web/MCP result no longer carry
  `dryRun`. Preview policy with `mantle describe` or `describeApp`. Regenerate `access-targets.ts`;
  `AccessTarget.opaque` and `variants` are gone, leaving `targetHash`. Remove the dry-run argument before
  `call` in `callToolLazy`, and remove references to route `variant`/`prepare` and pipeline
  `dryRun`/`dryRunResult`/`dryRunResponse`. There is no replacement for those hooks. An unknown identifier
  key on host props may now be named in the 412 diagnostic.
- **MCP results and observation (#2098, #2104, #2114).** Use `withResult(data, { content, _meta })` or
  `withResultMeta` in place of an object literal typed as `ResultWith` or `ResultWithMeta`. REST, Admin
  operations and Admin WebMCP answer the data itself rather than `{ data, _meta }`; WebMCP may also forward
  `content`. The 2026 MCP wire supports a non-object `structuredContent` where the declared root schema
  allows it; use object output for tools called by ext-apps 2.0.4. Invalid result shapes now fail before being
  recorded. App-only calls still require the tool's own authorization and are no longer refused only because a
  client lacks Apps capability; keep authorization independent of discovery. Cancellation records
  `REQUEST_CANCELLED` (499); a pre-aborted call runs no step. Extend exhaustive `McpObservation` handling for
  `request-refused` status 400 / `protocol-version`, and optional invocation `client` / `protocolVersion`.
  A legacy batch larger than 100 messages is refused before authorization.
- **Admin host customizations (#2004, #2005, #2117).** `useHost().sendMessage` returns a
  `HostRequestOutcome`: handle `"accepted"`, `"refused"` and `"unknown"`. Avoid treating a timeout as a
  refusal or repeating an uncertain write. An `AdminHost` implementation or mock now provides
  `registerTools` and `downloadFile`; rename custom app tools with the reserved `view_` prefix. Hosts may
  observe the `tools.listChanged` capability. `Brand` now renders on sign-in, consent, connected apps,
  access-denied, error and loading pages as well as the sidebar. Pass through `BrandProps.placement` when
  composing `renderDefault`, or return null on placements that should stay unbranded.
- **Media configuration (#2035, #2051).** Replace invalid purpose MIME tokens with a supported shorthand or a
  lowercase MIME type without parameters; e.g. `heic` becomes `image/heic` in both `required` and
  `maxBytes`. A custom `S3Signer` must sign the requested headers including `Content-Type`, and custom
  storage must respect `contentDisposition`. Review the
  [safe delivery rules](../cloudflare/media-r2.md#safe-delivery) when adding non-image or wildcard types.
  The default `mediaUploadCard()` tool is now `open_media_upload`. Use that name for the card, or explicitly
  pass `{ tool: "upload_media" }` to retain the combined behavior. Direct `upload_media` remains available.
- **Copied sample applications (#2149, #2150).** When adopting the new Purchasing example, supply `reason`
  to `reject_request` and first apply the example's nullable text `rejectionreason` migration. When adopting
  the new Recipes example, the default locale is `en` instead of `zh-TW`, and the translation locale is
  `fr` instead of `en`. Plan any necessary content migration and redirects to preserve existing URLs.

#### New options and regeneration

- Regeneration updates access targets, MCP bindings and input validators. Bare Procedures can use the
  generated `input(raw)` validator and converter. Application credentials and opt-in managed OAuth grants are
  covered by the [OAuth guide](../guides/oauth.md); enabling managed grants on existing data requires adding
  the generated `oauthManagedGrant` table with an application migration.
- Review [PostgreSQL through Hyperdrive](../cloudflare/postgres-hyperdrive.md) if applicable. Keep the Better
  Auth instance per isolate with a request-local database client, and confirm Hyperdrive query caching is
  disabled. postgres.js sends named statements unless its client has `prepare: false`. A column-changing
  migration can invalidate prepared statements; plan the application upgrade accordingly.
- Media tools are `upload_media`, `find_media`, `update_media` and `delete_media`, with an optional upload
  card. The seven deprecated names remain through 0.2.2. Private purposes use signed reads. A generated
  Worker serves static assets directly and `mantle bundle` emits content-hashed browser entries. Review
  existing Wrangler routing and replace longer cache rules for Admin and app chunks if appropriate.
- The [agent workflow](../guides/agent-workflow-acceptance.md) calls for independent browser verification of
  Admin writes. The [examples](../examples/hub.md) show native Bun and Workers routes. Run the project's
  generation, type and behavior checks, then verify the affected UI/API, permissions, version conflicts and
  session flows before upgrading.

#### Known limits

The built-in Admin page and its MCP App exceed the
[100 KB first-load JavaScript target](../guides/size-and-startup.md#native-admin-baselines). Admin tables can
require horizontal scrolling on a narrow display. Optional checkbox inputs start unchecked and an untouched
field preserves the stored value; read the reviewed snapshot before selecting a new state. Some 2025-era MCP
clients still list App-only tools without declaring Apps support (#2129). The release uses the documented
authorization boundary for all tool calls.

## 0.2.1 (2026-10-30)

0.2.1 adds **Schema locks**: a manifest rule that refuses a row's update or delete on every caller path (REST, MCP,
Admin and Procedures), and Admin shows the lock before an edit. `spec.publishing.liveEdits` lets an application edit a
published row in place. The [revisions guide](../guides/revisions.md) now freezes the live revision with a lock and
switches it atomically.

Procedures gain `handler.steps`, a program written one statement per step. With `onNoRows: conflict`, a set-op write
that writes nothing becomes a `CONFLICT` and rolls the whole program back ("create only if the parent exists"). Ref
handlers and interactive transactions can use `store.batch` for atomic multi-writes. Hand-built MCP tools can attach
listing and result metadata and page `tools/list`.

For agents and for the people working with them:

- `mantle help` is the single source of guidance, and the `mantle` skill no longer depends on the SDK version.
- An agent building from a brief first replies with one plan, written in business terms, and asks what the brief
  leaves open. After one go-ahead, it builds, shows the Developer UI, runs acceptance and a performance pass, and
  reports what each found and changed.
- The Developer UI draws a real ER diagram, a columned system wiring graph and one Procedure logic graph.

Generated Workers and the Admin start smaller.

[GitHub release](https://github.com/aotter/mantle/releases/tag/v0.2.1) is the complete change history. Known
follow-ups:

- mounting an adopter MCP server behind Mantle's caller gate ([#1843](https://github.com/aotter/mantle/issues/1843));
- tool-catalogue change notifications ([#1810](https://github.com/aotter/mantle/issues/1810));
- the Admin MCP App, which is still above its 480 KB size reference. About 40% of it is the official MCP SDK and zod,
  which ADR-0029 requires.

### Upgrading from 0.2.0

Pin every selected `@aotter/mantle`, `@aotter/mantle-ui` and `@aotter/mantle-admin` dependency to `0.2.1`, refresh the
lockfile, regenerate, and review the owned output. No DDL changes are required.

Breaking changes:

- **`@aotter/mantle/describe`** keeps only `matchTarget` and the `AppDescription`, `DescribeTarget` and
  `TargetRequest` types. `describeApp`, `diffApp` and the `@aotter/mantle/target-hash` subpath are removed.
  - Get a description outside the CLI with `mantle describe <target> manifests/*.yaml > describe.json`, run in Node.js
    or Bun (for example in a deploy step), and give the JSON to `matchTarget`. Do not import compiler files from
    `dist`: a Worker cannot compile manifests that contain SQL ([describe](../reference/describe.md)).
  - Use `mantle describe --diff` instead of `diffApp`, and `_meta.targetHash` instead of `targetHash()`.
- **PostgreSQL `version`:** Store results return `version` as a number, as on SQLite and D1. Procedure results stay
  driver-native.
- **PostgreSQL serialization failures:** SQLSTATE `40001` and `40P01` from a definitive server refusal are now
  `CONFLICT` with `kind: "serialization"` (409), instead of an unclassified driver error. Nothing is retried
  automatically; read again before deciding to retry.
- **Admin record form:** clearing an optional field sends `null`, and generated form types for optional fields are
  `T | null`.
- **REST route precedence** is fixed and most-specific-first. Only overlapping same-method http Triggers with the same
  parameter count can change which one wins. `TRIGGER_PATH_INVALID` and `TRIGGER_PATH_COLLISION` refuse ambiguous
  paths at generation; see [route precedence](../reference/trigger.md#route-precedence).
- **Agent guidance moved into the handbook.** The package no longer ships `docs/skills/`, so the `mantle help
  skills/<name>` topics are gone. Their guidance now lives in these pages, and `mantle help` reaches all of them from
  its entry page:
  - [performance pass](../guides/performance.md);
  - [deploy and operate](../cloudflare/deploy-and-operate.md);
  - [cleaning up stale uploads](../cloudflare/media-r2.md#clean-up-stale-uploads);
  - [upgrading an application](#upgrade-an-application);
  - [adoption in an existing app](../guides/typed-queries.md#adopt-mantle-in-an-existing-application).

  The 0.1 → 0.2 upgrade guide is the topic `mantle help upgrade-0.1-to-0.2`. A `mantle` skill installed from an
  earlier tag still names `docs/skills/` paths; reinstall it with `npx skills add aotter/mantle@mantle`.
- **Revisions recipe:** an application that copied the guide's `switch-revision` handler should adopt the new version.
  It requires `expectedRevisionVersion` from the preview, and seals and switches in one `ctx.store.batch`.
- **Tooling:** the templates move to Wrangler 4.153.0 and `@cloudflare/workers-types` 5.20261027.1.

New, opt-in:

- **Schema locks and live edits:** see [revisions](../guides/revisions.md).
- **`handler.steps` and `onNoRows: conflict`.** Ref handlers and interactive transactions can also use
  `store.batch` for atomic multi-writes.
- **Hand-built MCP tools** ([MCP Apps](../guides/mcp-apps.md), [surface](../reference/surface.md)):
  - `Tool.meta` merges into the tool's listed `_meta`. `ui.visibility: ["app"]` can hide a Procedure from clients
    without MCP Apps; it is a listing hint, and calls are authorized as before.
  - `withResultMeta(data, meta)` returns `meta` only in the result `_meta`, so a value such as a signed upload URL stays
    out of `content`. `callTool` returns `{ data, _meta }`; drop `_meta` before forwarding a result to a model.
  - `toolsPageSize` pages `tools/list` with an opaque `nextCursor`.
- **Admin media picker** for custom inputs and pages: `@aotter/mantle-admin/media`.

Picked up by regenerating, with no manifest or API change:

- **Agent workflow** ([Build from a product brief](../start/agents.md#build-from-a-product-brief)). The agent works
  in four phases:
  1. Before anything else, it replies with one plain-language plan: what each kind of user can do, the rules the app
     enforces, who will try it, how much sample data, and what counts as fast enough. The plan ends with the open
     questions, each with a default answer.
  2. After one go-ahead, it builds and opens the Developer UI (`pnpm accept --open`) in the user's browser.
  3. It runs role-only acceptance and the performance pass without stopping.
  4. It ends with an acceptance summary and a before → after performance summary.
- **Developer UI diagrams:**
  - The data model is an ER diagram with keys, types and crow's-foot cardinality, in three display modes, with a
    minimap.
  - System wiring is laid out in columns, also with a minimap.
  - A Procedure's logic is one graph, the same in the wiring side panel and on the Procedure page: a transaction box,
    CASE as ordered branch rows, and COMMIT and ROLLBACK ends. The SQL syntax trees stay available, folded, on the
    Procedure page.
  - All of their wording is translated in every Admin language that has translations.
- **Smaller startup:**
  - Generated Workers emit a repeated SQL statement once, and REST loads a Procedure on its first request. A generated
    D1 Worker's startup is about 20% smaller.
  - Admin loads sign-in, OAuth consent and the collection list on demand, and the Admin MCP App uses native select and
    popover controls.
- **Fixes:**
  - Admin forms and refresh;
  - `mantle bundle` under `wrangler dev` reports stale generated output in one line, instead of a failed build;
  - generation reports a SQL parser that cannot load in the current runtime as such, instead of `SQL_SYNTAX`;
  - the handbook renders under Vue-based site generators;
  - dependency updates for current advisories.

## 0.2.0 (2026-10-19)

The first stable native 0.2 release compiles closed v2 manifests to SQL and
TypeScript for Bun SQLite/PostgreSQL and Cloudflare D1/PostgreSQL. It ships
three matching packages: Core, the pure UI kit and the optional application-built
Admin. Applications own routing, verified identity, database handles, migrations
and deployment; selected REST, MCP, public pages, publishing, translations and
media compose around the generated operations.

This is a breaking upgrade from 0.1.x: follow the [0.1-to-0.2 migration
guide](upgrade-0.1-to-0.2.md), use a new 0.2 database and explicitly move
data. From alpha.11, pin the three selected packages to 0.2.0, regenerate and
review owned output; the stable version commit changes release metadata and
documentation rather than adding another runtime API.

[GitHub release](https://github.com/aotter/mantle/releases/tag/v0.2.0) is the
complete change history. Known follow-ups remain tracked: [Admin/authoring
refinements](https://github.com/aotter/mantle/issues/1752), [production social
and magic-link recipe verification](https://github.com/aotter/mantle/issues/1273)
and [real Sites guide verification](https://github.com/aotter/mantle/issues/1272).
Those provider-specific paths are not claimed as verified by local OTP or
native-host tests.

### Upgrading to 0.2.0

Pin every selected `@aotter/mantle`, `@aotter/mantle-ui` and
`@aotter/mantle-admin` dependency to `0.2.0`, refresh the lockfile,
then regenerate and check the application's owned artifacts. Keep existing
production migrations application-owned; generated initial DDL is for an empty
database. This release includes breaking Admin authoring and paging changes.

1. **Build output and host configuration.** `mantle bundle` writes server
   modules to `dist/worker` and static files to `dist/client`, including
   `dist/client/admin`. Rerun `mantle generate` with the application's `--entry`
   and check the resulting Wrangler `main`, `base_dir`, asset directory and
   build command. See [CLI and generated ownership](../start/project-and-cli.md).
2. **Application-owned React.** Install React and React DOM in the application
   at the same exact version (the examples use `19.3.0`). Admin takes them as
   peers; a mismatched pair fails its build.
3. **Replace extensions with application composition.** Move to
   `defineAdmin(meta, { nav, pages, home, components, plugins, mcp })` in
   `src/admin.tsx`. Remove `--admin-extensions`, `adminExtensions`,
   `defineAdminExtension`, extension handlers and removed manifest widget,
   `list.cells` and panel references. `navGroups` becomes `nav.groups`.
   Use the [Admin migration table](../guides/native-admin.md#migrating-from-admin-extensions)
   rather than carrying the former registration layer forward.
4. **Build the MCP App with the application.** The prebuilt
   `@aotter/mantle-admin/mcp-app` / `mantleAppHtml` export is gone. Use
   `adminMcpApps({ catalogue: mcpAppCatalogues.admin })` with the generated
   catalogue; it reads the built asset. Declare CSP once in `defineAdmin`.
   The default resource URI hashes the built HTML, catalogue and metadata;
   custom HTML functions need an explicit immutable URI. Load interactive
   host HTML through authenticated `resources/read`, which embeds its
   catalogue. See [MCP Apps](../guides/mcp-apps.md).
5. **Run the generated compatibility check.** Run
   `node --test generated/admin-mcp-app.check.mjs` after building. Install
   the optional `playwright-core` peer and a browser, or set
   `MANTLE_TEST_CHROMIUM`; a missing browser fails rather than skips. This
   checks rendering with a synthetic catalogue, not application authorization
   or completion of a Procedure action.
6. **Keep the host graph safe.** The MCP build rejects `/admin/api` access,
   cookies and undeclared remote loads. Its entry must be readable in Node.
   An optional `src/admin.mcp.tsx` (or `buildAdmin({ mcpEntry })`) isolates
   browser-only integrations; both roots can reuse one host-safe config,
   components and CSS. Without it the whole shared entry graph is checked.
7. **Distinguish total bounds from page sizes.** Authored SQL `LIMIT` now
   bounds the complete ordered result set across cursor pages, including web
   indexes. Use paging `options.limit` for page size; remove an authored limit
   only if it was incorrectly being used as a page-size setting. MCP accepts
   sizes of 1–500, but a response budget can return fewer rows: append pages
   until `nextCursor` is absent, not until a short page. See
   [View paging](../reference/surface.md).
8. **Install build dependencies where the build runs.** Wrangler dev/deploy
   runs its configured build command, so that environment needs
   `node_modules`. The resulting built server/assets do not read
   `node_modules` when served. See the
   [application shell](../../examples/app-shell/README.md).

Record/collection cells, inputs, record actions, asides and `RecordView` are
now truthfully browser-only (`surface: "browser"`); remove unreachable MCP
branches. View cells remain `both`, and pages opt in through `pages[].mcp`.
A Procedure action's input is distinct from a collection record input: use a
Procedure target and MCP Trigger with the View's unchanged `id` and observed
`version` for native row actions. [Shared custom-page headers](../guides/mcp-apps.md#customising-admin-for-mcp-hosts)
can compose localized title, description and actions on both surfaces; omit the
option to keep prior behavior, or use `header: false` for an element-owned heading.

OAuth issuer verification now follows Better Auth's normalized URL while
preserving explicit issuer/JWKS settings. Cloudflare OAuth configurations need
`global_fetch_strictly_public` for public JWKS fetches; generated settings and
the official examples retain it. Native MCP Apps use the official ext-apps
client. Browser Admin now displays a localized explicit reload action when a
lazy page fails, rather than going blank; it does not reload automatically or
replay writes.

### Native SDK migration (alpha.7)

Alpha.7 replaces the previous Core runtime and generated service contract.
Existing alpha.6 applications require a source migration:

- Replace `createMantle`, `Store.select` and the old host presets with
  [native generated queries and Store](../guides/typed-queries.md).
  Generate with an explicit target and output directory, for example
  `mantle generate cloudflare-d1 generated manifests/*.yaml --auth src/auth.ts --admin`.
  See [CLI and generated ownership](../start/project-and-cli.md).
- The application owns routing, native database handles, verified Caller,
  Auth configuration and migrations. Runtime no longer converges storage or
  runs DDL at boot. Apply generated `schema.sql` only to an empty database;
  migrate existing data explicitly. PostgreSQL uses Bun.SQL on Bun and
  postgres.js on Workers. See [native execution](../guides/native-execution.md).
- Install the separate `@aotter/mantle-admin` package when selecting Admin, with `react` and `react-dom` in the application pinned to one identical exact version (Admin no longer installs them).
  Compose its [native bindings](../guides/native-admin.md) in the application.
  Bare queries retain driver-native values; selected REST/MCP/Admin boundaries
  own validation and declared-column wire conversion.
- Move lifecycle/schedule handlers and dynamic authorization guards into
  application code. Review [authorization and Caller wiring](../concepts/runtime-and-adapters.md)
  and regenerate all owned artifacts before running `generate --check`.

The [reference Worker](https://github.com/aotter/mantle/tree/v0.2.0/docs/examples/reference-service) and
[app shell](../../examples/app-shell/) demonstrate the current composition.
The following earlier-alpha notes are historical; the current handbook and
the native migration above supersede their runtime and CLI instructions.

### Earlier alpha design

0.2.0 replaces 0.1.x's grammar and composition; no stable 0.1.5 was released
(`0.1.5-alpha.1` was a prerelease). It breaks every consumer, and
`mantle help upgrade-0.1-to-0.2` is the guide for moving a project
by hand.

- **Manifests are `cms.mantle.aotter.net/v2`.** Views are one SQL `SELECT` and
  Procedures are SQL statements or a `ref`, in PostgreSQL syntax. The builtin
  handlers, the Filter AST, `params`, `$ctx` references and `x-mantle-bind` are
  gone; Schemas gain `checks`, and `searchableFields` becomes full-text search.
- **SQL in the dialect's syntax.** PostgreSQL is the reference dialect
  (`@aotter/mantle/postgres`); D1 and SQLite run a subset
  (`@aotter/mantle/d1`). Each dialect is its own target (ADR-0039), and a
  plan records its dialect.
- **One Store.** Every read and write goes through Store, which adds caller
  scope, TTL and published-only to every statement, and an optimistic lock
  where the caller passes one; a write
  is all or nothing.
- **The service is the application's.** `createMantle(service, …)` replaces
  `createMantleWorker`, and the first `mantle generate` writes the host's
  preset (`src/service.ts`, `src/index.ts`, ...) once. `--host` is
  `cloudflare` (D1, or PostgreSQL through Hyperdrive), `bun` (node-postgres
  or bun:sqlite, `@aotter/mantle/bun`) or `none` (plan and types only), and
  `--dialect` is `sqlite` or `postgres`; both are chosen once.
- **Mantle never owns your users.** A `CallerResolver` turns a request into a
  `Caller`; identity is `mantle` (Better Auth), `custom` or `none`. Core creates
  no auth tables.
- **Storage converges to the plan** at boot: additions are applied, unsafe
  changes are refused with a diagnostic, nothing is dropped, and there are no
  migration files.
- **Schedules are POSIX cron**; `toCloudflareCron` translates them for Wrangler.
- **MCP tools come from Views and Procedures only.** Staff tools are at
  `/mcp/staff` for an OAuth client, with Mantle's MCP App rendering staff
  View rows in the chat; Admin's WebMCP runs the same tools on Admin's own
  routes.
- **The CLI is `mantle generate`** and `mantle generate --check`. `validate`,
  `emit-openapi`, `skills` and `mantle-harness` are removed.
- **The Admin console** moves to `@aotter/mantle-ui/admin`, served at `/admin`
  by the preset through the service's `ASSETS` binding.
- **Not yet in 0.2.0:** Mantle-rendered public pages and the MCP interaction
  App tools.

### Native driver and before-hook cleanup (#1426)

This breaking source migration removes request-scoped PostgreSQL sessions,
custom write pipelining/retries, SQLite lock polling and before-hook runtime
policing. Copy the new native preset wiring; existing generated source is not
overwritten. Authenticated Bun SQLite uses separate Store/Auth handles to the
same WAL file. Operational before hooks no longer add an implicit version
lock; explicit OCC, publishing checks and authorization guards remain.
See [native execution migration](../guides/native-execution.md) and ADR-0041.
The alpha.6 instructions below describe that release; ADR-0041 supersedes its
requestScoped/pipeline/shared-SQLite-handle directions after this cleanup.

### Upgrading an existing PostgreSQL service (0.2.0-alpha.6)

PostgreSQL is native from this alpha (ADR-0039): each dialect is its own target,
PostgreSQL's SQL and ordering are PostgreSQL's, and node-postgres (`pg`) is the
PostgreSQL driver on every host. D1 and SQLite output is unchanged except where
noted. Work through these in order before deploying.

1. **Role settings (from #1383, now also checked on Bun).** Boot refuses with
   `STORAGE_CHANGE_BLOCKED` (path `storage:settings`) unless the role Mantle
   connects as has a statement limit and UTC:
   `ALTER ROLE app SET statement_timeout = '10s'; ALTER ROLE app SET TimeZone = 'UTC';`
   (10s or less). Bun's `Bun.SQL` entry used to pin its own limit and skip this
   check. A Hyperdrive config must keep `--caching-disabled`: reads, role
   re-reads and grant revocations run outside a transaction.
2. **Rewrite SQLite spellings, then run `mantle generate`.** A PostgreSQL
   manifest that uses `json_each`, `-> '$.a'`, `->> '$.a'`, `json_extract`,
   `json_set`, `json_insert`, `json_remove` or `hex` fails validation with its
   position and the PostgreSQL spelling. The
   [dialect contract](../concepts/runtime-and-adapters.md#drivers-and-dialects)
   covers the PostgreSQL target: `json_each(t.col) j` becomes
   `jsonb_array_elements_text(t.col) WITH ORDINALITY AS j(value, n)` (a sorted
   View over a row source needs the alias and `WITH ORDINALITY`, and `j.id`
   becomes `j.n`), `CAST(n AS bool)` of an integer becomes `n <> 0`, and `||`
   needs a text operand. The PostgreSQL dialect version is now 2, so a plan
   compiled earlier fails at boot with `PLAN_FINGERPRINT_MISMATCH`: run
   `mantle generate` and deploy the regenerated plan.
3. **NULL order.** Unstated `NULLS` now follows PostgreSQL: NULL last ascending,
   first descending, for every `ORDER BY` including windows and
   `json_group_array`. Write `NULLS FIRST` or `NULLS LAST` to keep a specific
   order. Rows tied on the last sort key are ordered by `id` in that key's
   direction. A cursor live across the deploy may repeat or skip rows once.
4. **Bun entry.** Install `pg` and `@types/pg`. Replace
   `new SQL(url, { prepare: false, ... })` with
   `new pg.Pool({ connectionString, pipeline: true })`; `Env.SQL` becomes
   `Env.PG`. The simplest path is to delete `src/service.ts` and `src/index.ts`
   and re-run `mantle generate --host bun`, or copy the new preset. Removed from
   `@aotter/mantle/bun`: `bunPostgresStorage`, `bunPgConnect`,
   `bunDatabaseDriver`, `bunAuthDatabase`, `BunSqlPool`, `BunAuthPool`. The role
   no longer needs `TEMPORARY`. Custom transports lose `temporaryResultMetadata`,
   `describeResult` and `readOnly` from `PgClient` / `PgStatement`.
5. **Generated `src/service.ts` changed.** The `database(env).run` wrapper moved
   to the exported `mantle`, and the Bun pooled wrapper ends each client once.
   The preset is never rewritten: re-run `mantle generate` into a scratch
   directory and copy the difference, or delete and regenerate if unedited.
6. **First boot does one-time work.** It runs once under the advisory lock:
   - one `_mantle_ix_<schema>_updated` index on `([scope,] updated_at, id)` per
     Schema, built without `CONCURRENTLY` inside the convergence transaction, so
     writes to a large table block while it builds. Pre-create it before
     deploying, on the schema (`search_path`) Mantle uses, with both names quoted:
     `CREATE INDEX CONCURRENTLY "_mantle_ix_<schema>_updated" ON "<schema>" (["<scope>",] updated_at, id)`.
     A matching index is accepted. If a concurrent build fails, drop the invalid
     index before deploying: boot accepts it by name and columns and never
     rebuilds it. A Schema name longer than about 43 bytes gets a hashed index
     name; read it from a fresh database's `pg_indexes` instead;
   - each `_mantle_chk_*` check is rebuilt once (earlier releases left no
     marker); later boots leave unchanged checks alone;
   - the old `_mantle_jget`, `_mantle_bool` and `_mantle_json_each` functions
     stay in place, unused: a previous release still running during a rolling
     deploy calls them.
7. **Boot under contention.** Concurrent boots converge once. A boot that cannot
   get a lock within about five tries of one second fails with
   `STORAGE_CHANGE_BLOCKED` naming the lock (another boot still converging, or a
   long transaction on a table the plan changes), and is not retried for 10
   seconds. A winner building a very large index can outlast its waiters, which
   then report the blocked boot; boot again when it has finished (#1408).
8. **Auth.** `get-session` no longer carries a `set-auth-jwt` response header
   when the OAuth provider is configured; call the plugin's `/api/auth/token`
   instead. `d1Driver`'s structural `D1PreparedStatement` now requires `first`
   and `all`: a hand-rolled fake must add them.
9. **D1.** A paged View with `json_each` in a `JOIN` arm, or with more than one
   `json_each`, now pages by every element's `id`: its order among ties changes,
   no row is skipped, and a cursor issued before the upgrade may need to restart.

## 0.1.4 — 2026-09-24

0.1.4 repairs the published consumer path without changing the Manifest
grammar. Pin every selected `@aotter/mantle*` package to `0.1.4`, refresh the
lockfile, then rerun `mantle generate` and `mantle skills` with their `--check`
commands. Read the handbook and skills from that installed version.

**ChatGPT Sites reference.** The 0.1.3 reference omitted the
`_mantle_boot_state.store_instance_id` column required by the runtime, which
could make deployed runtime routes return 500. The reference now adds the
append-only `drizzle/0003_store_instance_id.sql` migration. If your project
was copied from that reference, carry the new migration forward and apply
pending D1 migrations **before** deploying updated code; do not edit a
migration already applied. Repeated builds now clear `dist` so removed SQL
files cannot remain in the deployment artifact. The Sites guide also shows
how to mount an HTTP Trigger, identifies the browser and MCP owner workflows,
and names its integration chapter `docs/handbook/chatgpt-sites/`.

**Agent installation.** `npx skills add aotter/mantle` installs the small
`mantle` bootstrap skill; the installed npm package supplies version-matched
instructions and docs. The skill now checks the application's installed
version before reading them. Superseded Starter decisions are marked as
history: no `mantle-starters/v0.1.4` tag or `mantle create` command is needed
to author a new application.

## 0.1.3 — 2026-09-23

0.1.3 tightens the contract between Manifests, generated TypeScript, agent
skills and the optional Admin surface. To upgrade from 0.1.2, pin every
selected `@aotter/mantle*` package to `0.1.3`, refresh the lockfile, then run
`mantle generate`, `mantle skills` and the matching `--check` commands.

**Private and typed reads.** Views may use `surface: internal` to stay out of
REST, MCP, WebMCP, OpenAPI and Admin while remaining callable from host code.
Generated bindings type declarative View params and rows, expose typed indexed
field reads for Schemas, and can be emitted from an already compiled plan. SQL
Views remain SQLite-native and deliberately return an `unknown` row type.

**Safer View storage and validation.** Public declarative Views over publishing
Schemas always enforce published status. Native entry columns (`id`, `status`,
`version`, `createdAt`, `updatedAt`, `authorId`) are reserved consistently and
may be used in the supported View/index positions. SQL validation is confined
to declared Schema tables, and the local index harness now uses production-
shaped planner and fixture state instead of reporting an artificial pass.

**MCP and authorization.** Tool schemas have agent-shaped inputs and standard
read-only, destructive, open-world and idempotency annotations. Calls carry
expected-version data through optimistic concurrency checks, enforce the
caller gate, and can emit audit records keyed by a declared idempotency input.
OAuth provider extensions, account linking and sign-in-link flows are owned by
the extracted optional `@aotter/mantle-auth` package. Session cache keys bind
to the prepared store identity so replacing D1 cannot revive stale sessions.

**Admin and authoring.** Manifest `uiSchema` can select operational collection
columns/tabs, staff report search/filter/CSV fields and collection or row
actions. Native columns render correctly in lists, and operation dialogs reset
their optimistic-concurrency state between actions. The handbook now starts
with a task-oriented overview, a complete Manifest feature table, typed-query
and Admin-rendering guides, and an explicit skill-install → pinned SDK →
project-skill handoff. The CLI points to those installed, version-matched docs.

**Upgrade note.** Regeneration is required because generated bindings and
projected skills gained APIs and instructions. Applications that declared one
of the newly reserved native column names as business data must rename that
field before upgrading. Backend-specific D1/IndexedDB cost inspectors and
server-side soak budgets remain deferred to
[#1040](https://github.com/aotter/mantle/issues/1040); the conservative local
harness is a preflight, not production cost evidence.

## 0.1.2 — 2026-09-21

The first stable release, and Mantle's first public one. Everything before it
was an internal prerelease; there is no earlier stable to upgrade from and no
migration path to follow.

**Requires** Node.js 22 or newer. Cloudflare Workers is the supported host.

**The manifest engine.** Describe data, queries, actions and triggers as four
atoms — [Schema](../reference/schema.md), [View](../reference/view.md),
[Procedure](../reference/procedure.md) and [Trigger](../reference/trigger.md) —
in YAML under `manifests/`. `mantle generate` parses, links and compiles them
into `.mantle/generated/mantle.ts`: a sealed execution plan, TypeScript types
and typed bindings. Fingerprint or version mismatches between a generated plan
and the installed packages fail immediately and ask you to regenerate.

**Storage.** Each Manifest Schema becomes one native SQLite/D1 table. Authored
fields keep their exact names as columns; Mantle's row envelope adds
`_mantle_id`, `_mantle_status`, `_mantle_version`, `_mantle_author_id`,
`_mantle_created_at` and `_mantle_updated_at`. Generated migration artifacts
cover initial and additive changes; renames, type changes, data transforms and
`uniqueIndexes` tuple changes are a manual rebuild.

**Surfaces.** One contract drives all of them: public REST Views and HTTP
Triggers, server-rendered HTML with Markdown, `llms.txt` and sitemap output, the
Admin console and its prebuilt React SPA, and MCP — anonymous read-only Views at
`/api/mcp`, staff tools at `/api/mcp/staff`, and Admin WebMCP in the browser.
See [HTTP, MCP, CLI and packages](../reference/surface.md) for the full list.

**Hosting.** `createMantleWorker` assembles the conventional Cloudflare Worker:
D1 and assets bindings, Better Auth 1.7 (social providers, email OTP, magic
link, and app-enabled plugins such as passkey), Admin, MCP, Web and R2 media uploads. The Bun and Vercel
adapters are experimental, cover public Views and HTTP Triggers only, and leave
authentication and CSRF to the host. ChatGPT Sites is a
first-class integration with a runnable reference.

**Agents.** `mantle skills` projects the installed package's skills into
`.agents/skills/mantle-*` and `.claude/skills/mantle-*`, so an agent working in
your project reads instructions matched to the version you installed. `--check`
detects drift without writing.

**Not yet covered.** Stable does not carry a published latency budget,
production-traffic measurement or a soak window; those acceptance items are
tracked for 0.1.3 in [#962](https://github.com/aotter/mantle/issues/962). The
Bun and Vercel adapters may change in a minor release.

## Source

- [GitHub Releases](https://github.com/aotter/mantle/releases)
- [`CHANGELOG.md`](https://github.com/aotter/mantle/blob/main/CHANGELOG.md)
