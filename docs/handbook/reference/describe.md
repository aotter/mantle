# Describe

`mantle describe <target> <manifest>...` compiles manifests and prints JSON.
An explicit target is required; use the generation target because hashes
include the dialect. The command writes no project files. `--diff <old.json>` prints a JSON
array of changes against a saved report.

This command's output is the supported way to get a description outside the
CLI. Run it in Node.js or Bun, for example in a deploy step, from the
committed manifests, and give the saved JSON to whatever needs it. A Worker
cannot compile manifests that contain SQL, because the SQL parser's WASM needs
the whole isolate memory (ADR-0034); do not import compiler files from `dist`.

```sh
mantle describe cloudflare-d1 manifests/*.yaml > describe.json
```

`@aotter/mantle/describe` exports `matchTarget`, `matchVariant` and the `AppDescription`,
`DescribeTarget` and `TargetRequest` types; `AppDescription` is the contract.
It loads no compiler, SQL parser or Node API.

The schemaVersion 1 report contains:

- `manifestCounts` gives the number of compiled `schemas`, `views`, `procedures`
  and `triggers` across the application. Each Trigger counts once, including
  database events and schedules. These totals are independent of what a caller
  can see. Older reports omit the field, so treat missing totals as unknown.
  Counts do not affect target hashes or `--diff`.
