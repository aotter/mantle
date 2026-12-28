/** Only the original caller carries authority. */
import { ContractError } from "./contract-error.js";
import type { Caller } from "./contracts.js";
import type { Recipe } from "./binds.js";

export const USER_REFS_V1 = 1 as const;
/** V2 adds `any` on a user recipe (a restrict OR-clause term, #2105); output without OR still links as V1. */
export const USER_REFS_V2 = 2 as const;
/** V3 requires record validation before authorization (#2352). */
export const USER_REFS_V3 = 3 as const;
/** The typed "every value" state of one field: a structural value, never a magic string. */
export interface AllValues {
  readonly all: true;
}
type UserRecord = Readonly<Record<string, string | number | boolean>>;
export type UserValue = string | number | boolean | readonly (string | number)[] | readonly UserRecord[] | AllValues;
import type { UserField } from "./user-field-name.js";
export type { UserField } from "./user-field-name.js";
export type UserFields = Readonly<Record<string, UserField>>;
import { identities, valueFor, isHostCaller } from "./caller-identity.js";
import { isAllValues } from "./user-caller.js";
/** Whether the caller holds `{ all: true }` for a field: its row-template term is dropped. */
export const isAll = (caller: Caller, field: string): boolean => isAllValues(valueFor(caller, field));
const SCOPE_TERM = /\/\*s:(\w+)\*\/([^]*?)\/\*\|\*\/([^]*?)\/\*;\*\//g;
/** Generated SQL prints each Schema scope term twice; `{ all: true }` keeps the always-true form, every other caller the filter. */
export const scoped = (sql: string, caller: Caller): string =>
  sql.replace(SCOPE_TERM, (_, field: string, kept: string, all: string) => (isAll(caller, field) ? all : kept));
export const scopedAll = <T>(value: T, caller: Caller): T =>
  JSON.parse(JSON.stringify(value), (_key, v) => (typeof v === "string" ? scoped(v, caller) : v));
const missing = (caller: Caller, field: string): never => {
  if (isHostCaller(caller))
    throw new ContractError(
      "HOST_CONTRACT",
      identities.get(caller)?.fieldsOmitted
        ? `The target needs user field '${field}', but this gateway boundary omitted 'fields'. Use the generated boundary wrapper or pass userFields.`
        : `The target needs user field '${field}'.`,
      "",
      {
        status: 412,
        fields: { field },
      },
    );
  if (caller.kind === "anonymous")
    throw new ContractError("UNAUTHENTICATED", `Rows scoped by '${field}' require an authenticated caller.`);
  throw new ContractError("AUTH_DENIED", `The caller has no value for '${field}', which scopes these rows.`);
};
/** A caller may come from a different application. Never coerce a record into a SQL value. */
function sqlValues(value: UserValue | undefined): readonly (string | number | boolean)[] {
  if (value === undefined) return [];
  if (typeof value !== "object") return [value];
  if (Array.isArray(value) && value.every(v => typeof v === "number" || typeof v === "string")) return value;
  throw new ContractError("AUTH_DENIED", "Row policy requires scalar user values.");
}
/** Store and Admin share the insert membership check. */
export function scopeInsert(
  scopes: readonly { readonly column: string; readonly field: string; readonly type: "string" | "number" }[],
  caller: Caller,
  set: object,
): object {
  let out = set;
  for (const scope of scopes) {
    const own = ([field]: [string, unknown]) => field.toLowerCase() === scope.column;
    // An optional input forwarded as `undefined` is "not given": autofill or the usual refusal applies, not a scope denial.
    out = Object.fromEntries(Object.entries(out).filter(entry => !(own(entry) && entry[1] === undefined)));
    const given = Object.entries(out).find(own);
    if (caller.kind === "system" || isAll(caller, scope.field)) {
      if (!given)
        throw new ContractError("INPUT_VALIDATION_FAILED", `An explicit '${scope.column}' value is required.`);
      continue;
    }
    const values = sqlValues(valueFor(caller, scope.field));
    if (!values.length) missing(caller, scope.field);
    if (given) {
      if (typeof given[1] !== scope.type || !values.includes(given[1] as string | number))
        throw new ContractError("AUTH_DENIED", `The value is outside the caller's '${scope.field}' scope.`);
      continue;
    }
    if (values.length !== 1)
      throw new ContractError(
        "INPUT_VALIDATION_FAILED",
        `'${scope.column}' is required: the caller holds several '${scope.field}' values.`,
      );
    out = { ...out, [scope.column]: values[0] };
  }
  return out;
}
export { modeOf } from "./caller-mode.js";
export type UserRecipe = Extract<Recipe, { k: "user" }>;
const pgArray = (values: readonly (string | number | boolean)[]) =>
  `{${values.map(value => `"${String(value).replace(/[\\"]/g, "\\$&")}"`).join(",")}}`;
