# ADR-0049: Scheduled Triggers and Host-Agnostic Schedule Contract

**Status:** Accepted (issue #2272, PR #2273).

**Date:** 2026-12-11

**Amends:** [ADR-lite #2111](adr-lite-2111-scheduling-is-application-owned.md) (reopens manifest `schedule` Triggers under reopening conditions #2 and #3 with a host-agnostic Core contract), [ADR-0027](0027-scheduled-procedure-triggers.md) (replaces the withdrawn 0.1.5 Cloudflare-only `invokeSchedule` runtime model with a standalone generated module and Control Plane description), [ADR-0001](0001-four-atom-manifest-model.md) (adds `kind: schedule` to `Trigger.spec.source` with optional static `target.input`), and [ADR-0008](0008-structured-diagnostic-shape.md) (adds schedule diagnostic codes in §5).

**Non-goals:** queues or generic host event bags, in-process timers or schedulers, distributed locks or leader election, retries, catch-up/backfill, run-history tables, `enabled` or per-environment manifest toggles, `HostProps v2` or a Core HTTP schedule dispatch protocol, `wrangler.jsonc` `triggers.crons` mutation/checking, `mounts.ts` warnings for `schedules.ts`, or reviving `createMantle()`.

---

## Context

[ADR-lite #2111](adr-lite-2111-scheduling-is-application-owned.md) moved scheduling out of Core in 0.2.0 because standalone Cloudflare Workers already own `wrangler.jsonc` `triggers.crons` and a small `scheduled()` map. ADR-lite #2111 explicitly named the conditions that would reopen manifest-declared schedules:

- **Condition 2:** A host that cannot read platform config and needs declared schedules from the manifest or `mantle describe`.
- **Condition 3:** A second scheduling platform among Mantle's targets whose schedule declaration is not a single application-owned file, making the manifest the only portable source of truth.

Both conditions now hold in production architecture:

1. **Cloudflare Workers for Platforms (WFP / `mantle-home`):** Tenant user Workers deployed inside a Cloudflare Dispatch Namespace cannot register Cloudflare Cron Triggers (`wrangler.jsonc` `triggers.crons` is ignored by dispatch namespace deploys). Mantle Cloud (`mantle-home`) must read the application's declared schedules from `mantle describe` (Control Plane) and run heartbeat scheduling infrastructure, invoking the tenant Worker over a private trusted channel (Data Plane).
2. **Real application workflows across hosts:** Production Mantle applications consistently need scheduled jobs across Cloudflare Workers, WFP (`mantle-home`), Bun/Node, and Kubernetes CronJobs:
   - **TTL maintenance:** periodic `<schema>.sweepExpired` sweeps for schemas declaring `Schema.spec.ttl`.
   - **Timeout state transitions chained with [ADR-0048](0048-database-triggers-and-transition-checks.md):** scheduled SQL Procedures transitioning expired rows (`pending -> cancelled`, `open -> closed`) guarded by `transitionChecks` and audited atomically by `dbTriggers` under `system:schedule:<trigger>`.
   - **Transactional Outbox delivery:** ADR-0048 `dbTriggers` write `outbox_events` inside the write transaction; a scheduled `handler.ref` Procedure dispatches pending rows to external services.
   - **Periodic rollups (`*_stats`):** scheduled SQL Procedures computing pre-aggregated stats tables instead of denormalized parent-row counters.
   - **Scheduled notifications and operational status transitions** (custom SQL or `handler.ref` Procedures, distinct from per-row publishing transitions `<schema>.publish` / `<schema>.archive`).

The architectural boundary remains strict: **hosts and coding agents know what each host looks like; Core holds only the closed manifest contract, compile-time checks, Control Plane description, and generated Data Plane entrypoints.**

---

## Decision

### 1. Manifest Grammar (`Trigger.spec.source.kind: schedule`)

A `kind: Trigger` document may declare a scheduled trigger alongside `http`, `mcp`, and database-event (`on` / `insert`) triggers:

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: login_codes }
spec:
  title: Login codes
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
metadata:
  name: sweep-login-codes
spec:
  source:
    kind: schedule
    cron: "*/15 * * * *"
  target:
    procedure: login_codes.sweepExpired
    input:
      limit: 500
```

Rules:

- `spec.source`: `{ kind: "schedule", cron: string }`. Closed keys — no `enabled`, no timezone, no host name, and no per-environment fields.
- `cron` is a **5-field UTC POSIX cron expression** (`minute hour day-of-month month weekday`, weekday `0 = Sunday .. 6 = Saturday` or `SUN..SAT`). Validated and normalized (ASCII spaces/tabs collapsed, month and weekday names uppercased) by the same parser as `toCloudflareCron` (`@aotter/mantle/cron`), including refusing control characters and non-ASCII whitespace, leading zeroes on multi-digit numbers, backward ranges, invalid or overflowing steps, weekday `7`, and simultaneous day-of-month and weekday restrictions.
- `spec.target`: `{ procedure: string, input?: Record<string, unknown> }`.
  - `target.view` is not permitted on a `schedule` Trigger.
  - `target.input` is allowed **only** on `schedule` Triggers (never on `http` or `mcp` Triggers). When omitted, it defaults to `{}`. It must be a plain JSON object containing finite JSON values with no NUL (`\0`) or unpaired UTF-16 surrogates.
- **Permitted targets:**
  1. **SQL Procedure** (`handler.sql` or `handler.steps`).
  2. **`handler.ref` Procedure** (`handler.ref`). External dependencies remain application-owned closures in `Handlers`; `HandlerContext` is unchanged (no `ctx.schedule` or `scheduledTime` injection). Jobs that require `scheduledTime` or dynamic runtime inputs remain application-owned code calling generated Procedures directly.
  3. **TTL maintenance Procedure (`<schema>.sweepExpired`)** where `<schema>` is a declared Schema with `spec.ttl`. Because `emitTtl` generates `<schema>.sweepExpired` outside `plan.procedures`, the linker resolves this reserved name explicitly.
- **Static `input` validation:**
  - For `<schema>.sweepExpired`, `target.input` (default `{}`) strictly permits **only** `{ limit?: integer }` where `1 <= limit <= 500`. Static `cursor` and `delete` are explicitly refused at compile time (a static `cursor` would permanently skip older expired rows; static `delete: false` would silently dry-run forever). Each tick executes a single bounded sweep with no cursor loop.
  - For declared Procedures, `target.input` (default `{}`) is validated at compile/link time against `Procedure.spec.input` using the same JSON Schema validation semantics as generated boundary validators.
- **Authorization and Caller:**
  - A scheduled Procedure runs with a fixed system caller `{ kind: "system", reason: "schedule:<trigger>" }`.
  - Linker refuses any target Procedure whose `requires.auth.all` is non-empty, because a system caller never satisfies user, admin, or bearer auth predicates (`TRIGGER_SCHEDULE_REQUIRES_AUTH`).

### 2. Plan Isolation and Zero Churn

Scheduled triggers are compiled into **`plan.schedules`** (`Readonly<Record<string, PlanSchedule>>`), omitted when none are declared. They are **never** placed in `plan.triggers`, `access-targets.ts`, or `targetHash`:

- Changing a cron expression or adding a schedule never invalidates HTTP/MCP gateway `targetHash` pins (`packages/mantle/src/domain/describe/target-hash.ts`).
- A Procedure invoked only by a schedule never enters `targets.ts` as an `http` / `rest` exposure (`packages/mantle/src/domain/describe/targets.ts`).
- Applications declaring no `schedule` Triggers produce **byte-identical** `describe` reports, `access-targets.ts`, generated TypeScript/SQL files, and Developer Console snapshots.

### 3. Generated Data Plane (`generated/schedules.ts`) and `@aotter/mantle/cron`

`generated/schedules.ts` is emitted **only when `plan.schedules` is non-empty**. It contains pure data and pure functions with zero import-time side effects (ADR-0045):

```ts
export const schedules = [
  { name: "close-stale-carts", cron: "0 3 * * 1", procedure: "close-stale-carts" },
  { name: "sweep-login-codes", cron: "*/15 * * * *", procedure: "login_codes.sweepExpired" },
] as const;

export type ScheduleName = (typeof schedules)[number]["name"];
export type ScheduleCron = (typeof schedules)[number]["cron"];
export const crons: readonly ScheduleCron[] = ["*/15 * * * *", "0 3 * * 1"];
```

Entries in `schedules` are sorted lexicographically by trigger `name`; `crons` is deduplicated and sorted lexicographically.

**Execution entrypoints:**

- **When no scheduled target is a `handler.ref` Procedure** (two parameters):
  - `export async function runScheduleByName(db: Database, name: string): Promise<void>`
  - `export async function runSchedule(db: Database, cron: string): Promise<void>`
- **When at least one scheduled target is a `handler.ref` Procedure** (required third parameter matching `store()` and `rest()`):
  - `export async function runScheduleByName<const H extends Handlers>(db: Database, name: string, options: { readonly handlers: H & Record<Exclude<keyof H, keyof Handlers>, never> }): Promise<void>`
  - `export async function runSchedule<const H extends Handlers>(db: Database, cron: string, options: { readonly handlers: H & Record<Exclude<keyof H, keyof Handlers>, never> }): Promise<void>`
  - Full `Handlers` is required because a `ref` handler may invoke other `ref` Procedures via `ctx.store.procedures`. The `options` object is explicitly restricted to `handlers` only.

**Runtime and error contract (no silent failures, preserves `OUTCOME_UNKNOWN`):**

- Both functions return `Promise<void>` and **always reject** on unknown `name`/`cron` or execution failure so native hosts (such as Cloudflare `scheduled()`) never record a silent success.
- **`runScheduleByName(db, name, ...)`:**
  - Unknown `name` rejects with an `Error` naming the unknown schedule.
  - Invokes the target with `caller = { kind: "system", reason: "schedule:<name>" }` and the compiled static input (converted with boundary `input(...)` when the target Procedure has JSON-bound parameters).
  - On failure, rejects with an `Error` whose message includes `<name>`, with `cause` set to the original error, `schedule` set to `<name>`, and `code` (string or number) copied directly onto the outer error when present on the cause (preserving stable codes such as `OUTCOME_UNKNOWN` so hosts like `mantle-home` can reconcile before deciding whether to retry).
- **`runSchedule(db, cron, ...)`:**
  - Expects a **POSIX UTC cron** string (refuses control characters / non-ASCII whitespace, normalizes ASCII spaces/tabs and month/weekday name case before lookup; never guesses Cloudflare weekday numbering). Unknown `cron` rejects with an `Error`.
  - Runs every schedule matching `cron` **sequentially in lexicographical trigger-name order**, catching and continuing past individual failures so one failing job does not starve sibling jobs and concurrent multi-statement Procedures cannot interleave on a single-connection database handle.
  - If one or more jobs reject, rejects with `AggregateError(errors, message)` naming the cron and failed trigger names in execution order; each element of `errors` is the wrapped per-schedule error carrying `schedule`, copied outer `code` (if present), and `cause`.
- **`@aotter/mantle/cron`:**
  - Exports `fromCloudflareCron(cron: string): string` paired with `toCloudflareCron(cron: string): string`.
  - `fromCloudflareCron` validates 5-field Cloudflare UTC cron (`1 = Sunday .. 7 = Saturday` or `SUN..SAT`, refusing weekday `0`, weekday `>7`, and simultaneous day-of-month/weekday restrictions) and maps numeric weekdays `1..7` to POSIX `0..6` so `fromCloudflareCron(toCloudflareCron(c)) === normalizePosixCron(c)`.

### 4. Control Plane (`describe`, `diffApp`, Developer Console)

- **`describe` (`schemaVersion: 1`):** adds optional top-level `schedules` (omitted when no schedules exist):
  ```ts
  export interface DescribedSchedule {
    readonly cron: string;
    readonly procedure: string;
    readonly hasInput: boolean;
    readonly inputHash?: string;
  }
  // on AppDescription:
  schedules?: Readonly<Record<string, DescribedSchedule>>;
  ```
  Actual static `input` values are omitted from `describe` (paralleling `dbTriggers.hasWhen`) so literals never leak into control-plane metadata; when `hasInput` is `true`, `inputHash` carries the SHA-256 hex digest of `canonical(input)` so control planes and `diffApp` detect static parameter changes without exposing values.
- **`diffApp`:** emits changes with `id: "schedule:<name>"`:
  - Added schedule: `{ id: "schedule:<name>", field: "schedule", direction: "widened", after }` (introduces a new automatic `system`-caller execution path).
  - Removed schedule: `{ id: "schedule:<name>", field: "schedule", direction: "narrowed", before }`.
  - Modified schedule: per-field `{ id: "schedule:<name>", field: "cron" | "procedure" | "hasInput" | "inputHash", direction: "changed", before, after }`.
- **Developer Console:** Wiring Inspector reads `plan.schedules`, showing each scheduled Trigger with `source: { kind: "schedule", cron }`, `audience: "system"`, and a `trigger-target` edge to `Procedure:<procedure>` (or `Schema:<schema>` for `<schema>.sweepExpired`).

### 5. Diagnostic Codes

| Code | Stage | Meaning |
| --- | --- | --- |
| `INVALID_MANIFEST_ENVELOPE` | Parse | Malformed `source.cron` (non-string, empty, invalid POSIX cron), invalid `target.input` (non-object, non-finite, NUL/unpaired surrogate, or `target.input` on non-schedule Trigger), or `target.view` on a schedule Trigger. |
| `TRIGGER_TARGET_PROCEDURE_UNKNOWN` | Link | Target Procedure (or `<schema>.sweepExpired` for a Schema with `spec.ttl`) does not exist. |
| `TRIGGER_SCHEDULE_REQUIRES_AUTH` | Link | Target Procedure declares non-empty `requires.auth.all` and cannot run under a `system` caller. |
| `TRIGGER_SCHEDULE_INPUT_INVALID` | Link / Generate | Static `target.input` (or default `{}`) violates the target Procedure's input schema or `<schema>.sweepExpired`'s `{ limit?: 1..500 }` contract. |

### 6. Host Integration & Core Boundaries

Core deliberately does **not** touch `HostProps v1` (`host-caller.ts`), `wrangler.ts` (`triggers.crons`), or `mounts.ts` (`SURFACES`):

- **`mantle-home` (Cloudflare Workers for Platforms):** Control plane reads `describe.schedules` on each deploy and performs desired-state reconciliation for its heartbeat scheduler. Data plane invokes the tenant Worker over a private trusted channel (default `WorkerEntrypoint` RPC, or `DISPATCHER.get(script, { props }).fetch(...)` with Cloud-owned trusted `ctx.props`, never HTTP headers/URL/query) and calls `runScheduleByName(db, name, ...)`.
- **Standalone Cloudflare Workers:** Application exports `scheduled(controller, env)` calling `runSchedule(env.DB, fromCloudflareCron(controller.cron), ...)`. CI verifies `wrangler.jsonc` `triggers.crons` against `crons.map(toCloudflareCron)` and runs an entry smoke test invoking `scheduled()`.
- **Bun / Node / Docker:** Application iterates `schedules` to register each job with its chosen in-process scheduler and verifies wiring in a startup/entry test.
- **Kubernetes CronJobs:** Deployment layer renders CronJobs from `mantle describe` `schedules`, each invoking `runScheduleByName(db, name, ...)`.

---

## Consequences

- Manifest graphs become the single portable source of truth for scheduled work across WFP (`mantle-home`), standalone Cloudflare Workers, Bun/Node, and Kubernetes without coupling Core to any host's config format or scheduler infrastructure.
- `dbTriggers` + `transitionChecks` (ADR-0048) and `schedule` Triggers compose end to end: scheduled Procedures drive timeout transitions and outbox delivery while keeping audit trails and `describe` / Developer Console graphs complete.
- Zero runtime overhead or diff churn for applications without scheduled Triggers.