- `access`: `plan.access.userFields`, mapping every user field, inferred from a
  `scope` or `restrict` or [declared](authorization.md#declared-user-fields) by a
  `UserField`, to its type, multiplicity and optional enum, and a declaration's
  `description`.
- `targets`: MCP Tool-shaped objects with `name`, `title`, `description`,
  `inputSchema`, `annotations` and `_meta`. View and Procedure names follow
  MCP naming. Route inputs are plain objects with a name selector for known
  dispatcher variants; their `variants` retain the selected input schemas.
  Like `title` and `description`, localized `title` and `description`
  keywords inside these input schemas are resolved to English (else the first
  locale), so a host can list a target as an MCP tool unchanged; `targetHash`
  still covers every locale. A label-only edit in another locale therefore
  shows in `diffApp` as `{ field: "behavior", direction: "changed" }`, without
  before and after values.
- `transitionChecks` and `dbTriggers` (omitted when none are declared):
  structural metadata only (no raw SQL) listing each Schema's named
  [transition checks](schema.md#transition-checks) and each [database-event Trigger](trigger.md#database-event-triggers)'s
  source Schema, events, optional `of` columns, `hasWhen` flag, and target Schema/columns (ADR-0048).
- `schedules` (omitted when none are declared): maps each [scheduled Trigger](trigger.md#scheduled-triggers)
  name to `{ cron, procedure, hasInput, inputHash? }` (normalized 5-field UTC POSIX cron, target Procedure or
  `<schema>.sweepExpired`, whether static `target.input` was supplied, and the SHA-256 hex digest `inputHash`
  of canonical static input when present; static input literals are never emitted). `diffApp` reports
  additions under `id: "schedule:<name>"` as `widened`, removals as `narrowed`, and field edits
  (`cron`, `procedure`, `hasInput`, `inputHash`) as `changed`. Schedules never enter `targets` or
  `targetHash` (ADR-0049).
- `erasure` (omitted until every Schema declares [`erasure`](schema.md#erasure) and covers its references): `{ contract:
  1, planHash, schemas: [{ schema, action, columns, anonymize?, reason?, follow?, ignore? }] }`, ordered by Schema name.
  `columns` names the columns that hold the subject (the scope owner column, if any, and `author_id`); `anonymize` lists
  storage columns. Each `follow` entry is `{ field, schema, column, partition? }`: this Schema's `field` holds `column`
  of a `schema` row, and `partition` lists the `[parent, child]` scope columns that must match. Each `ignore` entry is
  the same edge with its `reason`: `{ field, schema, column, partition?, reason }`. `planHash`
  is what a host pins in the [host erasure contract](../guides/account-erasure.md#host-erasure-contract); `diffApp`
  reports a change to it as `{ id: "erasure", field: "planHash" }`. It never enters `targets` or `targetHash`.

Each target’s `_meta` contains:

- The tool's own metadata, including `openai/fileParams` for attachment inputs on `upload_media`.
  Describe's reserved access fields below take precedence. Built-in media tools use their real tool titles and descriptions.

- `id`: `view:<name>`, `procedure:<name>`, `rest:<METHOD> <path>` or
  `admin:<METHOD> <path template>`. Parameters use `:name`; Admin paths are
  relative to the API base. Publishing ids use `procedure:<schema>.<verb>`;
  media tool ids use `admin:tool:<name>`. A [GET Trigger](trigger.md#get-triggers-for-a-view)
  on a View adds a `rest:GET <path>` target, such as `rest:GET /api/orders/:id`,
  whose one variant is `view:<name>`.
- `targetHash`: a hash of behavior, inputs, requirements, restrictions,
  related Schema definitions, surfaces and Triggers. Adding, removing or moving
  a GET Trigger changes the pin of every target that lists it in `triggers`:
  `view:<name>`, the built-in `rest:GET /api/views/<name>`, Admin's `admin:GET /developer/views/:name` and its own `rest:GET` target, as an http Trigger changes its Procedure's and Admin's operation pins.
  Optional lowering caches do not affect it. Ref registration keys are
  included; application-owned handler implementations are not.
  `admin:GET /developer-console`'s pin is constant on purpose: the route always
  returns the owner the app's snapshot, so a change to the app changes what it
  returns, not what it does. Schema `transitionChecks` and outgoing
  database-event Triggers affect only writer targets that can mutate that
  Schema; read-only Views keep their existing `targetHash`.
- `scope` and `restrict`: per-Schema owner and user-field terms. Owner terms
  use `owner`; user-field terms name their `column`, `field` and `type`. A
  restrict's OR-clauses are listed under `or`, each a list of such terms of
  which one must hold; the single terms stay in `owner` and `terms`. A bare
  boolean term (`auth.user('allStores')`) appears in its clause as `{ field }`,
  and its field under `access` with type `boolean`.
- `readOnly`: true only when all reachable statements are reads. Ref handlers
  and routes without known dependencies are false.
- `trustedOnly`, `opaque`, `unscopedReads`: trusted-only execution, ref-handler
  opacity and reads of Schemas without row scope. Opaque code conservatively
  includes every Schema available to its Store.
- `nativeDatabase`: whether the Procedure declares `spec.db: native`; routes summarize their variants. A warning-phase deployment can report false and still provide a native handle. Ref calls through `store.procedures` are not statically summarized.
- `surfaces` and `triggers`: every declared exposure and each Trigger’s id
  and source, including a View's GET Triggers. Views include `admin` for
  developer previews.
- `requires`: conjunctive predicates in `all`.
  Admin-only targets include the admin gate.
- `variants`: each selectable target’s id, input schema, requirements, flags
  and row policies. Route restrictions contain terms common to all variants.

Descriptions contain no SQL or rows. They describe declarations; application
router additions and optional module mounting remain application-owned.

## Matching a request to its target

`matchTarget(describe, request)` from `@aotter/mantle/describe` returns the
`_meta` of the target that the generated routers select for a request, or
`null` when they serve none. It reads only the JSON this command prints: it
imports no application, opens no database and makes no network call, so a
gateway can compute `props.mantle.target` and `targetHash` before forwarding.

A gateway can keep a trimmed description. The matcher reads the target's
`name`, `_meta.id`, `_meta.surfaces`, and `_meta.variants[0]?.id`, and preserves
the caller's metadata type on return. Without surfaces a target has no MCP
endpoint, and a REST target without variants has no implicit `HEAD` match.

```ts
import { matchTarget, type AppDescription } from "@aotter/mantle/describe";
import saved from "./describe.json";
const describe = saved as AppDescription, url = new URL(request.url);
matchTarget(describe, { surface: "rest", method: request.method, path: url.pathname });   // rest:GET /api/views/orders
matchTarget(describe, { surface: "admin", method: request.method, path: url.pathname });  // admin:GET /entries/:id
matchTarget(describe, { surface: "mcp", tool: params.name, path: url.pathname });         // view:orders, admin:tool:<name>
```

The matcher compiles describe ids with the routers' own pattern grammar and
precedence, and a conformance test checks it against the generated REST, MCP
and Admin routers for every route of the example apps:

- Paths are the URL pathname. Each segment is percent-decoded and re-encoded,
  so `/api/views/%6Frders` matches `/api/views/orders`; a malformed escape
  matches nothing. One trailing slash is optional. Repeated slashes and a
  different letter case do not match.
- Methods are compared as `Request.method` reports them. `HEAD` selects a
  public View's `GET /api/views/<name>` route; a View's GET Trigger route,
  Admin and Procedure routes do not serve `HEAD`.
- REST precedence is the generated router's order (see
  [http Triggers](trigger.md#route-precedence)). Admin precedence is Admin's
  declared route order, so `/entries/export` wins over `/entries/:id`.
- Admin paths start with `/admin/api`, where Admin mounts its API. Admin ids
  are relative to it.
- MCP matches the `tools/call` name. Pass the `/mcp` or `/mcp/admin` path to
  limit the match to that endpoint's tools. Without a path, a name that the two
  endpoints map to different targets matches nothing.

Upgrade the gateway's `@aotter/mantle/describe` together with Core before an
application declares GET Triggers. An older matcher matches `HEAD`
on a GET Trigger's path to its target, while Core answers that request 405; it
fails closed, since Core serves no data for it.

A host rule keyed on a request (for example "these targets need a step-up")
must key on the target `matchTarget` returns, or apply the same normalisation
itself. A rule on the raw pathname can be bypassed by an equivalent spelling
such as `/api/views/%6Frders` or a trailing slash.

Media tools (`admin:tool:<name>`) and the optional Admin developer and
statistics routes match even when the application does not mount them; the
application then answers `NOT_FOUND`. Routes and tools the application adds
itself, including Admin `routes` it passes to `admin()`, are not in describe and
return `null`. Web and site pages (pinned by `view:<name>`) and auth routes are
outside `matchTarget`.

### The named variant of an Admin route

`matchVariant(describe, request)` returns `{ target, variant }`, or `null` where
`matchTarget` returns `null`. `target` is the object `matchTarget` returns for
the same request. `variant` is the target the Admin router dispatches the
request to on its per-name routes, and asks `authorize` about:

| Route | `variant.id` |
|---|---|
| `admin:GET /views/:name`, `admin:GET /views/:name/export` | `view:<name>` |
| `admin:POST /operations/:name` | `procedure:<name>` |
| `admin:POST /webmcp/:tool` | the tool's target: `view:<name>` or `procedure:<name>` (publishing `procedure:<schema>.<verb>`; a media tool, mounted by a host, `procedure:<tool>`) |

The id is always a `view:` or `procedure:` id, never the path segment: on
`/webmcp/:tool` the segment is the tool name (`regional_orders`), and the
variant is `view:regional-orders`. A media tool's `procedure:<tool>` (such as
`procedure:upload_media`) is the name the router authorizes it under, not a
describe target; its describe target stays `admin:tool:<tool>`. Where a declared
View or Procedure and a media tool list the same tool name, the declared one is
the variant, as the router dispatches it. The matcher reads the segment from the
canonical path, so `/admin/api/views/%6Frders` names `view:orders`, and looks it
up among the route's `inputSchema.anyOf` consts, which list the variants in
`_meta.variants` order. A name no variant answers to (an unknown name, a name of
another route kind, a segment that stays encoded such as `a%20b`, a dot segment)
has a `null` variant.
Every other route has a `null` variant: `/entries`, `/entries/:id`, `/view-batch`,
`/collections/:name/statistics`, `/bootstrap` and the rest, the REST and MCP
surfaces, and `admin:GET /developer/views/:name`, which runs a named View but
whose variants list every View conservatively. A `null` variant does not mean
there is nothing to authorize: the gateway decides on `target` and its
`_meta.variants` (for `/developer/views/:name`, a superset of what it can run).
A trimmed description keeps `inputSchema.anyOf` and `_meta.variants` of these
routes to resolve variants.

```ts
import { matchVariant } from "@aotter/mantle/describe";
const matched = matchVariant(describe, { surface: "admin", method: "POST", path: "/admin/api/operations/approve" });
matched?.target.id;    // admin:POST /operations/:name, the target to forward and pin
matched?.variant?.id;  // procedure:approve, what the request runs
```

The host still forwards the generic route's `target` and `targetHash` in
`props.mantle`; the variant is for the gateway's own decision before it
forwards, and admission is unchanged. The Admin conformance test checks, for
every per-name route of the example apps and of an app that mounts the media
tools, that the variant is the target the router asks `authorize` about.

Diff records contain `id`, `field`, `direction` and optional `before`/`after`.
Removing a scope or restrict term widens access; adding one narrows it. A restrict is an AND of
OR-clauses; a single term is a clause of one, so a clause left with one term, which moves from `or`
to the single terms, is compared as the same rule. Each Schema's direction is decided in two steps:

1. Rows. If a clause of the old policy follows from no clause of the new one (a clause follows from
   another whose disjuncts are a subset of its own), rows may be added: `widened`, whatever else
   changed. Adding a disjunct, removing a clause and swapping a term are widenings. Otherwise, if a
   new clause follows from no old one, rows are removed; otherwise the rows are the same.
2. Callers refused before SQL. A user-field term (`IN auth.user(...)`, or a bare boolean
   `auth.user(...)`) refuses a caller holding
   `{ all: true }` for its field (`AUTH_DENIED`) and, under gateway mode, a host that did not
   forward the field (`HOST_CONTRACT`), also inside an OR-clause (where an application caller's
   missing or empty field only makes the term false). When rows are removed, the direction is
   `narrowed`, unless a user-field term of the old policy appears nowhere in the new one: those
   callers are now admitted, so it is `changed`. When the rows are the same, a user-field term that
   disappears makes it `widened`, one that appears `narrowed`, both or neither `changed`.

So dropping the `= auth.uid()` disjunct of `author_id = auth.uid() OR org IN auth.user('ownerOrgIds')`
narrows, and dropping the `org` one is `changed`. Adding `OR auth.user('allStores')` to a clause adds a
disjunct, so it widens. A target's restrict, scope or variants are
`narrowed` only when every Schema's direction is, and `widened` when any is. `changed` does not mean
"no effect": it means neither direction can be stated, and some callers may now reach rows they could
not; review it as you would a widening.
Reading another Schema, dropping requirements, adding surfaces or Triggers,
removing `readOnly` or `trustedOnly`, or enabling `opaque` or `unscopedReads`
widens access. Variants are compared separately. Adding a target widens;
removing one narrows. Every input schema change is `changed`, as are other
behavior changes. Directions describe individual changes, not an overall
proof when several fields change.
