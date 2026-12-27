# Trigger

`Trigger.spec` has three mutually exclusive shapes: a **transport Trigger** (`source` `http` or `mcp` + `target`, binding HTTP or MCP to a Procedure, or HTTP GET to a public View), a **scheduled Trigger** (`source: { kind: schedule, cron }` + `target: { procedure, input? }`, compiling a host-agnostic `generated/schedules.ts` runner and `describe.schedules`; see [Scheduled Triggers](#scheduled-triggers)), and a **database-event Trigger** (`on` + optional `when` + `insert`, compiling a native `AFTER -> INSERT` trigger in `generated/schema.sql`; see [Database-event Triggers](#database-event-triggers)). Mixing keys from the `source`/`target` and `on`/`insert` branches is refused (`INVALID_MANIFEST_ENVELOPE`).

Use a database-event Trigger when each change of one Schema must write a row into another in the same transaction,
whichever path made the change (Admin, the Store or a Procedure), such as a history or outbox row. The example below
shows transport Triggers. For [acceptance](../guides/agent-workflow-acceptance.md#check-data-rules-where-they-hold)
and [load testing](../guides/performance.md#triggered-work), follow the effects through to the rows written.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: tickets }
spec:
  title: Tickets
  lifecycle: operational
  schema: { type: object, required: [closed], properties: { closed: { type: boolean } } }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: close-ticket }
spec:
  requires: { auth: { all: [ctx.admin] } }
  input: { type: object, required: [id, version], properties: { id: { type: string }, version: { type: integer } }, additionalProperties: false }
  output: { type: object }
  handler: { sql: 'UPDATE tickets SET closed=true WHERE id=input.id AND version=input.version RETURNING id,closed' }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: close-ticket-http }
spec:
  source: { kind: http, method: POST, path: '/api/tickets/{id}/close' }
  target: { procedure: close-ticket }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: close-ticket-mcp }
spec:
  source: { kind: mcp, surface: admin }
  target: { procedure: close-ticket }
---
apiVersion: cms.mantle.aotter.net/v2
kind: View
metadata: { name: ticket-detail }
spec:
  surface: public
  requires: { auth: { all: [ctx.admin] } }
  input: { type: object, required: [id], properties: { id: { type: string } } }
  sql: 'SELECT id, closed FROM tickets WHERE id = input.id ORDER BY id'
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: ticket-detail-get }
spec:
  source: { kind: http, method: GET, path: '/api/tickets/{id}' }
  target: { view: ticket-detail }
