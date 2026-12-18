/** The account-erasure plan (ADR-0051): one ordered entry per Schema, hashed so a host can pin it. */
import type { RuntimePlan } from "../../build/compiler.js";
import { hash } from "./target-hash.js";

export interface ErasurePlanSchema {
  readonly schema: string;
  readonly action: "delete" | "detach" | "retain";
  /** The columns that hold the subject: the scope owner column, if any, and `author_id`. */
  readonly columns: readonly string[];
  readonly anonymize?: readonly string[];
  readonly reason?: string;
}
export interface ErasurePlan {
  readonly contract: 1;
  readonly planHash: string;
  readonly schemas: readonly ErasurePlanSchema[];
}

/** Undefined until every Schema declares `erasure`: an upgrade never authorizes deletion by itself. */
export async function erasurePlan(plan: RuntimePlan): Promise<ErasurePlan | undefined> {
  const keys = Object.keys(plan.schemas).sort();
  if (keys.some(key => !plan.erasure?.[key])) return undefined;
  const schemas = keys.map((key): ErasurePlanSchema => {
    const s = plan.schemas[key]!,
      { action, anonymize, reason } = plan.erasure![key]!;
    return {
      schema: s.name,
      action,
      columns: [...(s.scope ? [s.scope] : []), "author_id"],
      ...(anonymize ? { anonymize } : {}),
      ...(reason ? { reason } : {}),
    };
  });
  return { contract: 1, planHash: await hash({ contract: 1, schemas }), schemas };
}

/** Generate's one warning naming every Schema without `erasure`, each with the action it would suggest. */
export function erasureWarnings(plan: RuntimePlan): string[] {
  const suggest = (key: string): string => {
    const s = plan.schemas[key]!,
      parent = s.translates?.parent.toLowerCase();
    if (s.scope) return "delete";
    // a translation of an entry erasure deletes goes with it
    if (parent && plan.schemas[parent])
      return (plan.erasure?.[parent]?.action ?? suggest(parent)) === "delete" ? "delete" : "detach";
    return "detach";
  };
  const missing = Object.keys(plan.schemas)
    .filter(key => !plan.erasure?.[key])
    .map(key => `${plan.schemas[key]!.name} (${suggest(key)})`);
  return missing.length
    ? [
        `The app cannot erase an account until every Schema declares erasure (ADR-0051). Without erasure, with the suggested action: ${missing.join(", ")}. Add erasure: { action: <action> } to each, or { action: retain, reason: "..." }.`,
      ]
    : [];
}
