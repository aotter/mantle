/** A generated publishing transition, admin or system only; `write` claims translation state, released on CONFLICT. */
import { isAdmin, deny, ROW_CONFLICT, type Caller, type Output, type Row } from "./contracts.js";
import { checkFresh } from "./caller-mode.js";
import { bound, type Bound, type Step, type Values } from "./binds.js";

/**
 * The publishing lifecycle as an implicit lock on data writes (never on transitions): `open` are the statuses a generic update
 * or delete may start from. The Store's predicate and, printed by the generator, Admin's `entry.locks` both come from this one definition.
 */
export function publishingLock(verb: "update" | "delete", live: boolean) {
  const [open, message]: readonly [readonly string[], string] =
    verb === "delete"
      ? [["draft", "archived"], "Unpublish before deleting this entry."]
      : live
        ? [["draft", "published"], "Restore the archived entry before editing."]
        : [["draft"], "Only drafts may be edited. Unpublish or restore the entry first."];
  return { name: "publishing", open, message };
}

export async function transition<DB>(
  db: DB,
  caller: Caller,
  input: Readonly<Record<string, unknown>>,
  path: string,
  steps: readonly Step[],
  failure: string,
  d: Values,
  execute: (db: DB, steps: readonly Bound[], path: string) => Promise<Row[][]>,
  write?: () => () => void,
): Promise<Output> {
  checkFresh(caller, false, path);
  deny(caller, caller.kind === "system" || isAdmin(caller), path);
  const release = write?.();
  return {
    results: await execute(db, bound(d, steps, caller, input), path).catch(error => {
      if (release && error?.code === "CONFLICT") release();
      if (error?.code === "CONFLICT" && error.message === ROW_CONFLICT) error.message = failure;
      throw error;
    }),
  };
}