```

For a transport Trigger, `spec.target` names exactly one of a declared Procedure (`procedure`) or a public View (`view`, see [GET Triggers for a View](#get-triggers-for-a-view)). For a Procedure, `http` sources use POST/PUT/PATCH/DELETE and an `/api/` path. Path parameters bind to corresponding declared input fields and override JSON-body values. The generated REST module retains the Procedure's authorization and validates boundary input.

A path parameter is a whole `{name}` segment. Other segments are literal and may not start with `:` or contain braces, since [describe](describe.md) writes `{name}` as `:name` (`TRIGGER_PATH_INVALID`). Two Triggers with the same method and the same path apart from parameter names are refused (`TRIGGER_PATH_COLLISION`).

### Route precedence

When several http Triggers with the same method match a request, the generated router picks the most specific one, independent of manifest order:

1. fewer `{name}` parameters first;
2. then, comparing segments from the left, a literal segment before a parameter;
3. then the path text.

So `POST /api/items/export` wins over `POST /api/items/{id}`, and for `/api/items/latest` the route `POST /api/items/{id}` wins over `POST /api/{kind}/latest`; likewise `GET /api/orders/latest` wins over `GET /api/orders/{id}`. A public View's `GET /api/views/<name>` route comes before every Trigger, and no GET Trigger can match a path under `/api/views/`. Gateways resolve the same order from [`matchTarget`](describe.md#matching-a-request-to-its-target).

### GET Triggers for a View

A Trigger with `target: { view: <name> }` gives a public View a second, resource-shaped route, such as `GET /api/tickets/{id}` above, beside its generated `GET /api/views/<name>` (ADR-0047). It reuses the View's generated input reader, paging, `requires`, scope and `restrict`, and answers `{ rows, nextCursor? }` like the View route.

- The source is `{ kind: http, method: GET }`; any other method or an `mcp` source is `INVALID_MANIFEST_ENVELOPE` at `/spec/source`. A View's MCP exposure still comes from its `surface`. Declaring both `procedure` and `view` is `INVALID_MANIFEST_ENVELOPE` at `/spec/target`.
- The View has `surface: public`. An unknown View is `TRIGGER_TARGET_VIEW_UNKNOWN`; an `admin` or `internal` one is `TRIGGER_TARGET_VIEW_SURFACE`.
- The first segment after `/api/` is a literal other than `views` and `auth`, which Core keeps for generated View routes and Better Auth's default base (`TRIGGER_PATH_RESERVED`). A custom Better Auth `basePath` is not reserved; keep it clear yourself.
- The path has no empty, `.` or `..` segment, no `%` and no trailing `/` (`TRIGGER_PATH_INVALID`).
- Each `{name}` names a top-level input property of type `string`, `integer`, `number` or `boolean` (`null` allowed), at most once (`TRIGGER_PATH_PARAM_INVALID`). Inputs named `limit` or `cursor` stay refused (`VIEW_INPUT_RESERVED_NAME`).

The route is strict where `/api/views/<name>` is lenient. Each of these is 400 `INPUT_VALIDATION_FAILED`, in this order, and none reads data: a path parameter also given in the query string; a query key given twice; a value the View's input rejects (the same messages as the View route); a query key that is neither `limit`, `cursor` nor a declared input; then, as on the View route, `limit` below 1 and a malformed or foreign cursor. Path values are percent-decoded and coerced to their declared type. Paging is the View's: `limit` defaults to `min(50, cap)` and a larger value is clamped, an empty `cursor` is ignored, and a cursor from one of the View's two routes works on the other. The route answers GET only: `HEAD` is 405 with `Allow: GET`.

[Describe](describe.md) lists the Trigger under the View's `triggers` and adds a `rest:GET /api/tickets/:id` target whose variant is `view:ticket-detail`, so gateways pin it like any other route.

An MCP source is `{ kind: mcp, surface: public }` or admin. The selected MCP module exposes the Procedure as a snake-case tool with its description, [tool hints](procedure.md#mcp-tool-hints) and requires checks.

By default, pair every HTTP Trigger with an MCP Trigger so the same operation is reachable by the user's AI. `mantle generate` warns when a Procedure has HTTP exposure but no MCP exposure, suggesting `surface: admin` for an admin-only Procedure and `public` otherwise. With `--admin`, generation also warns if a native operation (`Procedure.spec.admin: true`) lacks an admin MCP Trigger, even with a public tool, and if a Procedure with an admin MCP Trigger does not declare `admin`. These warnings are advisory. An MCP Trigger alone does not register a native operation.

A source is `http`, `mcp`, or `schedule`. A `lifecycle` source fails validation with `INVALID_MANIFEST_ENVELOPE` at `/spec/source/kind`: declare a [database-event Trigger](#database-event-triggers) for a row written with each change, or put other side effects in a `ref` handler. For signed webhooks, verify the original raw Request in the app and call a generated Procedure with validated input; do not route it through a JSON boundary before signature verification.

## Scheduled Triggers

A Trigger with `source: { kind: schedule, cron }` declares a recurring 5-field UTC POSIX cron schedule (`0 = Sunday .. 6 = Saturday`, or `SUN..SAT`; simultaneous day-of-month and weekday restrictions are refused) targeting a SQL Procedure, a `handler.ref` Procedure, or a TTL Schema's generated `<schema>.sweepExpired` Procedure (ADR-0049):

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: login_codes }
spec:
  title: Login codes
  lifecycle: operational
  ttl: { field: expiresAt, expireAfterSeconds: 0 }
  schema:
    type: object
    required: [code, expiresAt]
    properties:
      code: { type: string }
      expiresAt: { type: string, format: date-time }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: sweep-login-codes }
spec:
  source: { kind: schedule, cron: "*/15 * * * *" }
  target:
    procedure: login_codes.sweepExpired
    input: { limit: 500 }
```

