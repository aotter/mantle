/** The account-erasure plan (ADR-0051): one ordered entry per Schema, hashed so a host can pin it. */
import type { RuntimePlan } from "../../build/compiler.js";
import { hash } from "./target-hash.js";

export interface ErasurePlanSchema {
  readonly schema: string;
  readonly action: "custom" | "retain";
  readonly columns: readonly string[];
  readonly reason: string;
}
export interface ErasurePlan {
  readonly contract: 1;
  readonly planHash: string;
  readonly schemas: readonly ErasurePlanSchema[];
}

export async function erasurePlan(plan: RuntimePlan): Promise<ErasurePlan | undefined> {
  const policies = plan.erasure;
  if (!policies) return undefined;
  const schemas = Object.keys(plan.schemas)
    .sort()
    .map(key => {
      const s = plan.schemas[key]!;
      const { action, reason } = policies[key]!;
      return { schema: s.name, action, columns: [...(s.scope ? [s.scope] : []), "author_id"], reason };
    });
  return { contract: 1, planHash: await hash({ contract: 1, implementation: "application", schemas }), schemas };
}
