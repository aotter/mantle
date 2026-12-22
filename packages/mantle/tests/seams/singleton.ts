/** Required application seam for versioned singleton saves and explicit live updates. */
import { store } from "./generated/generated.js";
import type { Caller } from "@aotter/mantle/contracts";

export function editor(db: Parameters<typeof store>[0], caller: Caller) {
  const app = store(db, caller),
    heading = app.collection("heading");
  return {
    load: () => heading.get(),
    save: (title: string, lock: number | null) => heading.update({ title }, { lock }),
    publish: app.procedures["heading.publish"],
    correct: (title: string, lock: number) => heading.update({ title }, { lock, live: true }),
  };
}
