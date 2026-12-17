/** The account-erasure plan (ADR-0050): one ordered entry per Schema, hashed so a host can pin it. */
import type { RuntimePlan } from "../build/compiler.js";
import { hash } from "./describe/target-hash.js";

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

/** One warning per Schema without `erasure`, suggesting the action generate would choose. */
export function erasureWarnings(plan: RuntimePlan): string[] {
  return Object.entries(plan.schemas)
    .filter(([key]) => !plan.erasure?.[key])
    .map(
      ([, s]) =>
        `Schema '${s.name}' declares no erasure, so the app cannot erase an account (ADR-0050). Add erasure: { action: ${s.scope ? "delete" : "detach"} } (or retain with a reason).`,
    );
}
