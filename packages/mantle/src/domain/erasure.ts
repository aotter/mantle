/** Generate's account-erasure warning (ADR-0050); the plan itself is in `describe/erasure.ts`. */
import type { RuntimePlan } from "../build/compiler.js";

/** One warning naming every Schema without `erasure`, each with the action generate would suggest. */
export function erasureWarnings(plan: RuntimePlan): string[] {
  const missing = Object.entries(plan.schemas)
    .filter(([key]) => !plan.erasure?.[key])
    .map(([, s]) => `${s.name} (${s.scope ? "delete" : "detach"})`);
  return missing.length
    ? [
        `The app cannot erase an account until every Schema declares erasure (ADR-0050). Without erasure, with the suggested action: ${missing.join(", ")}. Add erasure: { action: <action> } to each, or { action: retain, reason: "..." }.`,
      ]
    : [];
}
