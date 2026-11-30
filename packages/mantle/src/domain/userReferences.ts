import type { RuntimePlan } from "../build/compiler.js";
/** Conditional capability imports keep applications without user references unchanged. */
export function userReferences(plan: RuntimePlan, sqlite: boolean): { used: boolean; code: string; values: string } {
  const used = !!plan.access;
  // A restrict `IN auth.user` term binds a `lift` recipe and prints an `r`-marked pair of forms (#2188), which an older
  // runtime would leave in the SQL: such output needs USER_REFS_V3, so that runtime fails to link. Every restrict
  // OR-clause has such a term (at most one `= auth.uid()`), so V2 (`any`, #2105) is now always V3. Output with neither keeps V1.
  const restricts = [...Object.values(plan.views), ...Object.values(plan.procedures)].flatMap(t =>
    Object.values(t.restrict ?? {}),
  );
  const version = restricts.some(r => r.terms.length || r.or?.length) ? 3 : 1;
  return {
    used,
    code: used
      ? `import * as USER from "@aotter/mantle/internal/user-fields";\nconst USER_VALUES = { scopeInsert: USER.scopeInsert, scopedAll: USER.scopedAll, userRefs: USER.userRefs(${sqlite}, ${version}) };`
      : "",
    values: used ? "...USER_VALUES" : "",
  };
}