- **Targets & authorization:** Scheduled Triggers run as the fixed system caller `{ kind: "system", reason: "schedule:<trigger>" }`. Any target Procedure with a non-empty `requires.auth.all` is refused at link time (`TRIGGER_SCHEDULE_REQUIRES_AUTH`).
- **Static `target.input`:** Optional plain JSON object (defaults to `{}`; refused on `http` and `mcp` Triggers). Validated at compile time against the target Procedure's `spec.input` (`TRIGGER_SCHEDULE_INPUT_INVALID`). For `<schema>.sweepExpired`, `input` strictly permits only `{ limit?: integer 1..500 }` (static `cursor` and `delete` are refused).
- **One tick, one sweep.** The example deletes up to 500 expired rows per invocation. Use [direct TTL maintenance](../guides/native-execution.md#ttl-maintenance) to preview or carry a cursor.
- **Visibility.** `mantle describe` lists `schedules` separately from request targets. Static input appears in the generated code, so keep secrets out of it.

### Run the schedule

On a new Workers + D1 app, `mantle init` wires the schedules present at creation. Test a local tick.
Keep that wiring in sync yourself when adding or changing schedules later.

Save the example as `jobs.yaml`. Add it to your app's generate command and regenerate.
For a standalone D1 Worker with entry `src/worker.ts`, run `mantle generate cloudflare-d1 generated jobs.yaml`.
Generation creates `generated/schedules.ts` only when you declare schedules. The host starts the timer.

```ts
// src/schedule.ts
import { fromCloudflareCron } from "@aotter/mantle/cron";
import { runSchedule } from "../generated/schedules.js";

export async function scheduled(controller: ScheduledController, env: { DB: D1Database }) {
  await runSchedule(env.DB, fromCloudflareCron(controller.cron));
}
```

In the Worker entry import `{ scheduled }` from `"./schedule.js"` and export it alongside `fetch`
(`export default { fetch: fetchService, scheduled }`). The app shell already does this.
Set `"triggers": { "crons": ["*/15 * * * *"] }` in `wrangler.jsonc`. For multiple jobs compare that list
with `crons.map(toCloudflareCron)` from the generated module and `@aotter/mantle/cron`.
Monday 03:00 UTC is `0 3 * * 1` in the manifest and `0 3 * * 2` in Wrangler.

To test the example, bind an empty local D1 database named `jobs` as `DB`. For an existing database,
[write a migration](../guides/migrations.md) first. These commands use a fresh local database.

```sh
wrangler d1 execute jobs --local --file generated/schema.sql
wrangler d1 execute jobs --local --command "INSERT INTO login_codes (id, created_at, code, expiresat) VALUES ('a', 0, 'old', 0), ('b', 0, 'fresh', 4102444800000000)"
wrangler dev --local --test-scheduled --port 8787
```

In another terminal, fire one tick and check the table. Only `fresh` should remain.
A View already hides expired rows before deletion.

```sh
curl -fG --data-urlencode 'cron=*/15 * * * *' http://127.0.0.1:8787/cdn-cgi/local/scheduled
wrangler d1 execute jobs --local --command 'SELECT id, code FROM login_codes'
```

- A [host that dispatches by name](../cloudflare/deploy-and-operate.md#manifest-declared-schedules) calls
  `await runScheduleByName(db, "sweep-login-codes")` from a trusted entry. Never let public request input select a system job.
- If any scheduled Procedure uses `handler.ref`, pass `{ handlers }` with the full set of handlers as the third argument to both runners.
- Both reject unknown names or crons. When a job fails, `runScheduleByName` throws an error with `schedule`, `cause` and the original `code` if present.
  `runSchedule` runs all matches sequentially in Trigger name order, then throws an `AggregateError` on failure.
  Inspect each entry of `error.errors` for its code. Jobs commit independently. Reconcile `OUTCOME_UNKNOWN` before retrying.

## Input rules

The admin MCP tool below lists `reason` and `closed` without the rules, and its
description ends "'reason' is required when 'closed' is false."; a call with
`closed: false` and no `reason` fails with `INPUT_VALIDATION_FAILED` at
`procedures/set-ticket/input/reason` (the error path is
`procedures/<name>/input/<field>`). See [surface contracts](surface.md) for the
supported rules.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: set-ticket }
spec:
  description: Open or close a ticket.
  input:
    type: object
    required: [id, closed]
    properties: { id: { type: string }, closed: { type: boolean }, reason: { type: string, maxLength: 200 } }
    additionalProperties: false
    if: { properties: { closed: { const: false } }, required: [closed] }
    then: { required: [reason] }
  output: { type: object }
  handler: { sql: 'UPDATE tickets SET closed=input.closed WHERE id=input.id RETURNING id,closed' }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: set-ticket-mcp }
spec:
  source: { kind: mcp, surface: admin }
  target: { procedure: set-ticket }