/** A missing or empty value is refused here, before any SQL runs; correctness never relies on NULL semantics. */
export const userBinds =
  (sqlite: boolean) =>
  (recipe: UserRecipe, caller: Caller): unknown => {
    const value = valueFor(caller, recipe.field);
    // An all-values scope still binds its parameter; restrict never widens.
    if (isAllValues(value) && recipe.type !== "boolean" && recipe.scope) return sqlite ? "[]" : "{}";
    if (isAllValues(value))
      throw new ContractError(
        "AUTH_DENIED",
        `This target restricts rows by '${recipe.field}', which needs explicit values; { all: true } does not lift a restrict.`,
      );
    // A boolean term of an OR-clause (#2188): 1 only for `true`, and its SQL is `? = 1`. A missing value is false, except
    // for a host that did not forward the field (412) and an anonymous caller.
    if (recipe.type === "boolean") {
      if (caller.kind === "anonymous" || (value === undefined && isHostCaller(caller))) missing(caller, recipe.field);
      return value === true ? 1 : 0;
    }
    const values = sqlValues(value);
    // In a restrict OR-clause an empty set is false (not NULL), so the clause's other terms decide. A host that did not
    // forward the field at all is misconfigured, not a caller without values: that stays HOST_CONTRACT (412).
    if (!values.length && (!recipe.any || caller.kind === "anonymous" || (value === undefined && isHostCaller(caller))))
      missing(caller, recipe.field);
    return sqlite ? JSON.stringify(values) : pgArray(values);
  };
export const userRefs = (sqlite: boolean, version: number) => {
  if (version !== USER_REFS_V1 && version !== USER_REFS_V2 && version !== USER_REFS_V3)
    throw new ContractError("USER_REFS_VERSION", "User-reference bind version differs.");
  const user = userBinds(sqlite);
  return (recipe: Recipe, caller: Caller, input?: Readonly<Record<string, unknown>>): unknown => {
    if (recipe.k === "user") return user(recipe, caller);
    // A field-scoped Schema's scope column on an SQL INSERT: the Store's insert rule. A surface converts an omitted
    // optional input that SQL also reads elsewhere to null, and a scope column is never null, so null is "not given".
    if (recipe.k === "scoped") {
      const given = recipe.name !== undefined ? (input?.[recipe.name] ?? undefined) : recipe.value;
      const value = (scopeInsert([recipe], caller, { [recipe.column]: given }) as Record<string, unknown>)[
        recipe.column
      ];
      // scopeInsert checks the type only against a caller's own set; { all: true } and system callers name any value.
      if (typeof value !== recipe.type)
        throw new ContractError("INPUT_VALIDATION_FAILED", `'${recipe.column}' must be a ${recipe.type}.`);
      return value;
    }
    throw new ContractError("USER_REFS_VERSION", `Unknown user-reference bind recipe '${recipe.k}'.`);
  };
};

export { roleName } from "./user-caller.js";
