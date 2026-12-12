# Writes: Procedures and Triggers

Writes use Store or declared Procedures. Raw SQL writes bypass scope, TTL, publishing and system-column rules.

SQL Procedures compile to native statements and return `{ results }`, one row array per statement. Row operations must affect exactly one row; a stale explicit version lock or unique clash is `CONFLICT`. Multi-statement Procedures run atomically; single-statement writes use native autocommit. See [native execution](../guides/native-execution.md) for uncertain outcomes. Never retry an `OUTCOME_UNKNOWN` write automatically.

A ref Procedure generates a typed `Handlers` key. Its handler receives `(ctx, input)` with `{ caller, db, store }` bound to the same Caller and transaction. Generated `requires` runs first. Handlers own side effects and their transaction boundaries.

To run the application's own SQL (an advisory lock, a table outside the manifest) atomically with generated Procedures,
use the handle `store(db, caller).transaction((tx, db) => …)` passes as its second argument: generated Procedures given
it join that transaction, a failed multi-statement Procedure rolls it back even if caught, and the raw SQL runs outside
row rules. See [your own SQL in a Store transaction](runtime-and-adapters.md#your-own-sql-in-a-store-transaction).

HTTP and MCP Triggers expose a declared Procedure with its existing authorization. A GET Trigger exposes a public View at a path of its own, such as `GET /api/orders/{id}`, with the View's authorization and strict query input ([GET Triggers for a View](../reference/trigger.md#get-triggers-for-a-view)). A [scheduled Trigger](../reference/trigger.md#scheduled-triggers) calls a Procedure with static input as a system caller when the host invokes the generated runner. For work that needs the actual tick time, call the Procedure from the host handler. A `lifecycle` source fails validation. See [Procedure](../reference/procedure.md), [Trigger](../reference/trigger.md) and [Store](../guides/typed-queries.md).

A rule in a Procedure's SQL holds for that Procedure's callers only: Admin edits, the Store and other Procedures write the same rows without it. A rule that must hold on every write lives in the database:

- [`checks`](../reference/schema.md#indexes-checks-and-search) on a Schema constrain each row's values;
- [`transitionChecks`](../reference/schema.md#transition-checks) refuse an `UPDATE` whose change from old to new values breaks a named invariant, such as reopening a closed order;
- [`lock`](../reference/schema.md#locks) freezes a row for every caller while a condition holds;
- a [database-event Trigger](../reference/trigger.md#database-event-triggers) (`on` / `when` / `insert`, no `source`) inserts one row into another Schema in the same transaction as each insert, update or delete, for history, audit and outbox rows. It creates no route or tool.
