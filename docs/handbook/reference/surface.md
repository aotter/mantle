# Generated surfaces

- The app mounts generated modules and passes `{ db, caller }`; `caller(request, env, { readOnly })`
  is the app's own `resolveCaller(...)` call. There is no generated `service.ts`,
  routing framework or Better Auth wrapper.
- REST retains public `GET /api/views/<name>` (and bodyless HEAD) with declared query input plus
  `limit` and `cursor`, answering `{ rows, nextCursor? }`. HTTP Triggers retain
  their own method/path; JSON bodies and path parameters form the Procedure
  input and responses contain its result. A GET Trigger serves a public View at its
  own path with the same answer and strict query handling
  ([GET Triggers for a View](trigger.md#get-triggers-for-a-view)). Errors remain
  `{ error: { code, message, path } }` with the 0.2 status. Cookie sessions cannot
  mutate across origins.
- MCP retains public `POST /mcp`, admin `POST /mcp/admin`,
  snake-cased View names on each declared surface, and snake-cased Procedure
  names per MCP Trigger. Its SDK loads only through a request-time dynamic import.
- Only HTTP and MCP Triggers expose Procedures to clients. [Scheduled Triggers](trigger.md#scheduled-triggers)
  and [database-event Triggers](trigger.md#database-event-triggers) add no routes or tools.
- On PostgreSQL and bun:sqlite, generated `store(db, caller).transaction(fn, { isolation? })` calls
  `fn(tx, db)` with the transaction's native handle as `db`, typed as the handle passed to `store` (`Postgres` from
  `@aotter/mantle/contracts`, or the bun:sqlite `Handle`). It is the supported way to run application SQL in the same
  transaction as generated Procedures; no driver module is imported for it
  ([your own SQL in a Store transaction](../concepts/runtime-and-adapters.md#your-own-sql-in-a-store-transaction)).
- Native Admin retains selected 0.2 paths and the console contracts; see
  [Native Admin](../guides/native-admin.md) for app-mounted
  `adminBindings()` and `entries(bindings.schemas, bindings.adapter)`.

Generated `rest.ts`, `mcp.ts`, `web.ts`, `paged/views/*` and `validation/*` hold
only the app's tables: routes, tools, pages, operation bindings, compiled input
checks and types. Request handling (matching, body and query decoding, dispatch,
challenges, JSON-RPC, web rendering, keyset paging) lives in the package's
`rest`, `mcp`, `web`, `paging` and `validation` kernel modules, so a runtime fix
ships as a package update instead of a regeneration.

Procedure surface selection follows the [HTTP/MCP pairing default and deliberate asymmetry exception](trigger.md); no surface is implied.

The generated `validation/views/<name>.ts` and
`validation/procedures/<name>.ts` export `validate(unknown)`. View validators
also export `query(URLSearchParams)` returning `{ input, limit?, cursor? }`. Each declared Procedure's validator, with or
without a surface, also exports `input(raw: unknown)`: it validates `raw`, applies the surfaces' input conversion
(`convertInput`, below) to a shallow copy and returns it, typed as what the Procedure's bare function
(`procedures/<name>.ts`) or, for a ref Procedure, its Store procedure takes. A JSON-bound field is then `JsonText` (from
`@aotter/mantle/contracts`), a branded string the bare function accepts beside the structured value; its `Input` type is
unchanged, and that function's `Converted` type is the converted form.
REST and MCP use the same generated checks, with no runtime schema interpreter.
Supported checks are types/unions and nullable, required/properties/additionalProperties,
arrays/items and length bounds, enum, `const`, local `$defs`/`$ref`, string length/pattern,
numeric bounds/`multipleOf`, and the formats `date`, `date-time`, `email` and `uri`. `minLength` and `maxLength`
count code points, so 200 four-byte characters pass `maxLength: 256`; `x-mantle-maxBytes: <positive integer>` on a
string bounds its UTF-8 length instead, or as well (a `pattern`'s backtracking bound also accepts it). Every string
input, at any depth, must be well-formed text without NUL (U+0000): a NUL or an unpaired surrogate fails with
`INPUT_VALIDATION_FAILED` at its path on every dialect, since PostgreSQL `text` cannot store NUL. An `enum` or `const`
compares as written. Stored rows and outputs are not checked. The deliberately permissive
email check requires exactly one `@`, non-empty local and domain parts, and no
whitespace; it does not require a dot, verify deliverability, or implement full
RFC mailbox syntax. `uri` means an absolute `http:` or `https:` URL, stricter than
JSON Schema's any-scheme URI, so `javascript:` and `data:` links fail. Integers must be safe; fractional
`multipleOf` uses a 1e-9 quotient tolerance. Defaults remain
annotations and are not inserted into request input.

View and Procedure input objects (not Schemas or outputs) also take three rules
between their declared properties, each failing with one `INPUT_VALIDATION_FAILED`
error whose message names the rule:

- `dependentRequired: { weight: [unit] }`: "'unit' is required when 'weight' is
  present.", at the missing field.
- `anyOf` whose every branch is exactly `{ required: [...] }`: "At least one of
  'weight', 'heightCm' is required.", at the object.
- `if: { properties: { undo: { const: true } }, required: [undo] }` with `then`
  and/or `else` each exactly `{ required: [...] }`: "'item' is required unless
  'undo' is true.", at the missing field. `if` must list its field in `required`:
  otherwise an absent field would satisfy it.

Input objects also support `minProperties` and `maxProperties` as non-negative
safe integers. `propertyNames` accepts a `pattern`, a `not: { enum: […] }` of
strings, or both, with optional `maxLength` to bound the keys and the regex
work. For example, `propertyNames: { pattern: "^[a-z]+$", maxLength: 32, not: { enum: [private] } }`
checks each key, including keys handled by `additionalProperties`. Name errors
identify the offending key and count errors identify the object.
For a View's HTTP query, these rules check the input assembled from declared
query fields. Paging parameters and other URL parameters are outside that input.

Other shapes of `anyOf`/`if`/`then`/`else`, general `not`, `oneOf` and
`uniqueItems` are refused at generation. The rules only
validate: types, SQL binds and Admin forms keep the declared fields, and Admin
shows the server's error at its field. `describe` keeps them as written; MCP and
WebMCP tools advertise the schema without them and append each rule's sentence to
the tool description, since some model APIs refuse these keywords in a tool's
input schema. [Trigger](trigger.md#input-rules) has an example.

Native `paged/views/<name>.ts` has a default export, callable as
`page(db, caller, input, { limit?, cursor? })` after importing it as `page`,
answering `{ rows, nextCursor? }`.
Bare `views/<name>.ts` retains native row arrays and accepts app-validated input;
selecting neither boundary adds no validation or paging work to that query.
Selected REST/MCP/Admin responses convert declared integer columns on every target
to safe numbers or exact decimal strings. Their SQL reads integers as text before
driver conversion; integer cursor keys retain that precision without changing native
sort order. `views/<name>.ts` also exports `WireRow` for selected transport
boundaries; declared wire fields agree across targets. Declared SQLite/D1
JSON/boolean columns become JSON values and booleans. Aliases follow generated
source-column lineage; computed values and Procedure/ref results retain
their contracts. Native integer bigint cursor keys are serialized separately.
REST/MCP use separate `paged/wire/views/<name>.ts` SQL when declared integers
require exact transport projections. Web pages and internal paged Views keep
driver-native rows. Internal paging creates no public route/tool.
Authored SQL `LIMIT` bounds the complete ordered row set, including across cursor pages.
Use `limit` in the paging options to choose each page size (up to 500); it does not expand the View's declared result set.
An MCP View page keeps the `limit` of 1 to 500 but holds only as many of those rows
as fit 60,000 characters of JSON, so a result, which carries its rows twice, stays
under the size above which claude.ai and Claude Desktop, with code execution
active, do not pass a result to its App (about 150,000 characters; see
[Result size](../guides/mcp-apps.md#result-size)). It
is cut before the first row that overflows and its next cursor resumes at that row.
A single row over the budget is returned alone with the cursor, and a View without an
order stays one whole page; a page still over the budget carries a notice that a host
may truncate it or not render its App.

## Paging

A pageable Schema View has a complete NOT NULL scalar tuple ending in the
compiler's `id` tiebreak. Its ordered columns must match an index after fixed
equality prefixes; a user-field `IN` scope or restrict is not one (see
[index prefixes](schema.md#index-prefixes-for-paged-views)); multiple columns and mixed directions
retain the authored order. CTE projections preserve the proof; joins must have a
proved singleton side or match at most one row per base row.

In `WHERE` and `JOIN ... ON`, use `=` on the Schema's `id` or on **every column of one unique index**,
including scope columns. Combine equalities with `AND`. When `WHERE` fixes the key to one value
and joins preserve that row, the View returns at most one row and needs no `ORDER BY`. For example, given
`uniqueIndexes: [[lang, entry]]` on `markers`:

```sql
SELECT id FROM markers WHERE entry = trim(input.code) AND lang = 'en'
```

Use a compatible literal or input, `trim` of a fixed text value, or `COALESCE` of fixed values.
In `ON` you can also use a column of the same declared type from the other side,
as in `LEFT JOIN markers m ON m.entry = p.id AND m.lang = COALESCE(input.lang, 'en')`.
A partial key, `OR` or `IN`
cannot establish a single match. A user-field scope still needs an explicit
equality on the partition column. For a hidden owner column, join on `id`
or reduce the source to one row. SQLite can match both
`'1'` and `'01'` to integer `1`, which would repeat the base id and lose rows
across pages. Give derived columns distinct names (including case-insensitive
matches) and list them explicitly in a subquery or CTE used for paging.
LEFT JOIN accepts nullable or missing
base references while preserving the base order/key tuple; joined fields remain
nullable cursor keys. Refusals identify the nullable key, missing ORDER BY index,
or fanning join and state a remedy. Relation aliases and nested CTE
bindings keep their own identity; same-Schema aliases are not interchangeable.

Grouped Views use every GROUP BY key as the tiebreak, with known non-null scalar
keys; unfiltered, non-windowed `min`/`max` of a non-null column retain its native cursor type. Paging a
grouped result does not avoid the native grouping/source scan. Authors own source
predicate indexes and should inspect EXPLAIN for their workload. Nullable,
unknown and JSON order expressions and unproved fanout remain refused.
Trusted system reads retain their all-scope SQL: without an actual scope
predicate, a scope-first index is not a proved range scan and native sorting or
scanning may be needed. Caller equality-prefix proofs do not claim otherwise.

Proved singletons (scalar/aggregate queries, unique lookups and singleton
sources) run bounded first-page SQL, reject cursors and refuse overflow.
Internal Views receive directly imported paged modules only when the same proofs
hold; they gain no public route or tool. Their bare modules remain available for
other native SQL and return full authored-query arrays.

Cursors reuse the Store's percent-encoded JSON keyset codec. Selected View
cursors include operation provenance; malformed, foreign and
null-key cursors fail with `INPUT_VALIDATION_FAILED`. Each generated key has a
scalar check; temporal keys keep database microseconds. Existing one/two-key
formats and Store cursors are preserved; larger View tuples contain their full
key list followed by operation provenance. They are opaque navigation
values, not credentials; authorization and row predicates run on every page.

## Mounting REST

`rest.ts` exports `rest({ db, caller })`, returning an async
`(request, env) => Response | undefined`. The app supplies its native handle and
verified Caller; requests outside `/api` fall through to the app. Public Views
use `/api/views/<name>`; HTTP Triggers keep their declared method and path.
On `/api/views/<name>` the first value of a repeated query key wins, unknown keys
are ignored and a `limit` above the cap is clamped. A GET Trigger's route for a View
refuses a repeated key, a path parameter repeated in the query and an unknown key with 400
`INPUT_VALIDATION_FAILED` before any read, and answers GET only (`HEAD` is 405)
([GET Triggers for a View](trigger.md#get-triggers-for-a-view)).
Known paths with another method return 405 with an `Allow` header. All responses use
`cache-control: private, no-store`. JSON bodies and decoded path parameters
are validated together, with path parameters taking precedence. Bodies larger
than 1,000,000 bytes are refused; `content-length` is checked before reading. `body(request, limit?, refuse?)` from `@aotter/mantle/rest` is
that reader: it answers the JSON object body (empty is `{}`) and refuses a body over `limit`, text that is not JSON and
JSON that is not an object by calling `refuse(message)`; without `refuse`, or when it returns, the refusal is
`INPUT_VALIDATION_FAILED` at `rest`. A `limit` that is not a positive safe integer throws a `TypeError`.
A resolver's `ContractError` keeps its status (an expired token is 401 with its challenge); any other resolver exception returns a redacted 500. Cookie-origin refusals retain
`path: "request:origin"`; REST and MCP share the kernel check.

When the manifest declares ref Procedures, pass the generated `Handlers` as
`rest({ db, caller, handlers })`; the option is type-required. Handler dispatch
uses the generated Store, preserving the Procedure's authorization contract.
Publishing visibility belongs to generated SQL; the REST module adds no status
filter. The app retains ownership of authentication and its other routes.

## Optional web output

`web.ts` exports `web({ db, caller, origin, title, description, locales?, pages,
sitemap?, cacheControl? })`. `db` is the application-owned native handle, including callable
PostgreSQL handles. `caller` is a verified Caller or the app's
`(request, env, { readOnly }) => Caller | Promise<Caller>` resolver, evaluated once per request.
Generated REST/MCP/web callbacks classify reads; forward the third argument to
`resolveCaller` to permit an enabled cookie cache, as documented in
[authentication](../cloudflare/authentication.md#explicit-read-only-cookie-snapshots).
The module dispatches public Views only; it never invokes Procedures or needs handlers.

```ts
import { web } from './generated/web.js';
const site = web({ db, caller, origin: 'https://example.com', title: 'Blog',
  description: 'Articles', locales: ['en'],
  sitemap: ['/', '/posts'],
  pages: { '/posts/{slug}': { view: 'post-by-slug', list: 'posts', markdown: 'body', lastmod: 'updated_at' } }
});
const response = await site.fetch(request, env); // Response | undefined
const tags = await site.head(request, env); // HTML string, empty for unknown/missing pages
const same = await site.head(request, env, ctx, { row }); // the row the app already read: no View query
```

Page parameter names must exactly match the View's declared input properties.
Page and list Views must return the page parameters; list Views must accept empty input: no
`required`, no root `anyOf`, `enum` or `const`, no `else` rule, and a root `type`, when given, that includes `object`.
These conditions also apply to each schema a root `$ref` chain reaches, and an unresolved or cyclic chain fails them.
`web()` throws a `TypeError` for any other list View. Markdown
must name a textual output column: a text field, or text the View composes with `||` or
`COALESCE` from them (`title || E'\n\n' || coalesce(body, '')`; see [View outputs](view.md)).
`lastmod` names a text or timestamp column of the
page's list View (every target returns timestamps as UTC ISO text); the sitemap
emits it as `<lastmod>` when it is a W3C datetime and omits the element otherwise.
`sitemap` lists static paths (home, list pages) that the sitemap names before the
pages' rows, resolved against `origin`; like page templates, each must be absolute
without a query, fragment or `{name}` parameter, or `web()` throws a `TypeError`. HTML remains application-owned.

`/llms.txt` and `/sitemap.xml` traverse each list's `nextCursor`; `.md` and head
read the current page View. `llms.txt` links `<url>.md` for a page that declares
`markdown`; a list View need not select that column (it is the page's body), and one that
does and returns NULL for a row gets the HTML URL for it, since `<url>.md` answers 404 there; the sitemap
lists the HTML URLs. Head tags name the Markdown alternate only for a row whose column is non-null. SQL alone controls visibility, including publication.
GET/HEAD responses include content-derived SHA-256 ETags. Anonymous responses use
`cacheControl` or `public, max-age=60`; authenticated responses use
`private, no-store`. `If-None-Match` returns 304 only after current content is read.
Canonical URLs use the configured origin, independently of the request host.
A `.md` answer (200, 304 and HEAD alike, anonymous or signed in) names its HTML page with
`Link: <url>; rel="canonical"`, the URL of the canonical head tag for the same row (a template's literal
characters outside RFC 3986 percent-encoded); a locale's `.md` names that locale's page. `llms.txt` and
`sitemap.xml` carry no `Link`.
Head tags add an hreflang alternate only when exactly one locale is configured; with
several, the page is one translation and its per-language hreflang alternates are
the application's. Importing another generated entry does not import web output.

Web indexes scan at most 50,000 rows for one sitemap and 5,000 for `llms.txt`,
across all configured lists; `sitemap` paths count towards the sitemap's scan and byte limits. Skipped `.`/`..` path segments consume the scan
budget too. Output stops before exceeding 50 MiB of UTF-8 sitemap XML (including
its closing tag) or 1 MiB of `llms.txt`; a sitemap index can be added separately.
Each request also stops after 100 sitemap queries or 10 `llms.txt` queries,
across all templates. Small authored SQL LIMITs or many templates can truncate
output sooner. A sitemap index remains separate future work.

`head` normalizes URLs from the queried row's page parameters, matching sitemap
URLs; malformed paths, failed validation and unavailable rows return an empty
string. Given `{ row }` (typed as a row of one of the pages' Views), `head` builds
the tags from that row and runs no query, caller resolution, `authorize` or gateway
decision: the application read the row with its own caller, so its visibility is the
application's responsibility. A NULL Markdown field answers 404. Errors and missing Markdown responses
use `cache-control: no-store`. A matching HTML page takes precedence over a `.md`
alternate, including slugs ending in `.md`; a Markdown alternate may read the
exact HTML candidate first and therefore performs at most two View queries.

## Mounting MCP

Mount the generated `mcp({ db: env => env.DB, caller })` handler in the app's
Fetch entry. It returns `undefined` outside `/mcp` and `/mcp/admin`. Install the
optional official `@modelcontextprotocol/server` peer when selecting MCP; its
transport loads on the first matching request. Pass `handlers` when ref
Procedures are declared, as for REST. Admin tools are listed only on the admin
endpoint, and publishing visibility belongs to the generated SQL.

`apps.public` and `apps.admin` accept a `McpAppsSource` or an array mixing static
contributors with async `({ env, request }) => McpApps` factories. Static resources
are checked once at construction; factories resolve only after the endpoint's
origin and caller gates, and their resource identities and ownership are checked
on each request even when the tool names are unchanged.

Without `discovery` or `authorize`, discovery is caller-independent (ADR-0014). Listing a tool grants no execution authority.
Set `discovery: "authorized"` to filter `tools/list` and the tool names passed to resource HTML loaders
by the caller's identity, scopes and tool checks. Generated tools use the manifest's `requires`.
For example, a caller with only the endpoint and read scopes will not see a tool that requires a write scope.

```ts
const handle = mcp({ db, caller, discovery: "authorized" });
```

Supply `authorize` for additional application rules. With that callback, discovery defaults to
`"authorized"` and applies the callback after the declared checks. In either mode, service credentials
(`resolveCredential`) only see tools that name a scope, and every call still runs its access checks.

Set `discovery: "all"` for a caller-independent list even with `authorize`.
Prefer it when a caller's grants can change during a conversation. A host that caches a filtered list
may keep showing tools the caller lost or miss tools the caller gained. An `authorize` that rejects with `new ContractError("AUTH_DENIED", message)`
returns that message, so a refusal can name the role that may call the tool; one
with `status: 429` is answered 429 with its own code, message and `retryAfter`
([limits and authorize](authorization.md#limits-and-authorize)); a plain `false` or
any other rejection answers "Target is not authorized."

`toolsPageSize` pages `tools/list`: each page holds at most that many tools and
carries an opaque `nextCursor` while more remain; pass it back as `cursor`. A
cursor is valid only for the catalogue version that issued it; an unknown or
stale cursor is answered with JSON-RPC error `-32602`, and the client lists
again from the first page. Without the option, one page lists every tool and
carries no `nextCursor`.

A hand-built tool's `meta` and a `run` returning `withResult(data, { content, _meta })`
or `withResultMeta(data, meta)` add listed `_meta`, result content blocks and
result `_meta`; see [MCP Apps](../guides/mcp-apps.md#tool-metadata-and-result-_meta).
A hand-built tool may also set `icons` (`McpIcon[]`) and `annotations.title`;
generated tools set neither.

The app resolves bearer tokens with `resolveCaller(request, auth, { audience:
new URL('/mcp', request.url).href })` (both surfaces use `<origin>/mcp`). The app
must also mount Better Auth's `/.well-known/oauth-protected-resource/mcp`
metadata route. Auth challenges point to that route. Presented bearer credentials
need the `mcp` scope; cookie sessions use the same-origin mutation checks.

Generation always emits `mcp.ts`; its `tools` table holds each non-internal View, each MCP Trigger's Procedure and the
publishing transitions, and is empty without them, so an entry that imports it builds either way. Omitting
MCP remains a deliberate asymmetric choice; an HTTP-only Procedure still generates
successfully with the warning described in [Trigger](trigger.md). These
surfaces typecheck without the optional `@modelcontextprotocol/server` peer;
install the exact version declared in the installed SDK's `peerDependencies`.
The peer loads by dynamic import on the first matching `/mcp` request; if
missing, that request fails at runtime. A publishing Schema's generated `publish_<schema>`, `unpublish_<schema>` and
`archive_<schema>` tools use the same snake-case naming rule, are admin-only
and take `{ id, expectedVersion }` through the shared generated validation.

`/mcp/admin` admits only admins: `isAdmin(caller)` must hold. It lists only admin-surface tools; public Views and Procedures stay on `/mcp`, and generation never copies them across. An admin's AI that changes records also needs admin Views to find them and read back the committed row and its version (search, detail), declared by the app; the [acceptance design audit](../guides/agent-workflow-acceptance.md#audit-mcp-tool-design-before-implementation) checks this. Better Auth’s admin plugin `adminRoles` defines this layer (default `["admin"]`); the application supplies its verified Caller. MCP bodies are limited
to 1 MiB (1,048,576 bytes). Resource metadata challenges use the origin of
`request.url`; behind a proxy, the app must pass a Request with its public
origin so the audience and metadata URL point to the client-visible service.

Selected integer cursor keys may be exact canonical decimal strings on either dialect; SQLite cursor binds are cast to INTEGER so grouped expressions and native columns compare the same value; they are bounded to the declared integer range. This applies to cursor metadata only and does not change bare query or Store integer outputs, or recover integers already rounded by a native driver. `validCursor` is shared with selected boundary adapters.

Cursor casts target only proved AST bind nodes, preserving authored SQL literals. Paging proofs respect the compiler's lexical table/CTE identity. Explicit CTE or relation column renaming is currently refused for paging because uniqueness has not been proved through those aliases; internal bare queries remain available.

A paged View's output names must not collide with its actual hidden cursor keys (`_k0` through `_kN-1`); SQLite compares aliases without case sensitivity. Such internal Views keep their bare entry but receive no paged entry. Other output names remain available.

## Selected Admin bindings

See [Native Admin](../guides/native-admin.md) for the single
current contract: three packages, explicit generation and app mounting, shared
whitelisted get/page/statistics templates, native Procedure fragments, generated
input checks, exact OCC and optional capabilities. These features are implemented
as an explicit option.


### MCP catalogue and callbacks

`mcp({ db, caller, handlers?, locale?, instructions?, serverInfo?, requiredScopes?,
resourceMetadata?, allowedOrigins?, onObservation?, server? })` keeps the SDK behind its first
request. Locale defaults to `en`; localized titles/descriptions fall back to
English, then their first entry. Tools carry the [tool hints](procedure.md#mcp-tool-hints). `instructions` is returned by
the connect step (`initialize` or `server/discover`).
`serverInfo` takes `name`, `title`, `version`, `description`, `websiteUrl` and
`icons`, returned as given by `initialize` and, on 2026-07-28, in every result's
`_meta["io.modelcontextprotocol/serverInfo"]`; `name` defaults to `aotter.mantle` and
`version` to the catalogue version. The connect step advertises
`tools: { listChanged: false }`, and `resources: { listChanged: false }` when the
endpoint registers App resources for the request: a stateless server sends no
list-change notifications. `server(server, { request, env, caller, surface })` is an escape hatch to the official SDK:
it gets each request's `McpServer` (typed `object`; annotate it) after Core registered its tools, to register what Core does not serve (prompts, for
example); `tools/list` and `tools/call` stay Core's and every capability keeps `listChanged: false`
([the `server` hook](../guides/mcp-apps.md#prompts-and-other-sdk-features-the-server-hook)).
The scope floor defaults to `["mcp"]` for every credential except cookie sessions;
`requiredScopes: []` disables that floor. An anonymous closed surface challenges
from the connect step of either era, and every call in a batch is checked before any call runs.

**Protocol revisions:** both endpoints serve both MCP protocol eras with the official SDK 2.4.0, which
classifies each request.

- **2026-07-28.** Every request is one JSON-RPC message (no batches) whose `params._meta` carries
  `io.modelcontextprotocol/protocolVersion` (`2026-07-28`) and
  `io.modelcontextprotocol/clientCapabilities`, with the `MCP-Protocol-Version`, `Mcp-Method` and, for
  `tools/call` and `resources/read`, `Mcp-Name` headers stating the same. There is no handshake:
  `server/discover` describes the server. The official TypeScript client connects in this mode with
  `versionNegotiation: { mode: { pin: "2026-07-28" } }` (or `"auto"`).
- **2025 revisions** (2025-11-25 and earlier), served statelessly: `initialize` negotiates the revision,
  `notifications/initialized` is accepted with 202, and every later request stands alone (no session; the
  `MCP-Protocol-Version` header names the revision). 2025-03-26 and earlier allow JSON-RPC batches. The official
  TypeScript client's default mode, and clients that open with `initialize`, connect this way.

In both eras `GET` and `DELETE` are 405 with `Allow: POST`. A request that names a revision neither era serves is
refused with HTTP 400 (an envelope that claims another revision gets JSON-RPC `-32022`, "Unsupported protocol
version", whose `data.supported` is `["2026-07-28"]`), as are a batch with a 2026-07-28 message and an `initialize`
sent with a 2026-07-28 header. Per-era differences: non-object structured content (**Tool results** below), batches
(each call is authorized before any runs), [MCP Apps support](../guides/mcp-apps.md#mcp-apps-support-per-protocol-era) and
[cancellation](../guides/mcp-apps.md#progress-and-cancellation).
By default the Bearer challenge points to `/.well-known/oauth-protected-resource/mcp` on the request origin.
Set `resourceMetadata` to a URL to override it, or to `false` when the host handles discovery
(for example in [gateway mode](authorization.md#gateway-mode)). With `false`, both MCP endpoints omit
`WWW-Authenticate` on refusals. Status, body, scope checks and observers stay the same.

Both endpoints answer a request without `Origin`, which is what server-side MCP
clients send; a bearer credential needs none. A cookie session is ambient authority, so
`checkOrigin` also guards it: on a request that is not GET, HEAD or OPTIONS, at least one of
`Origin` and `Sec-Fetch-Site` must be present and every present one must agree (`Origin` equal
to the request's own origin; `Sec-Fetch-Site` `same-origin` or `none`), else `AUTH_DENIED` at
`request:origin`. On MCP it runs only for a tool call that executes (not a read-only call from an
App host), not for the connect step or `tools/list`; `allowedOrigins` does not lift it. A present `Origin` marks a browser: it must name a loopback host
(`localhost`, `127.0.0.1`, `[::1]`, any port) or an `allowedOrigins` entry, else
403 before authentication on every credential; `Origin: null` is refused. The
site's own origin is not implied, because a DNS-rebinding page sends an `Origin`
equal to the `Host` it rebound, so a browser client served from your deployed
site lists that origin: `allowedOrigins: ["https://app.example"]`. Entries are
compared by hostname as the official SDK does (not scheme or port); each is a
full origin (`https://console.example`) or the SDK's bare host
(`console.example`, `localhost:8787`), and anything else, such as a path, throws
when `mcp(...)` is configured; so does a wildcard such as `*` or
`https://*.example.com`, since entries are matched by exact hostname. `Host` is
not checked. Cookie writes also need the full same-origin check.

`/mcp` sends no CORS headers. `allowedOrigins` therefore serves pages on the
same origin as the endpoint, or clients behind a proxy that forwards their
`Origin`; a browser client on another origin also needs the app to answer
preflight and add CORS headers itself. Under `wrangler dev` with `routes` or
`dev.host`, Miniflare rewrites an `Origin` equal to the request's own origin to
the route or `dev.host` origin, and a DNS-rebinding request always has that
shape. Listing that host would admit rebinding against the local server, so keep
the route and `dev.host` hosts out of `allowedOrigins` in local development.

`onObservation` receives request refusals and invocation attempt/completion
metadata, including duration and outcome. Its Caller and scopes are frozen copies.
A `request-refused` event carries its `status` and `reason`: `credential`, or
`origin` for a browser Origin refused by the endpoint or, on a tool call, by the
session Origin rule, or status 400 and reason `protocol-version` for a request that names a
protocol revision neither era serves, which is not logged as a failure. An
`invocation` event carries `protocolVersion`, the revision the call was served on (`2026-07-28`, or
the 2025-era `MCP-Protocol-Version` header, `2025-03-26` when the client sent none), from which an
operator measures how much traffic still uses the 2025 revisions, and `client`, the `clientInfo`
`{ name, version }` the request's `_meta` declares (2026-07-28; a stateless 2025-era call carries
none). Each invocation has one `attempt` and one
`completion`. A call whose client goes away before the tool settles is observed as
`code: "REQUEST_CANCELLED"` in the abort event itself, so a Worker records it too; a tool that
ignores the signal and finishes later does not change it (see
[Progress and cancellation](../guides/mcp-apps.md#progress-and-cancellation)). Other refusals the
client causes (a batch with a 2026-07-28 message, an invalid `_meta` envelope, headers that contradict
the body, 405, 415) are neither observed nor logged as failures. The callback
receives no request headers, bodies or tokens;
delivery failures never change the business response and promises are not
awaited. The application owns callback delivery.

**Tool results:** a successful `tools/call` result's `content` is, in order, the
JSON text of the data (always `content[0]`), the `tool version` line, the page
notice of an oversized View page, then the blocks a `withResult` return adds
(from a hand-written tool's `run` or `page`, or from a ref Procedure's handler).
`structuredContent` is the data: on 2026-07-28 any JSON value but `undefined`; on a 2025 revision,
whose structured content is an object, only an object (other data is its JSON text block alone, and
a tool whose `outputSchema` root is not an object, or also admits `null` or another type, lists none there, so the SDK never wraps either as
`{ result }`). The tool version is the same in both eras. Core owns the first
three, `structuredContent`, `isError` and the error envelope; the application's
blocks are checked by the installed SDK, and one it refuses fails the call as
`INTERNAL_ERROR`. A failure and a thrown error carry Core's blocks only.

**Procedure output:** SQL Procedures retain the native `{ results }`
contract rather than 0.2's authored output projection/validation; MCP advertises
that object envelope, not the incompatible authored schema. Ref Procedures expose
the application's typed return value and advertise their authored output schema
when its root declares a `type` (an object, array, string, number, integer, boolean or
null, `nullable` or a type list). A root without `type` (`$ref`, `anyOf`) is not advertised. A handler may return `withResult(output, { content, _meta })`: its
generated MCP tool sends the blocks and `_meta`, while Store callers
(`store(...).procedures`, `ctx.store.procedures`), REST and Admin operations get
`output` alone, and `structuredContent` and the advertised output schema describe
`output`, never the wrapper. The application owns ref output validation. MCP does not decode or
revalidate native database rows. Business failures carry diagnostics in text;
with an output schema they omit `structuredContent` to avoid validating an error
against a success schema. Without one they also expose diagnostic structured
content. Core adds no prompts or non-UI resources; the application can, through `server`.

### Standard MCP fields and who sets them

The official SDK does all wire handling (ADR-0029). "App" is the application;
"not exposed" fields cannot be set through Mantle.

| Field | Who sets it |
|---|---|
| `CallToolResult.content` | Core's blocks first (data JSON, version line, page notice); App appends any block the installed SDK accepts (`image`, `audio`, `resource_link`, `resource`, `text`, each with its own `annotations` and `_meta`) with `withResult`, from a hand-written tool or a ref Procedure handler |
| `CallToolResult.structuredContent` | Core: the data beside its JSON text block; on 2026-07-28 any JSON value but `undefined` (SEP-2106), on a 2025 revision an object only. A success whose data the listed `outputSchema`'s root `type` does not admit (`undefined` included) fails as `INTERNAL_ERROR` before it is recorded |
| non-object `outputSchema` (SEP-2106) | App: a ref Procedure's output schema, or `Tool.outputSchema`, with any root `type`; listed as given on 2026-07-28, not listed on a 2025 revision |
| `CallToolResult.isError` | Core: the diagnostic envelope of a refusal or failure |
| `CallToolResult._meta` | App: `withResult`/`withResultMeta`; Core sets `net.aotter.mantle/tool`, which wins |
| `Tool.name`, `title`, `description` | App: `Tool` fields, or the manifest for generated tools; Core appends a generated tool's version |
| `Tool.inputSchema` | App: `Tool.inputSchema`; Core adds a View's `limit` and `cursor` and localizes labels |
| `Tool.outputSchema` | App: `Tool.outputSchema` (localized as listed), any root `type` |
| `Tool.annotations` | App: `Tool.annotations`, including `title` |
| `Tool.icons` | App: `Tool.icons` on a hand-built tool |
| `Tool._meta` | App: `Tool.meta`, merged with what App links produce |
| `Tool.execution` | Not exposed: SDK 2.4.0 has no task runtime |
| Resource `title`, `description`, `icons`, `annotations` | App: `McpAppResource` fields |
| Resource `mimeType`, text body | Core: `text/html;profile=mcp-app`, the HTML as text; no blob |
| Resource `size` | Not exposed: the HTML is produced on read |
| Resource list `_meta` | Core: `ui` from `csp`, `permissions`, `domain`, `prefersBorder` |
| Resource read `_meta` | App: `McpAppResource.meta`, merged under the typed fields |
| Resource templates, non-UI resources | App: through `server`, with the SDK's own API |
| `resources/subscribe`, `listChanged` | Core: `listChanged: false`; no subscriptions on a stateless server |
| `instructions` | App: `instructions` option |
| `serverInfo` | App: `serverInfo` (`name`, `title`, `version`, `description`, `websiteUrl`, `icons`) |
| Server capabilities | Core: decided by what the endpoint serves and what `server` registers, each with `listChanged: false` |
| Prompts, completions | App: through `server` (`server.registerPrompt(...)`); Core ships none |
| Progress | App: `ToolCall.progress(progress, total?, message?)`, present when the request carries a `progressToken`; the call's result then streams as SSE |
| Cancellation | Core: `ToolCall.signal` aborts while the tool runs if the client closes the request (how a 2026-07-28 client cancels) or the connection drops: on Bun.serve, and on Workers from compatibility date 2026-11-17 or with `enable_request_signal` (before that, only while the result streams as SSE). A 2025-era `notifications/cancelled` arrives as its own request, which a stateless server cannot relate to the call. Observed as `code: "REQUEST_CANCELLED"`. Hand-written tools only: a ref handler gets neither. See [Progress and cancellation](../guides/mcp-apps.md#progress-and-cancellation) |
| Logging, sampling, roots | Not exposed: deprecated in the 2026-07-28 revision (SEP-2577) |
| Elicitation | Not exposed: a stateless 2025-era server cannot send a server-to-client request, and `ToolCall` does not offer the 2026-07-28 `input_required` round trip |
| Tasks | Not exposed: SDK 2.4.0 has no task runtime |

### Tool versions

Each generated tool (MCP, media, publishing and WebMCP) carries `version`, a
short hash computed by `mantle generate` of the definition as listed: name,
title, description without the marker, input schema (a View tool's with its
`limit` and `cursor` paging properties), output schema and annotations. A
localized title or description is hashed with all its locales. The description
ends with `(tool version <version>)`, so an unchanged tool keeps a
byte-identical description across deploys.

MCP results of a call that reaches the tool add a second text block,
`tool version <version>`; failures other than authorization refusals append
`; input schema <JSON>`, the input schema the tool is listed with.
`structuredContent` is unchanged. A `tools/call` naming a tool the endpoint
serves but the caller may not use is answered by the authentication or
authorization challenge (HTTP 401 or 403) before the SDK's transport and
request checks, even though that caller's `tools/list` omits the tool. A
`tools/call` naming a tool not in the endpoint's catalogue, in a batch or not
and from a host caller too, is answered with JSON-RPC error `-32602` and the
message
`No tool named "<name>" exists in the current catalogue (catalogue version <serverInfo.version>).`
For such a name the SDK's transport and request checks (headers, protocol
version, JSON-RPC shape) answer first, so a malformed request gets the same
refusal as one naming a served tool the caller may use.
Unless `serverInfo.version` is given, the kernel's `mcp()` sets it to
a hash of the `surface:name:version` of every tool the endpoint serves, before
per-caller filtering, so `/mcp` and `/mcp/admin` each report their own catalogue
version, and it changes when a generated tool's definition changes or a tool is
added or removed, however the tools are wired.

`POST /admin/api/webmcp/{tool}` returns `{ output, version }`, and `content`
when the tool returned `withResult` blocks; `output` is the wrapper's `data`
and its `_meta` is never sent. A refusal's
diagnostic adds `toolVersion`, and `inputSchema` unless it is an authorization
refusal; internal errors and refusals before the call carry neither. Admin's
WebMCP results repeat these as the same text block MCP adds. The navigation
tools `admin_get_context` and `admin_navigate` have no version. Tools an
application adds itself carry a version only if it sets one. Why: [MCP and
agents](../concepts/mcp-and-agents.md#when-a-host-shows-old-tools).

### Declared View scalars on the wire

REST and MCP View pages expose declared JSON columns as JSON values and declared
boolean columns as booleans, including explicitly authored SQL aliases. SQLite
and D1 conversions are compiled into only the selected boundary pages;
PostgreSQL already-native JSON/boolean values pass through. SQL NULL stays null and absent
fields stay absent. A computed output that is a JSON document by construction
(`json_group_array`, `json_set`, `jsonb_agg`, `jsonb_build_object` and the like, a scalar
subquery of one, or a `COALESCE` of those) is converted like a declared JSON column, so it
is a JSON value on every target. Other expressions without declared column lineage stay native.
Malformed persisted JSON becomes a redacted internal failure. The conversion
adds no database operations and does not mutate native query rows.

A generated route or tool carries `convert`, a table of `[field, type]`; the surface applies it to validated input
before calling the generated function: a missing or null field becomes `null`, a `json` field is stringified and a
`bool` field becomes 0/1 on SQLite and D1. `convertInput(input, convert)` from `@aotter/mantle/contracts` is that
function. `callTool(tool, input, db, caller, handlers)` from `@aotter/mantle/mcp` validates, converts and runs one tool.
It returns what the tool returned, a `withResult` wrapper included (a generated ref Procedure tool returns what its
handler returned); `resultData(value)` returns a wrapper's `data` and any other value as it is.

Bare Views, Store rows, native SQL Procedure `{ results }` and application-owned
ref outputs retain their native contracts, except that a Store row's `version` is a
number on every target, so a ref handler returning it outputs the same type
everywhere. Use the generated `rest()` / `mcp()` module for this client wire contract; do not duplicate JSON/boolean decoding in
application route handlers or decode PostgreSQL JSON strings a second time.

Declared integer columns (including a selected system `version`) on every target
use the wire form: safe integers become JSON numbers; unsafe values remain exact
decimal text. Selected-boundary SQL casts integers to text before driver conversion,
preserving stored int64 values on D1 too. Values already rounded when written
(e.g. by a JavaScript number) cannot be recovered. Computed outputs and native
SQL Procedure/ref results retain their native values.
Unexpected surface failures log only a stable wire classification.

MCP locale fallback reads only own locale entries, then English, then the first
own entry; inherited property names never become titles or descriptions.
Localized `title` and `description` keywords inside a tool's input and output
schemas, at any depth, are listed resolved the same way, so MCP and WebMCP
clients receive valid JSON Schema; Admin still reads the locale maps.
`localizedSchema(schema, locale)` and `localizedText(value, locale)` from
`@aotter/mantle/mcp/labels` apply the same rule to schemas an application publishes outside `mcp(...)`,
such as its own WebMCP catalogue; the subpath also exports the `LocalizedText` type.

### Admin media MCP tools

With generated site configuration, `mcp({ db, caller, media: env => storage })`
loads the media module only on a configured admin MCP request and adds five
tools to `/mcp/admin` only. `storage` is the same `MediaStorage` used by the
Admin media library. Omitting `media` omits every media tool. Admins can invoke
them; cookie writes retain the origin check. Generated boundary code checks each
input and advertises read-only/destructive/open-world hints.

| Tool | Does |
|---|---|
| `upload_media` | Upload one file directly, in two calls (below). |
| `open_media_upload` | Manual upload-card fallback; the same prepare/commit arguments as `upload_media`. |
| `find_media` | Committed assets by `ids` (ids not found come back in `missing`), or newest first with `limit`, `cursor` and `search` (the exact id, or text in alt or caption; a search longer than 48 characters matches the id alone). Read-only. |
| `update_media` | Set `alt` or `caption` of `id`; an omitted field is unchanged, an empty string clears it. |
| `delete_media` | Delete `id`'s objects and record (`destructiveHint`, so hosts confirm). A partial failure is retried with the same id. |

`upload_media` takes one mode per call:

1. `{ purpose, filename, variants: [{ mimeType, byteSize, role }], alt?, caption? }`
   returns `{ uploadId, expiresAt, targets: [{ role, mimeType, method, url, headers }] }`.
   PUT each variant's bytes to its `url` with its `headers`. Targets expire in
   15 minutes and serve this one upload. The default `mediaUploadCard()` renders
   `open_media_upload`, leaving direct `upload_media` targets model-visible. If
   an application explicitly links a resource to `upload_media` and the request declares MCP Apps
   support,
   `targets` is left out of the result and sent only in the result
   `_meta["net.aotter.mantle/upload"]`, which hosts give the App and not the
   model; an agent without MCP Apps (a CLI agent such as Claude Code) reads them
   in the result.
2. `{ uploadId, purpose?, alt?, caption? }` commits and returns the asset.
   Store its id in fields that reference `media_assets.id`, never an upload URL.
   An unknown or expired `uploadId` is `MEDIA_UPLOAD_EXPIRED` (make a new first
   call); before the commit, a `purpose` other than the upload's is
   `MEDIA_UPLOAD_MISMATCH`; a committed `uploadId` returns the same asset again
   (the asset records no purpose).

`{ purpose? }` alone returns the purposes' policy, `{ purposes: [{ name, required, maxBytes }] }`
(each `required` slot lists its accepted MIME types, comma-separated); the
generated input schema also names the purposes and their caps, and policy
failures say what was expected. With the [upload card](../guides/mcp-apps.md#the-upload-card)
registered, an MCP Apps host shows it for this call.

`{ purpose, sourceUrl }` and `{ purpose, file: { download_url, file_id } }` have the
server fetch one file and run both steps in one call. `file` is the tool's
`openai/fileParams` argument, so a host that hands the tool a chat attachment
passes its download URL. Either takes a purpose with one variant slot. The fetch
accepts only `https` on the default port, without credentials, to a public host:
IPv6 literals, private, loopback, link-local, shared, reserved and multicast
IPv4 addresses, single-label names and names such as `localhost`, `*.local` and
`*.internal` are `MEDIA_SOURCE_REJECTED`, as is each redirect target (at most
three). The body is capped at the purpose's byte cap
(`MEDIA_VARIANT_SIZE_EXCEEDED`). A PNG, JPEG, GIF, WebP or AVIF image is typed
by its bytes; any other file by the response Content-Type without its parameters,
which must be a valid type the purpose takes (`MEDIA_MIME_REJECTED`) and passes
the same [safe-delivery](../cloudflare/media-r2.md#safe-delivery) checks as an upload.
The request asks for `image/*` when the purpose takes only images, else `*/*`; an unreachable source is `MEDIA_SOURCE_FAILED` and a
storage PUT failure `MEDIA_STORAGE_FAILED`. Names are checked, not resolved:
Workers cannot reach private addresses, and on another runtime restrict the
server's egress to the public internet. File content is never accepted as base64.

The 0.1 names `get_media_upload_policy`, `create_media_upload`,
`commit_media_upload`, `list_media_assets`, `get_media_asset`,
`update_media_asset` and `delete_media_asset` still work in 0.2, after the four,
with descriptions marked deprecated; they are removed in 0.3.

Generation always emits a `Handlers` type (empty when no Procedure uses `handler: { ref }`), so every app wires the
same way: `const handlers: Handlers = {...}`, then `store(db, caller, { handlers })`, `adminBindings({ handlers })`,
`rest({ ...options, handlers })`, `mcp({ ...options, handlers })` and `webmcpRoutes(catalogue, tools, handlers)`.
Type extra hand-written tools as `Tool<Handle, Handlers>` with the generated `Handlers` before combining them with
the generated `tools`. Handler-less apps may still omit `{ handlers }` at `store()` and `adminBindings()`.
