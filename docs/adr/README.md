# Architecture Decision Records

Records of *why* mantle ended up shaped this way. The numbering preserves POC ADR numbers where carried over (so cross-references in code comments and external docs stay valid); new ADRs continue from the highest used number.

## ADRs

Rows summarize decisions in their original context. Later amendments take
precedence; start with the native SDK reading order below rather than treating
historical presets, runtime plans or driver choices as current APIs.

| # | Title | Status |
|---|---|---|
| [0001](0001-four-atom-manifest-model.md) | Four-atom manifest model (Schema / View / Procedure / Trigger). Folds POC ADR-0005 (grammar discipline) and POC ADR-0006 (multi-doc YAML). | Accepted; fixed-file contract superseded; Trigger sources narrowed to `http`/`mcp` (amended 2026-11-10); Trigger target may be a View (amended 2026-11-27, #2174); `UserField` declares a caller field beside the atoms (amended 2026-12-01, ADR-0046) |
| [0002](0002-closed-enums-for-bindings.md) | Closed enums for `x-mantle-bind` and `ctx.*` predicates. | Accepted (refreshed); `requires.guard` withdrawn (amended 2026-11-10) |
| [0007](0007-ai-as-primary-author.md) | AI is the primary author of consumer projects; SDK contract is three pre-serve feedback loops, runtime diagnostics, and coder/operator role surfaces. | Accepted + amended |
| [0008](0008-structured-diagnostic-shape.md) | Diagnostic shape for validate/boot/runtime failures, with a reserved consumer-test phase; measured harnesses keep purpose-shaped reports. | Accepted + amended; catalogue narrowed to raised codes, `validate`/`runtime` phases (amended 2026-11-10); four View-Trigger codes added (amended 2026-11-27, #2174) |
| [0009](0009-consumer-supplied-manifests.md) | Historical generated-array workflow; consumer source ownership continues in ADR-0019. | Superseded by 0019 |
| [0010](0010-locale-and-translates.md) | Locale 3-layer (manifest / D1 site_config / data field) + translates pattern. Boot decoupled from `site_config` (issue #60 fix). | Accepted (refreshed) |
| [0011](0011-adapter-port-spec.md) | Adapter port spec. Required runtime ports plus optional feature ports. | Superseded by 0019 (Core storage, Admin composition) and 0024 (SQLite/D1 storage); retained as the alpha.7 Cloudflare adapter record |
| [0012](0012-views-as-public-rest.md) | Views auto-expose matching REST and `query_view_*` MCP reads on their declared `public` or `staff` surface. Schemas never get a public REST endpoint. | Accepted + amended; public Views may gain strict GET Trigger routes (amended 2026-11-27, #2174) |
| [0013](0013-agent-provisioned-consumer-projects.md) | Historical agent-provisioned consumer projects path. | Superseded by 0021 |
| [0014](0014-auth-better-auth-and-multi-tenant-mcp.md) | The Cloudflare adapter owns one Better Auth 1.7 identity/OAuth/MCP authority with native method options and CIMD discovery. Verified callers are normalized into runtime context; mutable staff role and target authorization are re-evaluated per call. | Accepted + amended; auth ownership amended by 0032 |
| [0016](0016-site-semantic-layer.md) | Historical Starter/Landing `AGENTS.md` and launch-state contract. | Superseded by 0021 |
| [0017](0017-media-multi-variant-agent-side-optimization.md) | Multi-variant media assets with agent-side optimization and asset-id entry references. | Accepted |
| [0018](0018-core-starters-repository-boundary.md) | Core produces published SDK artifacts; the separate starters repository validates them as an external consumer. Revisit after release-contract simplification. | Superseded by 0021 |
| [0019](0019-sealed-manifest-runtime-pipeline.md) | One sealed source-to-runtime pipeline, semantic storage seam, and optional Web/Admin/platform dependency direction. | Accepted; optional boundaries become subpaths of two packages per 0032 |
| [0020](0020-builtin-handler-contracts-and-matched-upsert.md) | Static builtin handler contracts and natural-key matched upsert (`handler.match`). | Accepted + amended by 0022 |
| [0021](0021-retire-starter-scaffolding.md) | Direct authoring; retire Starter scaffolding. | Accepted; no-initialization clause superseded by 0026 |
| [0022](0022-caller-observed-version-occ.md) | Caller-observed `expectedVersion` for Admin bind and builtin upsert OCC. | Accepted; Admin binding rules superseded by 0029 |
| [0023](0023-port-failure-contract.md) | Storage and service failure contracts: resource, rate, outcome-unknown, partial-failure and precondition diagnostics with safe `failure` facts. | Accepted for alpha.17 (#857); amends 0008; its codes other than `OUTCOME_UNKNOWN`/`PARTIAL_FAILURE` and the `failure` facts left the compiler catalogue (ADR-0008 amendment, 2026-11-10) |
| [0024](0024-manifest-native-schema-tables.md) | Materialize each Schema as a native storage table and deploy reviewed migration artifacts. | Accepted; authored-native-name clauses superseded by 0025; migration workflow superseded by 0033 |
| [0025](0025-reserved-native-columns-and-published-only-public-views.md) | Reserve the six native column names, let `indexes` reference them, and compile public publishing Views published-only. | Accepted |
| [0026](0026-progressive-generate.md) | Historical progressive generator with a full default, positive features and saved host selection. | Accepted for 0.1.5; source ownership remains, but presets/flags are replaced by native generation (0045 and the current CLI handbook) |
| [0027](0027-scheduled-procedure-triggers.md) | Schedule Triggers in the sealed plan with Cloudflare-hosted invocation and system identity. | Historical for 0.1.5; cron dialect and host requirement amended by 0032; superseded in 0.2.0 by the native Core handbook (#1566): generate rejects schedule and lifecycle sources, and the app owns `scheduled()`, crons and `sweepExpired` calls (amended 2026-10-19); the parser refuses both source kinds (amended 2026-11-10) |
| [0028](0028-schema-ttl-expiry.md) | Logical TTL on Schema reads with preview-first, explicit bounded cleanup. | Accepted for 0.1.5 |
| [0029](0029-mcp-apps-interaction-contracts.md) | Official MCP SDK for all MCP wire handling; transport-neutral capability catalog with validate-once invocation; `@aotter/mantle-mcp` and `@aotter/mantle-ui`; Manifest-declared interaction contracts and MCP Apps (#1110). | Accepted; amends ADR-lite 909; amended by #1376 revision 4; §4 amended 2026-11-20 (#2084, #2096): tool results append native MCP content blocks after Core's; its dry-run result rule removed by #2101 |
| [0030](0030-store.md) | Store: one persistence object (`ctx.store` / `runtime.store`) over one relational JSON query AST compiled by each adapter; first slice `select`, `view`, `id`, then `write`, then manifest grammar (#1151). | Accepted; completed for 0.2.0 by 0032; authoring amended by 0034; amended by 0043 |
| [0031](0031-host-core-pin-contract.md) | The host supplies the Core pin before host artifact hashing; protocol 2 checks the pin through grants/kit; protocol 4 requires a verified source receipt before save. | Accepted |
| [0032](0032-store-centric-core-and-service-contract.md) | 0.2.0: Store is the only entry persistence path; an application-owned service behind one host-neutral `createMantle`; one `Caller` identity and no Core-owned user or auth; `_mantle_` marks system tables only; two npm packages and one plugin. | Accepted for 0.2.0; decisions 1–5, 10 and 13 amended by 0034; decisions 6 and 12 by 0035; amended by 0043 |
| [0033](0033-storage-converges-to-the-plan.md) | Schema storage converges to the plan by introspection: Mantle applies safe additions, blocks the rest, and verifies author-made changes; no Mantle-written migration files. | Accepted for 0.2.0; amended by 0034 and 0035 |
| [0034](0034-store-is-authored-as-sql.md) | Store is authored as SQL in the D1 dialect and compiled to IR by the CLI with `libpg-query`; no Worker parses SQL. The IR is the parser's AST under an exact allowlist, printed by `pgsql-deparser`; a chosen SQL subset with policy wrapped around every Schema reference; FTS5 search and R*Tree places; after hooks take row arrays; one SQLite executor; exact encodings for time and decimals. | Accepted for 0.2.0 (spike #1203); amended by 0035 and 0037; amended by 0043; decision 4 amended 2026-10-19 (#1775) and revised 2026-10-28 (#1874, `handler.steps` with `onNoRows: conflict`) |
| [0035](0035-sql-dialects.md) | Mantle SQL is PostgreSQL syntax and meaning; a dialect module runs it on one engine. D1 and PostgreSQL ship built in, and both pass the compliance suite. | Accepted for 0.2.0; amended by the PostgreSQL dialect (#1293), 0036 and 0037; amended by 0043 |
| [0036](0036-host-and-dialect.md) | A project picks a host (`cloudflare`, `none`) and a dialect (`sqlite`, `postgres`, a package) once; `mantle generate` writes the pair's preset; the host never enters the plan. | Accepted for 0.2.0; reserved Bun host amended by 0038 |
| [0037](0037-postgresql-is-the-reference-dialect.md) | PostgreSQL is the reference dialect: one closed allowlist in Core (base and reference profiles), D1 runs the base subset; a View reads an internal View; `restrict` narrows at runtime; boot-checked PostgreSQL read limits and write SET LOCAL; a hosted multi-tenant platform keeps the PostgreSQL connection. | Accepted for 0.2.0; decision 5 amended by #1379/#1383, corrected in #1391 |
| [0038](0038-bun-native-host.md) | Bun is a native host: `@aotter/mantle/bun` owns the native SQLite and PostgreSQL drivers and Admin files; `host: bun` defaults to `dialect: postgres`; the CLI writes a `Bun.serve` entry once. | Accepted for 0.2.0 |
| [0039](0039-postgresql-is-native.md) | PostgreSQL is native, not a D1 emulation: each dialect is its own target, PostgreSQL ordering and SQL are PostgreSQL's, and node-postgres is the only PostgreSQL driver on every host. | Historical driver choice; native PostgreSQL semantics remain, while the driver selection is superseded by 0045 |
| [0040](0040-thin-native-toolkit.md) | Mantle is a thin config-as-code toolkit: author-owned application decisions, native resource reuse and semantics, a clean Store boundary, and explicit execution costs. | Accepted direction; amends 0007 |
| [0041](0041-native-driver-and-application-hook-ownership.md) | Native driver execution; remove request sessions, write pipelines/retries and before-hook policing; separate native SQLite handles. | Accepted for #1426; breaking cleanup |
| [0042](0042-native-query-work-cleanup.md) | Native product reads, query lowering, owned media ordering, fresh Auth proofs and immutable Admin descriptions. | Accepted for #1428; amended by 0043 |
| [0043](0043-schema-readers.md) | Per-Schema readers (`store.db` / `ctx.db`: `get`, `first`, `find`) replace `Store.select`: one walk per query shape, a bounded per-Store memo of compiled shapes, typed rows, and refused reader-name collisions. | Historical migration; generated generic Store ownership superseded by 0045 |
| [0044](0044-generate-time-lowering.md) | `mantle generate` lowers every View and inline Procedure for the plan's dialect into `plan.lowered`; the runtime seeds its compile cache from it, and the page size is a bind. | Historical plan-lowering cache; generated shared runtime ownership superseded by 0045 |
| [0045](0045-next-runtime-core.md) | Current native runtime ownership: one dialect/driver boundary, generated queries and generic Store with compiler-owned row rules; Bun.SQL and postgres.js handles, application-owned routing/auth/migrations. | Accepted; amends 0043 and 0044; current native SDK contract |
| [0046](0046-roles-and-user-fields.md) | Current enforcement-only amendment: Better Auth classifies admin/member layers; `authorize(target, caller)` owns per-target permissions; user fields drive scope/restrict; branded host forwarding and describe metadata. Role lists and `auth.hasRole()` SQL/role escapes are withdrawn. | Accepted with enforcement-only amendment; the amendment takes precedence over superseded sections; §4 Paging amended by #1644 (an `IN` user-field term never fixes an index prefix); `restrict` accepts OR between its value terms (#2105, 2026-11-21); an `authorize` rejection with status 429 keeps it (#2126, 2026-11-21); `dryRun` leaves host contract v1 without a `v` bump: a host that sends it gets `HOST_CONTRACT` (#2101, 2026-11-21); GET View Triggers get `rest:GET` targets (#2174, 2026-11-27, ADR-0047); the fingerprints and `targetHash` formula v2 added with them were withdrawn before release (2026-11-30, #2185); `restrict` accepts a boolean user-field term inside an OR-clause (#2188, 2026-11-30); a `UserField` manifest declares a field no `scope` or `restrict` names, merged with inferred uses and listed by describe, and a boolean field refuses `{ all: true }` when the identity is built (2026-12-01) |
| [0047](0047-get-view-triggers-and-fingerprints.md) | A Trigger may bind `GET` at an application path to a public View, served strictly through the View's own reader and paging, and listed by describe as a `rest:GET` target. | Accepted (#2174); amends 0001, 0008, 0012 and 0046; its behavior and exposure fingerprints, `targetHash` formula v2 and `diffApp` additions were withdrawn before release (amended 2026-11-30, #2185) |
| [0048](0048-database-triggers-and-transition-checks.md) | Named `BEFORE UPDATE` transition checks on Schema (`Schema.spec.transitionChecks`) and a closed database-event branch on Trigger (`on`/`when`/`insert`, single-hop `AFTER -> INSERT`) for audit ledgers and claim-check outbox. | Accepted (#2259); amends 0001, 0008, 0035, 0037 and 0046 |
| [0049](0049-scheduled-triggers.md) | Scheduled Triggers (`Trigger.spec.source.kind: schedule`, 5-field UTC POSIX cron, static `target.input`, TTL `<schema>.sweepExpired`), isolated `plan.schedules`, Control Plane `describe.schedules` + `diffApp`, standalone `generated/schedules.ts` (`runSchedule` / `runScheduleByName`), and `fromCloudflareCron` for host-agnostic scheduling including WFP (`mantle-home`). | Accepted (#2272); amends ADR-lite #2111, 0027, 0001 and 0008 |
| [0050](0050-site-theme-settings.md) | Site theme, logo and share image: `SiteSettings.theme` stores shadcn token values (light, dark, radius, font) checked on write; Admin serves them as a public stylesheet before sign-in, ranked above application CSS; the default tokens follow `--primary`. `logo` and `shareImage` are media library assets whose public URL is stored when saved; Admin serves the logo as the public site icon (else the deployment's icons) and shows the site's name and icon on its pages before sign-in, and public pages use the share image as their fallback `og:image`. | Proposed; amends ADR-lite 909, ADR-lite 1376 and 0032 |
| [0051](0051-account-erasure.md) | Account erasure: explicit `Schema.spec.erasure` (delete, detach with `anonymize`, retain with a reason), `describe.erasure` plan and `planHash`, `follow`/`ignore` over references (#2312), generated `eraseSubject` with idempotent receipts and `onErase`, the host erasure contract `ctx.props.mantleErasure`, and `accountDeletion` for self-service; every deletion path fences, erases, then removes the identity. | Accepted (#2300), amended (#2312); amends 0001, 0008, 0046 and 0032 |

## Reading order

If you're new to the codebase:

1. **0001, 0002, 0008** — the closed four-atom grammar and diagnostic contract.
2. **0045** — current native SDK ownership: generated queries, dialects/drivers,
   shared Store and application-owned handles. Read it with the current
   [CLI](../handbook/start/project-and-cli.md) and
   [migration contract](../handbook/concepts/runtime-and-adapters.md).
3. **0046**, starting with **Amendment: enforcement only** — current identity,
   user-field scope/restrict, authorization and host-forwarding rules.
4. **0040** — the thin native toolkit direction.
5. Read earlier ADRs for history or the remaining decisions named by these
   amendments. ADR-0026's presets, 0032's `createMantle` service, 0033's boot-time
   convergence and 0039's node-postgres selection are not alpha.7 authoring APIs.

## What's NOT here (and why)

POC had 16 ADRs. The rebuild ports the durable ones, writes fresh ADRs
for new v0.1.0 boundaries, and folds / drops the rest:

- **POC ADR-0003** OpenAPI emission → folded into `mantle-spec` README (the *what* is implementation; the *why* was already captured by ADR-0001's grammar lock).
- **POC ADR-0004** D1 today, Hyperdrive PG tomorrow → folded into `mantle-cloudflare` README (now a v0.2 roadmap item, not an architectural decision).
- **POC ADR-0005** v0.1 minimum grammar → folded into ADR-0001's fail-closed grammar policy.
- **POC ADR-0006** multi-doc YAML → folded into ADR-0001 §"Authoring shape: multi-doc YAML."
- **POC ADR-0011** lifecycle binary opt-in → distilled to a §"Lifecycle" subsection in `docs/design-atoms.md`. v0.1.0 ships `publishing` and `operational`.
- **POC ADR-0012** strategic posture vs adjacent CMS designs → strategic / marketing material, lives in `README.md` if anywhere.
- **POC ADR-0013** role-split surfaces (coder agent vs operator agent) → folded into ADR-0007 (Part B).
- **POC ADR-0014** builtin handlers and lifecycle Triggers → promoted to v0.1.0 and implemented in the rebuild via `LifecycleHookingEntryRepository` and `InvokeBuiltinUseCase`. Full shape spec lives in `docs/design-atoms.md`.
- **POC ADR-0015** cms-astro internal seam discipline → POC-specific to a package that no longer exists; replaced by ADR-0011 (adapter port spec).
- **POC ADR-0029** drop Astro from cms-cloudflare → POC-specific historical record; the rebuild starts post-Astro.

The rebuild's ADR-0011 (new) is the most load-bearing addition — the POC accumulated multiple *aspirational* boundaries (POC ADR-0015 was one; references in CLAUDE.md were another) without a single normative spec. ADR-0011 makes the boundary explicit and reviewable. ADR-0012 and ADR-0013 capture newer v0.1.0 product/runtime seams that were not present in the POC.

## Contributing a new ADR

1. Pick the next unused number after the highest existing ADR.
2. File: `docs/adr/<NNNN>-<kebab-title>.md`.
3. Sections: Status, Date, Context, Decision, Consequences, Alternatives, How to apply, Implementation status.
4. Link from this README's table.
5. Land it in a PR alongside (or before) the implementation it documents — ADR-as-design-artifact, not ADR-as-archaeology.

## ADR-lite records

These retain their issue-based filenames and original decision status.

| Record | Status |
|---|---|
| [#803 Request diagnostics](adr-lite-803-request-diagnostics.md) | Implemented |
| [#808 Route readiness](adr-lite-808-route-readiness.md) | Accepted |
| [#809 Bounded public content](adr-lite-809-bounded-public-content.md) | Implemented |
| [#812 Native parity](adr-lite-812-native-parity.md) | Implemented; deployment evidence linked in record |
| [#823 Home statistics](adr-lite-823-home-statistics.md) | Proposed; unmerged demo |
| [#842 MCP authoring](adr-lite-842-mcp-authoring.md) | Accepted |
| [#845 Frontend client](adr-lite-845-frontend-client.md) | Accepted |
| [#861 Admin WebMCP](adr-lite-861-admin-webmcp.md) | Accepted |
| [909 Admin UI kit](adr-lite-909-admin-ui-kit.md) | Accepted; amended by 0029 and #1376 revision 4 |
| [#1376 Admin customization](adr-lite-1376-admin-extensions.md) | Accepted (revision 4); implementation in progress; amends 909 and 0029 |
| [#1395 Durable Object SQLite driver](adr-lite-1395-durable-object-driver.md) | Accepted; experimental |
| [#1936 Sign-in methods beyond email OTP](adr-lite-1936-sign-in-methods.md) | Accepted (revision 4): seams; email and password by default with an Admin form and `adminUserIds`; no passkey UI in Admin |
| [#1937 Human-approved actions](adr-lite-1937-human-approval.md) | Accepted (revision 3): no Core change |
| [#1971 Admin request pipeline](adr-lite-1971-admin-request-pipeline.md) | Accepted (Option B); dry-run step removed by #2101 |
| [#2015 Application SQL in a Store transaction](adr-lite-2015-application-sql-in-transactions.md) | Accepted: the Store transaction declares its handle; no public driver module |
| [Application seams](adr-lite-application-seams.md) | Accepted: required entry points are registered and guarded by consumer checks on the four stacks |
| [#2018 PostgreSQL on Workers through Hyperdrive](adr-lite-2018-postgres-on-workers.md) | Proposed: Mantle prepares its own postgres.js statements; Better Auth per isolate over a request-scoped client |
| [#2092 Head tags for application-owned pages](adr-lite-2092-head-formatter.md) | Accepted: `head()` takes the application's row and makes no caller or gateway decision; no content-model options in `web()`. Its head formatter was withdrawn before release (#2102) |
| [#2097 Content-hashed browser entries](adr-lite-2097-hashed-client-entries.md) | Accepted: `mantle bundle` adds hashed copies (Workers only) with a one-day `_headers` rule and a map the Worker imports from `@aotter/mantle/client-assets`; old builds' files are not kept |
| [#2108 Schema migrations are application-owned](adr-lite-2108-migrations-are-application-owned.md) | Accepted: no diff command, apply helper or ledger in Core; the opening is a deterministic, diffable `schema.sql`, and the migrations guide gives the per-dialect knowledge |
| [#2111 Scheduling is application-owned](adr-lite-2111-scheduling-is-application-owned.md) | Accepted: records the 0.2.0 withdrawal of `schedule` Triggers, `invokeSchedule` and `schedules: true`; Core keeps `toCloudflareCron` and the generated sweeps; no manifest `schedules:` key for now |
| [#2277 Host-owned MCP challenge](adr-lite-2277-mcp-host-challenge.md) | Accepted. `resourceMetadata: false` omits the challenge on MCP refusals. |
| [#2189 The application gets each request's MCP SDK server](adr-lite-2189-mcp-server-hook.md) | Accepted: `mcp({ server })` hands the per-request `McpServer` to the application after Core's tools; Core keeps `tools/list`, `tools/call` and `listChanged: false`; Core ships no prompts (#284) |
