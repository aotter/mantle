import type { PlanSchema, RuntimePlan } from "../../build/compiler.js";
import type { TargetDefinition } from "./targets.js";

import { canonical } from "../../build/spec/domain/service/PlanFingerprint.js";
export { canonical };

export async function hash(value: unknown): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

/** Read-only Schema projection: strips write-only `transitionChecks` so read Views never churn pins (ADR-0048). */
const readSchemaProjection = (s: PlanSchema | undefined) =>
  s?.transitionChecks ? (({ transitionChecks: _tc, ...rest }) => rest)(s) : s;

export function hashDefinition(plan: RuntimePlan, d: TargetDefinition): Promise<string> {
  const writeSet = new Set(d.writeSchemas);
  const outgoingDbTriggers = plan.dbTriggers
    ? Object.fromEntries(
        Object.entries(plan.dbTriggers)
          .filter(([, dbt]) => writeSet.has(dbt.on.schema.toLowerCase()))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, dbt]) => {
            const targetKey = dbt.insert.schema.toLowerCase();
            return [name, { ...dbt, targetSchema: plan.schemas[targetKey] }];
          }),
      )
    : undefined;
  return hash({
    id: d.id,
    surfaces: d.surfaces,
    triggers: d.triggers,
    behavior: d.behavior,
    input: d.inputSchema,
    requires: d.requires,
    restrict: d.restrict,
    dialect: plan.dialect,
    schemas: Object.fromEntries(
      d.schemas.map(name => [name, writeSet.has(name) ? plan.schemas[name] : readSchemaProjection(plan.schemas[name])]),
    ),
    ...(outgoingDbTriggers && Object.keys(outgoingDbTriggers).length ? { dbTriggers: outgoingDbTriggers } : {}),
    userFields: plan.access?.userFields,
    readOnly: d.readOnly,
    opaque: d.opaque,
    ...(d.nativeDatabase ? { nativeDatabase: true } : {}),
    trustedOnly: d.trustedOnly,
  });
}