```

See [surfaces](surface.md) for mounted paths, error mapping and origin checks.

## Database-event Triggers

A Trigger with `on`, optional `when`, and `insert` compiles to a native `AFTER` database trigger (SQLite/D1 `CREATE TRIGGER` and PostgreSQL `SECURITY INVOKER` `SET search_path = ''` PL/pgSQL function + trigger) that inserts one row into another declared `operational` Schema in the same transaction (ADR-0048). Use it for multi-writer audit ledgers and claim-check transactional outbox rows that must hold across Admin edits, Store writes, and SQL Procedures.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: equipment }
spec:
  title: Equipment
  lifecycle: operational
  schema:
    type: object
    additionalProperties: false
    required: [name, stock]
    properties:
      name: { type: string }
      stock: { type: integer, minimum: 0 }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: stock_ledger }
spec:
  title: Stock ledger
  lifecycle: operational
  schema:
    type: object
    additionalProperties: false
    required: [equipmentId, prevStock, nextStock, delta, sourceVersion]
    properties:
      equipmentId: { type: string, x-mantle-ref: equipment }
      prevStock: { type: integer }
      nextStock: { type: integer }
      delta: { type: integer }
      sourceVersion: { type: integer }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: record-stock-ledger }
spec:
  on:
    schema: equipment
    events: [update]
    of: [stock]
  when: "OLD.stock IS DISTINCT FROM NEW.stock"
  insert:
    schema: stock_ledger
    values:
      equipmentId: NEW.id
      prevStock: OLD.stock
      nextStock: NEW.stock
      delta: "NEW.stock - OLD.stock"
      sourceVersion: NEW.version
```

To check the ledger, apply the generated DDL to an empty database, insert equipment with stock 10, then
update stock to 8. Expect one ledger row with `prevStock = 10`, `nextStock = 8` and `delta = -2`.
Setting stock to 8 again leaves the ledger unchanged. A rejected insert into the ledger rolls back the stock update.

- **Events and columns.** `on.events` is a non-empty list of distinct events from `insert`, `update`, `delete`. `on.of` is allowed only when `on.events` is `[update]`; pair it with `OLD.<col> IS DISTINCT FROM NEW.<col>` in `when` to skip no-op writes. `OLD.*` is refused whenever `insert` is in `events`; `NEW.*` is refused whenever `delete` is in `events`.
- **Optional `when`.** Must be a statically boolean expression over `OLD`/`NEW` columns. Evaluating to `FALSE` or `NULL` skips the insert (`(<when>) IS TRUE`).
- **Target constraints (single-hop `AFTER -> INSERT` only).** `insert.schema` must be a declared `operational` Schema distinct from `on.schema`, and may not itself be `on.schema` of another database-event Trigger (`TRIGGER_DB_MULTI_HOP`). Every `required` property of `insert.schema` must be supplied in `insert.values`, and non-nullable `required` properties require a non-null expression (wrap nullable source columns in `COALESCE(..., <fallback>)`). Direct scalar literals in `insert.values` are validated at compile time against the target property's `enum`, `const`, and string-`const` `oneOf` option lists (`enumOptions`) to catch typos; other JSON Schema keywords and compound/dynamic expressions bypass Store JSON Schema validation at runtime, so declare DB-level invariants on `insert.schema` via `spec.checks`. The compiler fills `id`, `created_at`, `updated_at`, `version` (`1`), and `author_id` (`NULL`); supplying them or `_rid` in `insert.values` is refused. Because trigger `created_at`/`updated_at` use the database clock (`unixepoch('subsec')` / `statement_timestamp()`) while Store writes bind request-side `Date.now()`, correlate ledger/outbox rows by `entityId` + `entityVersion` rather than comparing timestamps for equality.
- **Scope and references.** `insert.schema` must be unscoped, or declare the exact same scope (`owner` and/or `userField` terms) as `on.schema` and project the source scope column directly (`NEW.<scopeCol>`, or `OLD.<scopeCol>` on delete). **Cross-partition note:** writing from a scoped `on.schema` into an unscoped `insert.schema` merges rows from every owner or user-field partition within the same D1 database or PostgreSQL schema (hosted tenants in separate databases or PostgreSQL schemas keep physical isolation under ADR-0037). `surface: admin` / `internal` controls route/tool exposure; row-level isolation comes from declaring the matching scope on `insert.schema` or explicit View `restrict` predicates. `x-mantle-ref` columns on `insert.schema` are permitted only when referencing `on.schema` via `NEW.<field>` / `OLD.<field>` or when both Schemas are unscoped.
- **No transport exposure.** Database-event Triggers do not create REST routes or MCP tools. In [describe](describe.md), they appear under top-level structural `dbTriggers` metadata (no raw SQL) and update only the `targetHash` of writer targets that mutate `on.schema` (read-only Views keep their existing hash).
- **Outbox draining & counters.** Delivery of outbox rows remains application-owned via `scheduled()` or platform queues. Denormalized parent-row counters (`AFTER -> UPDATE`) stay out of Core ([what Core does not do](../concepts/core-boundary.md)).
