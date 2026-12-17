/** `bun:sqlite`: sync queries; interactive transactions queue all work on the same Database. */
import type { Bound } from "../binds.js";
import { checkConflict, conflict, ContractError, lockConflict, type Row } from "../contracts.js";
import { unique } from "../dialect/sqlite.js";
export { definitive } from "../dialect/sqlite.js";
import { context, guard } from "./transaction-context.js";

export interface Handle {
  query(sql: string): {
    readonly columnNames: readonly string[];
    all(...values: any[]): any[];
    run(...values: any[]): { readonly changes: number | bigint };
  };
  exec(sql: string): unknown;
  transaction(fn: (db: any) => any): (db: any) => any;
}

/** Open transaction handles; `failure` makes one rollback-only. */
const transactions = new WeakMap<Handle, { failure?: { error: unknown } }>();
const queues = new WeakMap<Handle, Promise<void>>();
/** Only queued transactions make otherwise synchronous statements wait; a rejection cannot poison the queue. */
function enqueue<T>(db: Handle, fn: () => T | PromiseLike<T>): Promise<T> {
  const result = (queues.get(db) ?? Promise.resolve()).then(fn);
  const tail = result.then(
    () => {},
    () => {},
  );
  queues.set(db, tail);
  void tail.then(() => {
    if (queues.get(db) === tail) queues.delete(db);
  });
  return result;
}
const available = <T>(db: Handle, fn: () => T): T | Promise<T> => {
  guard(db);
  return queues.has(db) ? enqueue(db, fn) : fn();
};
/** A Mantle transaction handle, or a Database inside a transaction the app began. */
export const inTransaction = (db: Handle): boolean =>
  transactions.has(db) || (db as { inTransaction?: boolean }).inTransaction === true;
export const read = (db: Handle, sql: string, binds: unknown[]): any[] | Promise<any[]> =>
  available(db, () => db.query(sql).all(...binds));
/** One statement is atomic on its own; several run in a transaction, and a row statement that does not change exactly one row rolls it back. A unique-index clash is CONFLICT. */
export async function procedure(db: Handle, steps: readonly Bound[], path: string): Promise<Row[][]> {
  const execute = (handle: Handle) =>
    steps.map(s => {
      const statement = handle.query(s.sql);
      // a statement with columns (SELECT, RETURNING) gives rows, and their number is its affected count
      let rows: Row[] = [],
        changes: number;
      try {
        rows = statement.columnNames.length ? statement.all(...s.binds) : [];
        if (statement.columnNames.length) changes = rows.length;
        else {
          statement.run(...s.binds);
          // Bun's run().changes includes FTS maintenance writes; SQLite changes() counts the authored statement only.
          changes = s.row ? Number(handle.query("SELECT changes() AS n").all()[0]!.n) : 0;
        }
      } catch (error) {
        throw unique(error) ? conflict(path, true, error) : (checkConflict(path, error) ?? error);
      }
      if (s.row && (changes < 1 || (changes > 1 && s.row !== "some")))
        throw s.row === true && s.lock
          ? lockConflict(path, s.lock, handle.query(s.lock.sql).all(...s.lock.binds), s.step)
          : conflict(path, false, undefined, s.step);
      return rows;
    });
  const joined = transactions.get(db);
  // Earlier steps of a failed Procedure must not commit with the transaction it joined, even if the caller catches.
  if (joined)
    try {
      return await available(db, () => execute(db));
    } catch (error) {
      if (steps.length > 1) joined.failure ??= { error };
      throw error;
    }
  return available(db, () => (steps.length === 1 ? execute(db) : db.transaction(execute)(db)));
}

export async function transaction<T>(db: Handle, fn: (tx: Handle) => Promise<T>): Promise<T> {
  guard(db);
  if (transactions.has(db)) throw new Error("Nested transactions are not supported.");
  return enqueue(db, async () => {
    db.exec("BEGIN IMMEDIATE");
    let active = true;
    // after the end these would run on the Database outside any transaction
    const live =
      <A extends unknown[], R>(fn: (...args: A) => R) =>
      (...args: A): R => {
        if (!active) throw new Error("Transaction has ended.");
        return fn(...args);
      };
    const tx: Handle = {
      query: live(sql => db.query(sql)),
      exec: live(sql => db.exec(sql)),
      transaction: live(fn => db.transaction(fn)),
    };
    const marks: { failure?: { error: unknown } } = {};
    transactions.set(tx, marks);
    const state = { outer: db as object | undefined, handle: tx as object | undefined };
    try {
      const result = await context.run(state, () => fn(tx));
      if (marks.failure) throw marks.failure.error;
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch (rollback) {
        throw new ContractError("OUTCOME_UNKNOWN", "Rollback failed; reconcile before retrying.", "store/transaction", {
          cause: new AggregateError([error, rollback]),
        });
      }
      throw error;
    } finally {
      active = false;
      state.outer = undefined;
      state.handle = undefined;
    }
  });
}
