# ADR-0048: Named UPDATE transition checks and database-event Triggers (`AFTER -> INSERT`)

**Status:** Proposed (issue #2259; pending spike verification on `bun-sqlite`, `cloudflare-d1`, `bun-postgres`, and `cloudflare-postgres`).

**Date:** 2026-12-08

**Amends (upon acceptance):** ADR-0001 (adds a closed database-event branch to `kind: Trigger` alongside the transport branch), ADR-0008 (new diagnostic codes for transition checks and database triggers), ADR-0035 / ADR-0037 (PostgreSQL `CREATE FUNCTION` / `CREATE TRIGGER` lowering rules and hosted `search_path` / `SECURITY INVOKER` rules), and ADR-0046 (writer-scoped `describe` / `targetHash` inclusion for DB constraints and write edges).

**Non-goal:** application-layer scheduling (ADR-lite #2111), runtime before/after JS hooks (ADR-0041), inlining `Procedure` handlers into DB triggers, `BEFORE` mutation of `NEW.*`, or denormalized parent-row counters (`AFTER -> UPDATE`).

---

## Context

After 0.2.0 moved scheduling to application-owned `scheduled()` (ADR-lite #2111) and lifecycle hooks to application `ref` handlers (ADR-0041), `Trigger.spec.source.kind` narrowed to `http` and `mcp` (ADR-0001 amendment 2026-11-10; extended to `GET` View routes by ADR-0047). In practice, `Trigger` currently acts solely as an external transport exposure binding.

Meanwhile, real-world Mantle applications run into three concrete multi-writer gaps where Procedures alone leak:

1. **Multi-writer audit ledgers.** A Schema such as `equipment` or `orders` can be mutated through Admin generic edits, generated Store calls, multiple SQL Procedures, and custom `ref` handlers. Maintaining a `stock_ledger` inside every Procedure is easy to forget and misses Admin generic patches entirely.
2. **Transactional Outbox (reliable async events).** Emitting emails, webhooks, or external agent wakeups directly from a handler risks lost or phantom notifications across crashes and rollbacks, and still misses writes outside that handler. Writing a claim-check event row in the same SQL transaction guarantees commit/rollback atomicity, while keeping delivery application-owned via `scheduled()` or a queue.
3. **UPDATE transition invariants comparing `OLD` and `NEW`.** `Schema.spec.checks` sees only the single incoming row (`NEW`), while `Schema.spec.lock` blocks all writes to a locked row and is bypassed in `trusted` mode. Neither can express "once `orderState` is `'closed'`, `orderState` cannot leave `'closed'` while still allowing `notes` edits" or "once `paid`, `amount` cannot change" across every writer.

All three can be compiled statically into native PostgreSQL and SQLite/D1 DDL in `generated/schema.sql` with **zero runtime interpreter**, preserving ADR-0045's thin native core.

At the same time, two tempting extensions do **not** fit Mantle's 0.2.x invariants and must stay out:

- **Denormalized counters (`AFTER -> UPDATE` on parent rows)** create an irreconcilable OCC dilemma (ADR-0022): incrementing the parent's `version` causes spurious `CONFLICT` failures for concurrent editors of the parent row, while skipping the bump breaks the "same `version` implies unchanged observable row" invariant (silently staling ETags and caches). Hot parent rows also trigger unretried serialization conflicts on multi-statement PostgreSQL transactions (ADR-0041).
- **Inlining `target: { procedure }` into DB triggers** breaks Procedure semantics: Procedures carry `Caller`, `requires`, `input.*`, caller/trusted lowering, row-count assertions, lock probes, and `ref` handlers that do not exist inside a DB trigger.

---

## Decision

### 1. Named UPDATE transition checks on `Schema` (`Schema.spec.transitionChecks`)

Row-transition invariants belong on `Schema`, beside `checks` and `lock`, as an explicit named list rather than overloading unnamed `checks: string[]`:

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: orders }
spec:
  title: Orders
  schema:
    type: object
    required: [orderState, amount]
    properties:
      orderState: { type: string, enum: [draft, paid, closed] }
      amount: { type: integer }
      notes: { type: string }
  transitionChecks:
    - name: closed-is-terminal
      when: "OLD.orderState IS DISTINCT FROM 'closed' OR NEW.orderState = 'closed'"
      message: "Closed orders cannot be reopened."
    - name: amount-immutable-after-paid
      when: "OLD.orderState IS DISTINCT FROM 'paid' OR NEW.amount IS NOT DISTINCT FROM OLD.amount"
      message: "Order amount cannot change after payment."
```

#### Rules for `Schema.spec.transitionChecks`

- **Shape:** optional non-empty array of `{ name, when, message }`.
  - `name`: safe identifier matching the lock-name identifier rule, unique case-insensitively within the Schema. Named entries keep DDL trigger/constraint names stable when reordered (avoiding index-based `_0`/`_1` churn).
  - `when`: SQL boolean expression parsed as a full expression (rejecting trailing clauses, matching `spec.lock`), validated under the check SQL allowlist extended to allow `OLD.<col>` and `NEW.<col>` references to columns of **this Schema only** (native columns plus declared properties; no subqueries, no joins, no `auth.*`, no `input.*`).
  - `message`: non-empty string surfaced in diagnostics and error detail.
- **Semantics:**
  - Enforced as a **`BEFORE UPDATE FOR EACH ROW`** DB trigger on both engines. `when` is evaluated **fail-closed on `NULL`** (`(<expr>) IS NOT TRUE` on PostgreSQL; `(<expr>) IS NOT 1` on SQLite/D1). This prevents `NEW.<col> = NULL` from silently bypassing a transition guard even when the author writes `OLD.orderState IS DISTINCT FROM 'closed' OR NEW.orderState = 'closed'` (which would evaluate to `FALSE OR NULL = NULL` and pass under standard SQL `CHECK` `NOT (<expr>)`).
  - Applies to every SQL `UPDATE` regardless of caller mode (`caller`, `trusted`, `system`, Admin generic edit, `publishing` transition, or raw SQL). Note: SQLite `INSERT OR REPLACE` deletes and re-inserts rather than executing `BEFORE UPDATE`, so the contract is explicitly an **UPDATE transition check**.
  - Authors should not guard `status` in a way that blocks `unpublish` or `archive` unless intended.
- **DDL lowering:**
  - **SQLite / D1:** `CREATE TRIGGER "_mantle_tchk_<schema>_<name>" BEFORE UPDATE ON "<table>" WHEN (<expr>) IS NOT 1 BEGIN SELECT RAISE(ABORT, 'MANTLE_CHECK <schema>: <name>'); END;` — uses a stable named token (`<name>`) rather than regex-rewriting SQL text, and never starts with `CONFLICT op=`.
  - **PostgreSQL:** `CREATE OR REPLACE FUNCTION "_mantle_tchk_<schema>_<name>"() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$ BEGIN IF (<expr>) IS NOT TRUE THEN RAISE EXCEPTION '<message>' USING ERRCODE = 'check_violation', CONSTRAINT = '<name>', TABLE = TG_TABLE_NAME; END IF; RETURN NEW; END; $$;` plus `CREATE TRIGGER "_mantle_tchk_<schema>_<name>" BEFORE UPDATE ON "<table>" FOR EACH ROW EXECUTE FUNCTION "_mantle_tchk_<schema>_<name>"();`.
  - **Error mapping:** Because PostgreSQL passes the logical `<name>` in `USING CONSTRAINT = '<name>', TABLE = TG_TABLE_NAME`, existing `kernel/driver/postgres.ts` (both `Bun.SQL` and `postgres.js`) and `kernel/driver/d1.ts` map violations to the exact same `ContractError("CONFLICT", ..., { fields: { kind: "check", schema: "<schema>", check: "<name>" } })` with **zero kernel changes** (empirically verified in #2259 spike).

---

### 2. Database-event branch on `kind: Trigger` (`on` / `when` / `insert`)

Keep Mantle's four-atom model (ADR-0001) by giving `kind: Trigger` **two closed, mutually exclusive shapes**:

1. **Transport branch (existing, unchanged):** `spec: { source, target }` (`http` / `mcp` -> `procedure` / `view`).
2. **Database-event branch (new):** `spec: { on, when?, insert }` — intentionally **not** reusing `source`/`target` so authors never confuse database triggers with transport bindings or expect `data -> procedure` inlining.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: record-stock-ledger }
spec:
  on:
    schema: equipment
    events: [update]              # non-empty subset of [insert, update, delete]
    of: [stock]                   # optional; allowed only when events is [update]
  when: "OLD.stock IS DISTINCT FROM NEW.stock"
  insert:
    schema: stock_ledger
    values:
      equipment_id: NEW.id
      prev_stock: OLD.stock
      next_stock: NEW.stock
      delta: "NEW.stock - OLD.stock"
      source_version: NEW.version
```

Transactional Outbox (claim-check) uses the exact same closed shape in its own manifest (for example `manifests/outbox.yaml`), without editing the source Schema file:

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: enqueue-order-approved }
spec:
  on:
    schema: orders
    events: [update]
    of: [orderState]
  when: "OLD.orderState IS DISTINCT FROM 'approved' AND NEW.orderState = 'approved'"
  insert:
    schema: outbox_events
    values:
      topic: "'order.approved'"
      entity_id: NEW.id
      entity_version: NEW.version
      eventState: "'pending'"
```

#### Rules for the Database-event Trigger branch

1. **Closed v1 scope — `AFTER` + single `INSERT` only:**
   - Timing is always `AFTER` (`FOR EACH ROW`). `BEFORE` triggers and `UPDATE`/`DELETE` bodies are refused in v1.
   - `on.schema` must be a declared Schema (both `operational` and `publishing` sources are allowed; note that `publish`, `unpublish`, and `archive` are SQL `UPDATE`s).
   - `on.of` (column list) is allowed only when `on.events` is `[update]`, and every column must exist on `on.schema`. Note that SQL `UPDATE OF <col>` fires whenever `<col>` appears in `SET`, even if unchanged; authors must pair it with `OLD.<col> IS DISTINCT FROM NEW.<col>` in `when` to fire only on actual value transitions.
   - `when` is optional; when present, validated under the same restricted SQL expression AST. `OLD.*` is allowed only on `update`/`delete` (never when `insert` is in `events`); `NEW.*` is allowed only on `insert`/`update` (never when `delete` is in `events`).
2. **Target Schema constraints (`insert.schema`):**
   - Must be a declared **`operational`** Schema distinct from `on.schema`. `publishing` targets are refused (a direct DB `INSERT` would bypass publishing workflow contracts and accumulate unpublished drafts).
   - **Single-hop only (depth 1) in v1:** `insert.schema` must **not** itself be `on.schema` of another database-event Trigger. This prevents both direct cycles (`A -> A`), indirect cycles (`A -> B -> A`), and multi-hop trigger cascades (which behave differently under SQLite `recursive_triggers=OFF` vs PostgreSQL).
   - **Required & scope columns:** Every `NOT NULL` data column of `insert.schema` (JSON Schema `default` does not populate DB columns) must be supplied in `insert.values`. If `insert.schema` declares a `scope` column, `insert.values` must explicitly map it (typically projecting the source row's matching scope column); unscoped targets are allowed.
   - **No JSON construction in v1:** `insert.values` allows scalar constants, `NEW.<col>` / `OLD.<col>` references, and base-dialect pure scalar expressions (arithmetic, `COALESCE`, `CASE`, `CAST`) matching target column types. Outbox triggers use **claim-check** scalars (`topic`, `entity_id`, `entity_version`, or an immutable revision id) rather than JSON row snapshots, avoiding PG/SQLite JSON dialect divergence and PII duplication.
3. **Compiler-filled native columns:**
   - Authors do not supply `id`, `created_at`, `updated_at`, `version`, or `author_id` in `insert.values` (reserved native columns are refused in `insert.values`).
   - Compiler supplies:
     - `id`: `lower(hex(randomblob(16)))` (SQLite/D1) / `pg_catalog.gen_random_uuid()::text` (PostgreSQL).
     - `created_at` and `updated_at`: DB clock aligned with each dialect's storage type — `CAST(unixepoch('subsec') * 1000 AS INTEGER) * 1000` (epoch microseconds; verified on both `bun:sqlite 3.54.0` and local Cloudflare D1 via `wrangler 4.158.0` with 0 ms drift against `Date.now() * 1000`) on SQLite/D1, and `pg_catalog.statement_timestamp()` on PostgreSQL. Because the outer write uses the Worker/Bun clock (`Date.now() * 1000`) while the trigger uses the DB clock, ledger/outbox timestamps may differ slightly from the source row's `updated_at`.
     - `version`: `1`.
     - `author_id`: `NULL` (DB triggers have no `Caller` and ADR-0035 prohibits `current_setting('mantle.*')`).
4. **PostgreSQL security & multi-tenant qualification (ADR-0037):**
   - Trigger functions are **`SECURITY INVOKER`** with **`SET search_path = ''`** (never `SECURITY DEFINER`, which would bypass tenant role isolation), qualifying built-ins with `pg_catalog.` and resolving the target table inside the source row's schema via `EXECUTE format('INSERT INTO %I.%I (...) VALUES (...)', TG_TABLE_SCHEMA, '<target>') USING ...` (verified in #2259 spike under `SET LOCAL ROLE <tenant>` and `SET LOCAL search_path = <tenant_schema>`).
   - Under `SECURITY INVOKER`, the tenant write role needs `INSERT` privilege on `insert.schema` and remains subject to any RLS policies on it; a role lacking `INSERT` fails with `42501` (`insufficient_privilege`).
5. **SQLite / D1 ordering & conflict-clause boundary:**
   - Database-event triggers are emitted in `generated/schema.sql` **after** all tables, indexes, and FTS/check triggers so every target table already exists.
   - Multiple events in `on.events` expand into one SQLite `CREATE TRIGGER` per event (`_mantle_trg_<name>_i` / `_u` / `_d`).
   - **Honest SQLite conflict-clause boundary:** Normal `UPDATE`, `INSERT`, `DELETE`, and `ON CONFLICT ... DO UPDATE` (Mantle's generated writes) abort and roll back the outer statement if the target `INSERT` fails a constraint. However, external raw SQL using SQLite `UPDATE OR IGNORE` / `OR FAIL` / `INSERT OR REPLACE` can commit or leave partial outer changes without writing the ledger row; Mantle's guarantee covers generated queries and standard SQL statements, not arbitrary conflict-clause overrides.

---

### 3. `describe`, `targetHash`, and Admin Developer Console

- **No exposure pollution:** Database-event Triggers do **not** create REST routes, MCP tools, `access-targets` entries, or appear in a View/Procedure's `triggers` exposure list.
- **Writer-scoped `targetHash` inclusion:** `describe` records each Schema's `transitionChecks` and outgoing database-event Triggers as metadata on the Schema/graph, and includes applicable DB constraints and write edges (including the target Schema's relevant contract) in the dependency hash of **writer targets** that mutate `on.schema` (`Procedure` writes and generic `Schema` write actions). Read-only `View` targets on `on.schema` do **not** change `targetHash` when a DB Trigger is added.
- **Admin Developer Console (Wiring Inspector):** Renders database-event Triggers explicitly as `source Schema -> Trigger -> target Schema` edges (and lists `transitionChecks` alongside `checks`/`lock` on the Schema), eliminating the classic "invisible PG trigger" debugging hazard.

---

### 4. Explicitly deferred / out of scope (`core-boundary.md`)

- **Denormalized counters / parent rollups (`AFTER -> UPDATE`):** Rejected for DB triggers due to parent OCC `version` semantics (ADR-0022) and hot-row contention. Use an indexed View by default, or an explicit SQL Procedure updating a separate `*_stats` Schema when benchmarks justify pre-computation.
- **Implicit actor attribution (`updated_by`):** Requires a separate ADR adding a row-policy-populated native column and migration path; not bundled here.
- **Outbox delivery / draining:** Remains application-owned via `scheduled()` or platform queues (ADR-lite #2111).

---

## Consequences

### Positive
- Restores real database-triggered reactions to Mantle's four-atom model without adding a fifth atom or any runtime interpreter.
- Closes multi-writer audit ledger, transactional outbox, and `OLD -> NEW` transition guard gaps across Store, Admin, and SQL Procedures.
- Keeps source Schema manifests modular (audit/outbox triggers can live in separate YAML files) and avoids spurious read-View `targetHash` churn.
- Makes every DB trigger visible in manifest YAML, `mantle describe`, and Admin Developer Console.

### Costs & Risks
- First introduction of PL/pgSQL `CREATE FUNCTION` / `CREATE TRIGGER` in `build/postgres/storage.ts`; requires tenant roles to have `CREATE FUNCTION` privilege and safe `search_path` handling.
- Modifying `transitionChecks` or database-event Triggers changes `generated/schema.sql` and requires reviewed application migrations (`CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS` + `CREATE TRIGGER`; on SQLite, table rebuild migrations must recreate triggers).
- Adds a second closed branch to `Trigger` parsing, linking, and graph validation.

---

## Alternatives Considered

1. **Place `AFTER -> INSERT` under `Schema.spec.effects` instead of `kind: Trigger`.**
   - Keeps all DDL for one table in one Schema block and keeps `Trigger` strictly transport-only.
   - Rejected because cross-table audit/outbox pipelines are named edges with their own lifecycle and often live in separate feature manifests; embedding `effects` in `Schema` also risks invalidating `targetHash` for read-only Views on that Schema while still missing downstream target Schema changes.
2. **Allow `old.<col>` directly inside existing unnamed `Schema.spec.checks: string[]`.**
   - Minimal surface change, but existing index-based `_mantle_chk_<schema>_<i>` names churn on reordering, existing `checkShapeProblem` rejects qualified columns, and D1's regex error message stripping can corrupt string literals. Explicit named `transitionChecks` avoid all three.
3. **Inline pure-SQL `Procedure` via `target: { procedure }`.**
   - Rejected because Procedures carry `Caller`, `requires`, `input.*`, row-count assertions, and driver transaction semantics that cannot faithfully run inside a DB trigger.

---

## How to Apply (Staged Rollout)

1. **Phase 0 (Spike — Issue #2259):** Empirically verify every engine assumption on `bun:sqlite`, local Cloudflare D1 (`wrangler`), and PostgreSQL (`Bun.SQL` + `postgres.js`), and rehearse manual migration + outbox drain in a sample app. Update this ADR with measured results before requesting acceptance.
2. **Phase 1 (`Schema.spec.transitionChecks`):** Lowest-risk slice that proves PL/pgSQL trigger emission and cross-driver `23514` `CONFLICT` mapping across all 4 native targets.
3. **Phase 2 (`kind: Trigger` database-event branch):** Add `on`/`when`/`insert`, single-hop graph validation, dual-dialect DDL emission, writer-scoped `describe` / `targetHash` edges, and Developer Console Wiring Inspector support.

---

## Implementation Status

- **Draft / Proposed** — tracked in issue #2259 (Draft PR #2260).
- **Spike verification (2026-12-08, recorded on #2259): PASSED** across `bun:sqlite 3.54.0`, local Cloudflare D1 (`wrangler 4.158.0`), and `PostgreSQL 17.9` (`Bun.SQL` + `postgres.js`):
  - Confirmed byte-identical `ContractError` (`CONFLICT`, `fields: { kind: "check", schema: "orders", check: "closed-is-terminal" }`) across `d1.procedure()` and `postgres.procedure()` (`Bun.SQL` and `postgres.js`) with zero kernel changes when PG passes the logical name in `USING CONSTRAINT = '<name>', TABLE = TG_TABLE_NAME`.
  - Caught and fixed `NULL` transition guard bypass by switching from `NOT (<expr>)` to fail-closed `(<expr>) IS NOT TRUE` (PG) / `(<expr>) IS NOT 1` (SQLite/D1).
  - Confirmed `unixepoch('subsec')` works on both `bun:sqlite` and local Cloudflare D1 (0 ms drift vs `Date.now() * 1000`).
  - Confirmed `changes()` (`_mantle_assert`) on SQLite/D1 and command row `count` on PG (`Bun.SQL` + `postgres.js`) stay `1` when `AFTER -> INSERT` triggers write rows.
  - Confirmed `ON CONFLICT DO UPDATE` (insert / changed / no-op), atomic rollback on ledger unique collision (and documented SQLite `UPDATE OR IGNORE` / `INSERT OR REPLACE` caveats), and PG multi-tenant `SET LOCAL ROLE` + `SET search_path = ''` + `TG_TABLE_SCHEMA` + `SECURITY INVOKER` (`42501` refusal when target `INSERT` is not granted).
- Implementation: **not started** (awaiting review of Draft PR #2260).
