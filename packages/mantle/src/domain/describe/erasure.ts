/** The account-erasure plan (ADR-0050): one ordered entry per Schema, hashed so a host can pin it. */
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
