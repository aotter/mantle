# ADR-0048: Named UPDATE transition checks and database-event Triggers (`AFTER -> INSERT`)

**Status:** Accepted (issue #2259, PR #2260).

**Date:** 2026-12-08

**Amends:** ADR-0001 (adds a closed database-event branch to `kind: Trigger` alongside the transport branch), ADR-0008 (adds diagnostic codes listed in §5), ADR-0035 / ADR-0037 (PostgreSQL `CREATE FUNCTION` / `CREATE TRIGGER` lowering rules and hosted `search_path` / `SECURITY INVOKER` rules), and ADR-0046 (writer-scoped `describe` / `targetHash` inclusion for DB constraints and write edges).

**Non-goal:** application-layer scheduling (ADR-lite #2111), runtime before/after JS hooks (ADR-0041), inlining `Procedure` handlers into DB triggers, `BEFORE` mutation of `NEW.*`, or denormalized parent-row counters (`AFTER -> UPDATE`).

---

## Context

After 0.2.0 moved scheduling to application-owned `scheduled()` (ADR-lite #2111) and lifecycle hooks to application `ref` handlers (ADR-0041), `Trigger.spec.source.kind` narrowed to `http` and `mcp` (ADR-0001 amendment 2026-11-10; extended to `GET` View routes by ADR-0047). In practice, `Trigger` currently acts solely as an external transport exposure binding.

Meanwhile, real-world Mantle applications run into three concrete multi-writer gaps where Procedures alone leak:

1. **Multi-writer audit ledgers.** A Schema such as `equipment` or `orders` can be mutated through Admin generic edits, generated Store calls, multiple SQL Procedures, and custom `ref` handlers. Maintaining a `stock_ledger` inside every Procedure is easy to forget and misses Admin generic patches entirely.
2. **Transactional Outbox (reliable async events).** Emitting emails, webhooks, or external agent wakeups directly from a handler risks lost or phantom notifications across crashes and rollbacks, and still misses writes outside that handler. Writing a claim-check event row in the same SQL transaction guarantees commit/rollback atomicity, while keeping delivery application-owned via `scheduled()` or a queue.
3. **UPDATE transition invariants comparing `OLD` and `NEW`.** `Schema.spec.checks` sees only the single incoming row (`NEW`), while `Schema.spec.lock` blocks all writes to a locked row and is bypassed in `trusted` mode. Neither can express "once `orderState` is `'closed'`, `orderState` cannot leave `'closed'` while still allowing `notes` edits" or "once `paid` or `closed`, `amount` cannot change" across every writer.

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
      orderState: { type: string, enum: [draft, approved, paid, closed] }
      amount: { type: integer }
      notes: { type: string }
  transitionChecks:
    - name: closed-is-terminal
      when: "OLD.orderState IS DISTINCT FROM 'closed' OR NEW.orderState = 'closed'"
      message: "Closed orders cannot be reopened."
    - name: amount-immutable-after-paid
      when: "OLD.orderState NOT IN ('paid', 'closed') OR NEW.amount IS NOT DISTINCT FROM OLD.amount"
      message: "Order amount cannot change after payment."
```

#### Rules for `Schema.spec.transitionChecks`

- **Shape:** optional non-empty array of `{ name, when, message }`.
  - `name`: identifier matching `/^[A-Za-z][A-Za-z0-9_-]*$/`, unique case-insensitively within the Schema, and **must not start with `_mantle`** (reserving `_mantle*` for generated check names so `fields.check` can never collide with `_mantle_chk_<schema>_<i>`). Named entries keep logical identifiers and DDL object names stable when reordered.
  - `when`: full SQL boolean expression (parsed as a complete expression rejecting trailing SQL clauses, matching `spec.lock`).
    - **Boolean type required at compile time:** The top-level expression must be statically boolean (comparisons, `IS [NOT] DISTINCT FROM`, `IS [NOT] NULL`, `IN`, `BETWEEN`, `AND`/`OR`/`NOT`, or a boolean column). Bare integer/string expressions are refused at compile time so PostgreSQL never fails at runtime with `42804` (`datatype_mismatch`) and SQLite/PostgreSQL agree.
    - **Allowed column references:** `OLD.<col>` and `NEW.<col>` on **this Schema only** (declared properties plus `id`, `status` on `publishing` Schemas, `version`, `author_id`, `created_at`, `updated_at`). `_rid` is forbidden. Because `created_at`/`updated_at` are integer microseconds on SQLite and `timestamptz` on PostgreSQL, temporal native columns may appear only in `IS [NOT] DISTINCT FROM` / `IS [NOT] NULL` predicates. No subqueries, joins, `TypeCast` (`CAST`), `auth.*`, or `input.*`.
    - **Case-insensitive identifier resolution and quoting:** `libpg-query` folds unquoted identifiers such as `OLD.orderState` to lowercase (`old.orderstate`). The compiler resolves every `OLD.<col>` / `NEW.<col>` case-insensitively against the Schema's unique property/column map and **always emits double-quoted physical lowercase column names** (`OLD."orderstate"`, `NEW."orderstate"`, matching the physical columns created in `CREATE TABLE`) in both PostgreSQL PL/pgSQL and SQLite DDL.
  - `message`: non-empty string surfaced in the Admin Developer Console (`describe` emits structural check names only). Public runtime `ContractError.message` stays the safe generated string from `schemaCheckFailed` (`A check of the Schema failed: <schema>: <name>`), keeping **zero kernel changes** across `kernel/driver/d1.ts`, `kernel/driver/bun-sqlite.ts`, and `kernel/driver/postgres.ts`. Schema names containing `:` or line breaks cannot declare `transitionChecks` so SQLite's `MANTLE_CHECK <schema>: <name>` delimiter remains unambiguous.
- **Semantics:**
  - Enforced as a **`BEFORE UPDATE FOR EACH ROW`** DB trigger on both engines.
  - **Fail-closed on `NULL` (differs from SQL `CHECK`):** Both engines evaluate **`(<expr>) IS NOT TRUE`** (supported in PostgreSQL and SQLite 3.23+, verified on `bun:sqlite 3.54.0` and local Cloudflare D1). Unlike SQL `CHECK` (where `UNKNOWN`/`NULL` passes) or SQLite `WHEN NOT (<expr>)` (which skips the trigger body on `NULL`), `IS NOT TRUE` rejects `NULL` so setting `NEW.orderState = NULL` cannot bypass `OLD.orderState IS DISTINCT FROM 'closed' OR NEW.orderState = 'closed'`.
  - **Migration caution for existing nullable rows:** Because `transitionChecks` fail closed on `NULL` and PostgreSQL triggers do not validate historical rows at creation time, adding a transition check referencing a nullable column without `IS [NOT] DISTINCT FROM` will block all subsequent `UPDATE`s (including `publish`, `unpublish`, and `archive`) on existing rows containing `NULL`.
  - Applies to every SQL `UPDATE` regardless of caller mode (`caller`, `trusted`, `system`, Admin generic edit, `publishing` transition, or raw SQL), subject to two engine boundaries: (a) a later custom `BEFORE UPDATE` trigger in PostgreSQL could still mutate `NEW`, and (b) SQLite `INSERT OR REPLACE` deletes and re-inserts rather than firing `BEFORE UPDATE`, so the contract is strictly an **UPDATE transition check**.
  - When multiple `transitionChecks` fail on the same `UPDATE`, which failing check name is reported first is unspecified.
- **Physical DDL naming (collision-free, <= 63 bytes):**
  - Physical trigger and function names are **not** formed by naive `_mantle_tchk_<schema>_<name>` concatenation (which collides on `(a_b, c)` vs `(a, b_c)` and silently overwrites schema-scoped PostgreSQL functions via `CREATE OR REPLACE FUNCTION`).
  - Instead, the compiler derives each physical name from the canonical pair `(schema, name)` with a deterministic hash suffix passed through `ident()` (<= 63 bytes on PostgreSQL), and rejects any remaining physical-name collision before emitting DDL (`DDL_NAME_COLLISION`). The full logical `<name>` is always preserved in `USING CONSTRAINT` and `MANTLE_CHECK`.
- **DDL lowering:**
  - **SQLite / D1:**
    ```sql
    CREATE TRIGGER "<phys_name>" BEFORE UPDATE ON "<schema>"
      WHEN (<expr>) IS NOT TRUE
      BEGIN SELECT RAISE(ABORT, 'MANTLE_CHECK <schema>: <name>'); END;
    ```
  - **PostgreSQL:**
    ```sql
    CREATE OR REPLACE FUNCTION "<phys_name>"()
      RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $mantle_<tag>$
      BEGIN
        IF (<expr>) IS NOT TRUE THEN
          RAISE check_violation
            USING MESSAGE = 'MANTLE_CHECK <schema>: <name>',
                  CONSTRAINT = '<name>',
                  TABLE = '<schema>';
        END IF;
        RETURN NEW;
      END;
      $mantle_<tag>$;
    CREATE TRIGGER "<phys_name>"
      BEFORE UPDATE ON "<schema>"
      FOR EACH ROW EXECUTE FUNCTION "<phys_name>"();
    ```
    - Uses `RAISE check_violation USING MESSAGE = ...` with a compiler-generated constant string literal (never interpolating arbitrary author text into `RAISE EXCEPTION '<fmt>'`, avoiding `%` format-placeholder bugs and quote/`$$` injection) and a collision-free dollar-quote tag `$mantle_<tag>$`.
    - Passes literal `TABLE = '<schema>'` and logical `CONSTRAINT = '<name>'`. Existing `kernel/driver/postgres.ts` (`Bun.SQL` reading `e.table`/`e.constraint`, `postgres.js` reading `e.table_name`/`e.constraint_name`), `kernel/driver/d1.ts`, and `kernel/driver/bun-sqlite.ts` all map violations to the identical `ContractError("CONFLICT", ..., { fields: { kind: "check", schema: "<schema>", check: "<name>" } })` with **zero kernel changes**.

---

### 2. Database-event branch on `kind: Trigger` (`on` / `when` / `insert`)

Keep Mantle's four-atom model (ADR-0001) by giving `kind: Trigger` **two closed, mutually exclusive shapes**:

1. **Transport branch (existing, unchanged):** `spec: { source, target }` (`http` / `mcp` -> `procedure` / `view`), preserving existing lowered shapes, GET View rules, and diagnostics.
2. **Database-event branch (new):** `spec: { on, when?, insert }` — intentionally **not** reusing `source`/`target` so authors never confuse database triggers with transport bindings or expect `data -> procedure` inlining. Mixing keys from both branches (or omitting both `source` and `on`) fails parsing with `INVALID_MANIFEST_ENVELOPE`.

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

Transactional Outbox (claim-check) uses the exact same closed shape in its own manifest (for example `manifests/outbox.yaml`), without editing `orders.yaml`:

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

*(Note: claim-check `(entity_id, entity_version)` identifies the row and version at enqueue time; if an outbox consumer requires the exact immutable snapshot from the moment of approval, point `entity_id` at an immutable revision row rather than a mutable parent row, and do not assume external raw SQL always increments `version`.)*

#### Rules for the Database-event Trigger branch

1. **Closed v1 scope — `AFTER` + single `INSERT` only:**
   - Timing is always `AFTER` (`FOR EACH ROW`). `BEFORE` triggers and `UPDATE`/`DELETE` bodies are refused in v1.
   - `on.schema` must be a declared Schema (both `operational` and `publishing` sources are allowed; `publish`, `unpublish`, and `archive` are SQL `UPDATE`s).
   - `on.of` (column list) is allowed only when `on.events` is `[update]`; every column is resolved case-insensitively to its physical column name on `on.schema` (rejecting `_rid` and normalized duplicates). SQL `UPDATE OF <col>` fires whenever `<col>` appears in `SET` even if unchanged; pair it with `OLD.<col> IS DISTINCT FROM NEW.<col>` in `when` to fire only on actual transitions.
   - **Row-image availability (`OLD` / `NEW`) across BOTH `when` and `insert.values`:** Validated against the entire `on.events` set — `OLD.*` is forbidden whenever `insert` is in `on.events`; `NEW.*` is forbidden whenever `delete` is in `on.events`. Every column reference is resolved case-insensitively and emitted double-quoted.
   - `when` is optional; when present, it must be a statically boolean expression under the same restricted AST as `transitionChecks`. A `when` evaluating to `FALSE` or `NULL` **skips** the trigger (`IF (<when>) IS TRUE THEN ...` on PG; `WHEN (<when>) IS TRUE` on SQLite).
2. **Target Schema constraints & write policy (`insert.schema`):**
   - Must be a declared **`operational`** Schema distinct from `on.schema`. `publishing` targets are refused (a direct DB `INSERT` bypasses publishing workflow contracts).
   - **Single-hop only (depth 1) in Mantle's declared graph:** `insert.schema` must **not** itself be `on.schema` of another database-event Trigger. This prevents direct cycles (`A -> A`), indirect cycles (`A -> B -> A`), and multi-hop cascades (`A -> B -> C`, which still fire in SQLite even with `recursive_triggers = OFF`). Note: target FTS/R*Tree/check triggers still execute normally.
   - **Required columns, nullability, & JSON Schema constraints:** Every property listed in `insert.schema`'s JSON Schema `required` array must be supplied in `insert.values` (JSON Schema `default` does not populate DB columns, and `required` is authoritative regardless of whether existing live tables carry `NOT NULL`). The compiler rejects mapping a potentially nullable source column/expression into a `required` target column unless wrapped in `COALESCE(..., <non-null fallback>)`. Source-column non-nullability inference trusts `on.schema`'s declared `required` (`notNullColumns`); because schema convergence does not backfill `NOT NULL` onto pre-existing live tables, attaching a database-event Trigger to a legacy table with historical `NULL`s in a `required` source column can fail a target `NOT NULL` constraint or write `NULL` into an unconstrained target column unless backfilled or wrapped in `COALESCE`. Static literal values in `insert.values` (including literal branches of `COALESCE` and `CASE`) are checked at compile time against the target property's JSON Schema constraints (`enum`, `const`, `oneOf` exact single-branch match, local `$ref`, `minimum`/`maximum`/`exclusiveMinimum`/`exclusiveMaximum`, `multipleOf`, `minLength`/`maxLength`/`x-mantle-maxBytes`, `pattern`, and `format: email|uri|date|date-time`). Dynamic expressions bypass Store JSON Schema validation at runtime; enforce runtime DB-level invariants on `insert.schema` with `spec.checks`. Case-folded duplicate keys and `_rid` in `insert.values` are refused.
   - **Strict scope partition rule (ADR-0046 parity):**
     - `insert.schema` must be **unscoped**, **OR** `on.schema` and `insert.schema` must declare the **same scope** (`owner`, or the same `userField`) and `insert.values` **must** project the source row's scope column directly (`NEW.<scopeCol>` for `insert`/`update`, `OLD.<scopeCol>` for `delete`). Constant or cross-partition scope values are refused so a trigger can never write rows into another caller's partition.
     - **Cross-partition funneling caution:** When `on.schema` is scoped (`owner` or `userField`) and `insert.schema` is unscoped (for example a shared system outbox or audit table), rows from every owner or user-field partition within the same D1 database or PostgreSQL schema converge into that unscoped table (hosted tenants in separate databases or PostgreSQL schemas keep their physical isolation under ADR-0037). `surface: admin`/`internal` controls route and tool exposure; row-level isolation comes from declaring the matching scope on `insert.schema` or explicit View `restrict` predicates.
   - **`x-mantle-ref` rule:** Because a DB trigger does not run caller-scoped ref visibility checks (ADR-0046), v1 permits `x-mantle-ref` on `insert.schema` only when referencing `on.schema` itself via direct `NEW.<field>` / `OLD.<field>` projection (for example `NEW.id` / `OLD.id`, or the unique key field for object-form `x-mantle-ref`) or when `insert.schema` is unscoped and the resolved referenced Schema is unscoped; unresolved or arbitrary cross-partition `x-mantle-ref` writes are refused.
   - **Allowed `insert.values` expressions (no `CAST`, no JSON builders in v1):** Scalar literals, `NEW.<col>` / `OLD.<col>` references, `COALESCE`, `CASE` (typed selector), `lower`/`upper` (ASCII `COLLATE "C"` on PostgreSQL to match SQLite), `length`/`abs`, and integer `+`/`-` scalar arithmetic matching target column types. `TypeCast` (`CAST`) and floating-point/decimal binary arithmetic are refused (consistent with `checkShapeProblem` in `SqlIr.ts:274` and avoiding SQLite/PG cast and overflow divergence). Note: 64-bit integer overflow in arithmetic promotes to `REAL` in SQLite while raising an error in PostgreSQL; authors should constrain numeric ranges on source Schemas.
3. **Compiler-filled native columns:**
   - Authors must not supply `id`, `created_at`, `updated_at`, `version`, or `author_id` in `insert.values`.
   - Compiler supplies:
     - `id`: `lower(hex(randomblob(16)))` (SQLite/D1) / **`pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', '')`** (PostgreSQL — 32-character lowercase hex matching `build/postgres/lower.ts` and ADR-0045).
     - `created_at` and `updated_at`: `CAST(unixepoch('subsec') * 1000 AS INTEGER) * 1000` (epoch microseconds stored at millisecond resolution from `subsec`, matching `Date.now() * 1000` storage units on SQLite/D1) and `pg_catalog.statement_timestamp()` on PostgreSQL. Because the outer write uses the Worker/Bun clock while the trigger uses the DB clock, ledger/outbox timestamps may differ slightly from the source row's `updated_at` — correlate rows by `entityId` + `entityVersion`, not timestamp equality.
     - `version`: `1`.
     - `author_id`: `NULL` (DB triggers have no `Caller`; ADR-0035 prohibits `current_setting('mantle.*')`).
4. **PostgreSQL lowering, multi-tenant qualification & privileges (ADR-0037):**
   - Each database-event Trigger compiles to one schema-scoped `SECURITY INVOKER` function with `SET search_path = ''`, collision-free physical name via `ident()`, and `RETURN NULL`:
     ```sql
     CREATE OR REPLACE FUNCTION "<phys_fn>"()
       RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $mantle_<tag>$
       BEGIN
         IF (<when_expr>) IS TRUE THEN
           EXECUTE pg_catalog.format(
             'INSERT INTO %I.%I ("id", "created_at", "updated_at", "version", "author_id", ...) VALUES (pg_catalog.replace(pg_catalog.gen_random_uuid()::text, ''-'', ''''), pg_catalog.statement_timestamp(), pg_catalog.statement_timestamp(), 1, NULL, $1, ...)',
             TG_TABLE_SCHEMA, '<target_schema>'
           ) USING <val_expr_1>, ...;
         END IF;
         RETURN NULL;
       END;
       $mantle_<tag>$;
     CREATE TRIGGER "<phys_trg>"
       AFTER UPDATE OF "stock" ON "<source_schema>"
       FOR EACH ROW EXECUTE FUNCTION "<phys_fn>"();
     ```
   - `when` executes inside the function body so it runs under `SET search_path = ''`. All `NEW`/`OLD` expressions pass through `USING $1, ...` with target types. Note: `EXECUTE` re-plans per row, so bulk multi-thousand-row updates should measure trigger overhead.
   - **Installation & privileges:** Migrations must run under the tenant's target `search_path` (never creating tenant functions in shared `public`, per ADR-0037 §6). The migration role requires `CREATE` on the tenant schema, `USAGE` on `LANGUAGE plpgsql`, `EXECUTE` on the trigger function (checked by PostgreSQL at `CREATE TRIGGER` time), and table ownership (or `TRIGGER` privilege) on `on.schema`; the runtime write role requires `INSERT` on `insert.schema` (and remains bound by any RLS policies on `insert.schema`).
   - **Ordering & timing differences:** PostgreSQL executes `FOR EACH ROW` `AFTER` triggers at statement end (not interleaved per row as in SQLite); applications must not depend on cross-trigger or per-row ordering between engines.
5. **SQLite / D1 lowering, failure contract & conflict-clause boundary:**
   - Emitted in `generated/schema.sql` **after** all tables, indexes, and FTS/check triggers, using unqualified same-DB table names:
     ```sql
     CREATE TRIGGER "<phys_trg_u>" AFTER UPDATE OF "stock" ON "<source_schema>"
       WHEN (<when_expr>) IS TRUE
       BEGIN
         INSERT INTO "<target_schema>" ("id", "created_at", "updated_at", "version", "author_id", ...)
         VALUES (lower(hex(randomblob(16))), CAST(unixepoch('subsec') * 1000 AS INTEGER) * 1000, CAST(unixepoch('subsec') * 1000 AS INTEGER) * 1000, 1, NULL, ...);
       END;
     ```
   - Multiple events in `on.events` expand into one SQLite `CREATE TRIGGER` per event (`_i` / `_u` / `_d` suffix before `ident()`).
   - **Target-write failure behavior:** If the target `INSERT` fails a unique/check/NOT NULL/privilege error during a normal generated write or `ON CONFLICT ... DO UPDATE`, the entire outer statement rolls back; unique and check violations map to `CONFLICT` via existing drivers, while unexpected target privilege (`42501`) or NOT NULL (`23502`/`SQLITE_CONSTRAINT`) failures surface as unmapped errors (prevented statically for `required` columns by rule 2).
   - **Honest SQLite conflict-clause boundary:** External raw SQL using SQLite `UPDATE OR IGNORE` / `OR FAIL` / `INSERT OR REPLACE` can commit or leave partial outer changes without writing the ledger/outbox row; Mantle's guarantee covers generated queries and standard SQL statements, not arbitrary conflict-clause overrides.

---

### 3. `describe`, `targetHash`, and Admin Developer Console

- **Zero churn for apps not using ADR-0048:** Following ADR-0047's amended precedent, applications with neither `transitionChecks` nor database-event Triggers MUST produce **byte-identical** `describe` output and `access-targets.ts` (all new fields omitted conditionally when absent).
- **No exposure pollution:** Database-event Triggers do **not** create REST routes, MCP tools, `access-targets` entries, or appear in a View/Procedure's `triggers` exposure list.
- **Writer-scoped `targetHash` starting in Phase 1:**
  - Today `hashDefinition` hashes the full `plan.schemas[name]` for every target referencing that Schema. Therefore, **starting in Phase 1**, `transitionChecks` MUST NOT be hashed into read-only View targets on that Schema (or Views would churn pins unnecessarily).
  - Instead, `targetHash` computes a read projection vs write projection of each Schema: **writer targets** that can mutate `on.schema` (SQL Procedures with writes/upserts on `on.schema`, `ref` Procedures, generic Admin/Store Schema write actions, and `publishing` transitions) include `on.schema`'s `transitionChecks` and outgoing database-event Triggers (including the target Schema's effective write contract) in their behavior hash, so `diffApp` reports a behavior change. Read-only `View` targets on `on.schema` keep their existing `targetHash`.
  - `describe` continues its no-raw-SQL contract: it exposes structural metadata (check names, trigger names, source/target Schemas, events, `of` columns) rather than raw SQL strings.
- **Admin Developer Console (Wiring Inspector):** Renders database-event Triggers as `source Schema -> Trigger -> target Schema` edges (linking back to `on` and `insert`) and lists named `transitionChecks` beside `checks` and `lock` on the Schema.

---

### 4. Explicitly deferred / out of scope (`core-boundary.md`)

- **Denormalized counters / parent rollups (`AFTER -> UPDATE`):** Rejected for DB triggers due to parent OCC `version` semantics (ADR-0022) and hot-row contention. Use an indexed View by default, or an explicit SQL Procedure updating a separate `*_stats` Schema when benchmarks justify pre-computation.
- **Implicit actor attribution (`updated_by`):** Requires a separate ADR adding a row-policy-populated native column and migration path; not bundled here.
- **Outbox delivery / draining:** Remains application-owned via `scheduled()` or platform queues (ADR-lite #2111).

---

### 5. Diagnostics (ADR-0008 Amendment)

**Parse level (`INVALID_MANIFEST_ENVELOPE`):**
- `Trigger.spec` mixing transport (`source`/`target`) and database (`on`/`when`/`insert`) keys, or omitting both `source` and `on`: refused at `/spec` (preserving existing `/spec/source/kind` diagnostic when `source` is present).
- Malformed `Schema.spec.transitionChecks` (non-array, empty array, unknown keys, invalid `name` or `_mantle*` prefix, duplicate `name`, empty `message` or `when`): `SCHEMA_TRANSITION_CHECK_INVALID` at `/spec/transitionChecks/<index>/...`.
- Malformed DB Trigger `on.events` (empty or unknown event), `on.of` used when `on.events` is not `[update]`, empty `insert.values`, or reserved native columns/`_rid` in `insert.values`: `TRIGGER_DB_INVALID` at `/spec/on/...` or `/spec/insert/...`.

**Graph & SQL compile level (one root cause per Trigger/check in pipeline order: source -> target -> scope -> single-hop -> SQL/row-images/refs/types -> DDL name collision):**

| Code | Path | When |
| --- | --- | --- |
| `SCHEMA_TRANSITION_CHECK_INVALID` | `/spec/transitionChecks/<i\|name>/when` | Disallowed SQL construct, unknown/`_rid` column, non-boolean top-level expression, or disallowed temporal comparison. |
| `TRIGGER_DB_SOURCE_UNKNOWN` | `/spec/on/schema` | `on.schema` is not a declared Schema, or `on.of` names an unknown/`_rid` column. |
| `TRIGGER_DB_TARGET_INVALID` | `/spec/insert/schema` | `insert.schema` is unknown, equals `on.schema`, is `publishing`, or omits a `required` property. |
| `TRIGGER_DB_SCOPE_MISMATCH` | `/spec/insert/values/<scope>` | Target Schema is scoped without matching `on.schema`'s scope via direct `NEW.<scope>` / `OLD.<scope>` projection, or uses a disallowed cross-partition `x-mantle-ref`. |
| `TRIGGER_DB_MULTI_HOP` | `/spec/insert/schema` | `insert.schema` is itself `on.schema` of another database-event Trigger (enforcing single-hop v1). |
| `TRIGGER_DB_VALUE_INVALID` | `/spec/when` or `/spec/insert/values/<col>` | Invalid `OLD`/`NEW` for `on.events`, non-boolean `when`, `TypeCast`, nullable source mapped to `required` target without `COALESCE`, or type mismatch. |
| `DDL_NAME_COLLISION` | `/metadata/name` or `/spec/transitionChecks/<i>/name` | Two physical trigger/function identifiers collide after `ident()` 63-byte normalization. |

---

## Consequences

### Positive
- Restores real database-triggered reactions to Mantle's four-atom model without adding a fifth atom or any runtime interpreter.
- Closes multi-writer audit ledger, transactional outbox, and `OLD -> NEW` transition guard gaps across Store, Admin, and SQL Procedures.
- Keeps source Schema manifests modular (audit/outbox triggers can live in separate YAML files) and preserves read-View `targetHash` stability.
- Makes every DB trigger visible in manifest YAML, `mantle describe`, and Admin Developer Console.

### Costs & Risks
- First introduction of PL/pgSQL `CREATE FUNCTION` / `CREATE TRIGGER` in `build/postgres/storage.ts`; requires tenant-schema `search_path` discipline and `CREATE` / `plpgsql` `USAGE` / table-owner migration privileges.
- Modifying, renaming, or removing `transitionChecks` or database-event Triggers changes `generated/schema.sql` and requires reviewed application migrations (`CREATE OR REPLACE FUNCTION`, `DROP TRIGGER IF EXISTS` + `CREATE TRIGGER`, and `DROP FUNCTION IF EXISTS` on removal/rename; on SQLite, table-rebuild migrations must recreate triggers). Applications must coordinate applying the migration with enabling the updated generated pins.
- Adds a second closed branch to `Trigger` parsing, linking, and graph validation.

---

## Alternatives Considered

1. **Place `AFTER -> INSERT` under `Schema.spec.effects` instead of `kind: Trigger`.**
   - Keeps all DDL for one table in one Schema block and keeps `Trigger` strictly transport-only.
   - Rejected because cross-table audit/outbox pipelines are named edges with their own lifecycle and often live in separate feature manifests; embedding them in `Schema` couples feature modules to the core Schema file and complicates writer-only `targetHash` scoping.
2. **Allow `old.<col>` directly inside existing unnamed `Schema.spec.checks: string[]`.**
   - Minimal surface change, but existing index-based `_mantle_chk_<schema>_<i>` names churn on reordering, existing `checkShapeProblem` rejects qualified columns, and D1's regex error message stripping can corrupt string literals. Explicit named `transitionChecks` avoid all three.
3. **Inline pure-SQL `Procedure` via `target: { procedure }`.**
   - Rejected because Procedures carry `Caller`, `requires`, `input.*`, row-count assertions, and driver transaction semantics that cannot faithfully run inside a DB trigger.

---

## How to Apply (Staged Rollout)

1. **Phase 0 (Spike — Issue #2259):** Empirically verify engine assumptions on `bun:sqlite`, local Cloudflare D1, and PostgreSQL (`Bun.SQL` + `postgres.js`), plus Hyperdrive / end-to-end manual migration & outbox drain rehearsal before accepting this ADR.
2. **Phase 1 (`Schema.spec.transitionChecks` + writer-scoped `targetHash`):** Lowest-risk slice that proves PL/pgSQL trigger emission, collision-free `ident()` naming, and cross-engine `CONFLICT` mapping (`23514` on PostgreSQL, `MANTLE_CHECK` on SQLite/D1) across all 4 native targets.
3. **Phase 2 (`kind: Trigger` database-event branch):** Add `on`/`when`/`insert`, single-hop + strict-scope graph validation, dual-dialect DDL emission, writer-scoped `describe` / `targetHash` edges, and Developer Console Wiring Inspector support.

---

## Implementation Status

- **Accepted and implemented** — tracked in issue #2259 (PR #2260).
- **Phase 0 engine spike (2026-12-08, recorded on #2259):**
  - **`bun:sqlite 3.54.0` (via `d1Shim` + `kernel/driver/d1.ts`):** verified fail-closed `NULL` transition guard (`IS NOT TRUE`), `CONFLICT` mapping (`fields: { kind: "check", schema: "orders", check: "closed-is-terminal" }`), `changes() = 1` under `_mantle_assert` with `AFTER -> INSERT`, `ON CONFLICT DO UPDATE` (insert/changed/no-op), atomic rollback on ledger collision, `INSERT OR REPLACE` & `UPDATE OR IGNORE` caveats, outbox drain with OCC, and observed `0 ms` delta between `CAST(unixepoch('subsec') * 1000 AS INTEGER) * 1000` and `Date.now() * 1000`.
  - **Local Cloudflare D1 (`wrangler 4.158.0`, `wrangler d1 execute --local`):** verified `unixepoch('subsec')` microsecond expression support, `AFTER -> INSERT` with `_mantle_assert` (`changes() = 1`), and `BEFORE UPDATE` `MANTLE_CHECK` abort surfacing (note: D1 authorizer blocks `sqlite_version()`).
  - **`PostgreSQL 17.9` (`Bun.SQL` + `postgres.js` via `kernel/driver/postgres.ts`):** verified byte-identical `ContractError` mapping with zero kernel changes (`USING CONSTRAINT = '<name>', TABLE = '<schema>'`), fail-closed `IS NOT TRUE` blocking `NULL`, `count = 1` with `AFTER -> INSERT`, `ON CONFLICT DO UPDATE` & rollback, non-superuser tenant `CREATE FUNCTION` + `CREATE TRIGGER`, `SET LOCAL ROLE` + `SET search_path = ''` + `TG_TABLE_SCHEMA` tenant isolation, and `SECURITY INVOKER` `42501` refusal when target `INSERT` is not granted.
- **Phase 1 & Phase 2 implementation:**
  - Spec grammar, parser, graph validator, AST expression & nullability/type validator, and collision-free DDL naming in `packages/mantle/src/build/spec/`.
  - Dual-dialect DDL emitters in `packages/mantle/src/build/d1/storage.ts` and `packages/mantle/src/build/postgres/storage.ts`.
  - Writer-scoped `targetHash`, structural zero-SQL `describe` metadata, and Admin Developer Console / Wiring Inspector edges (`Schema -> Trigger -> Schema` and Schema `transitionChecks`).
  - Compiler, `describe`, Developer Console, and native runtime conformance tests across `bun:sqlite`, local D1, and PostgreSQL (`Bun.SQL` + `postgres.js`).
