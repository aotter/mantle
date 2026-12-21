/**
 * Whether a transition check (ADR-0048) can let erasure's UPDATE through (ADR-0051, #2319). Erasure sets some columns
 * to NULL and keeps the rest; a check whose `when` can never be TRUE once those are NULL fails every erasure of a row it
 * guards, so generate refuses it. Each node's possible values are over-approximated with every other column unknown:
 * a check is refused only when TRUE is impossible, never because the analysis is unsure.
 */
import type { SqlNode } from "../model/SqlIr.js";

type Kind = "null" | "true" | "false" | "value";
type Kinds = ReadonlySet<Kind>;
const ANY: Kinds = new Set<Kind>(["null", "true", "false", "value"]);
const NON_NULL: Kind[] = ["true", "false", "value"];
const set = (...kinds: Kind[]): Kinds => new Set(kinds);
/** A non-boolean value (a literal 1, 'true', …) may read as either truth value in a boolean position. */
const truths = (k: Kind): (boolean | null)[] =>
  k === "null" ? [null] : k === "value" ? [true, false] : [k === "true"];
const fromTruth = (v: boolean | null): Kind => (v === null ? "null" : v ? "true" : "false");

const and = (a: boolean | null, b: boolean | null) =>
  a === false || b === false ? false : a === null || b === null ? null : true;
const or = (a: boolean | null, b: boolean | null) =>
  a === true || b === true ? true : a === null || b === null ? null : false;
const combine = (xs: Kinds[], f: (a: boolean | null, b: boolean | null) => boolean | null): Kinds =>
  xs.reduce((acc, next) => {
    const out = new Set<Kind>();
    for (const a of acc)
      for (const b of next) for (const x of truths(a)) for (const y of truths(b)) out.add(fromTruth(f(x, y)));
    return out;
  });
/** A strict operator or function: NULL when an operand may be NULL, any non-NULL value when all may be non-NULL. */
const strict = (xs: Kinds[]): Kinds => {
  const out = new Set<Kind>();
  if (xs.some(x => x.has("null"))) out.add("null");
  if (xs.every(x => [...x].some(k => k !== "null"))) NON_NULL.forEach(k => out.add(k));
  return out;
};

/** The functions a check may call (TransitionCheck grammar), all NULL on a NULL argument; any other is unknown. */
const STRICT_FUNCTIONS = new Set(["lower", "upper", "length", "abs"]);

function kinds(n: SqlNode | undefined, cleared: ReadonlySet<string>, matched: ReadonlySet<string>): Kinds {
  if (!n || typeof n !== "object") return ANY;
  const at = (x: SqlNode | undefined) => kinds(x, cleared, matched);
  if (n.ColumnRef) {
    const parts: string[] = (n.ColumnRef.fields ?? []).map((f: SqlNode) => String(f?.String?.sval ?? ""));
    const [row, column] = parts.map(p => p.toLowerCase());
    // erasure's WHERE matched the row on these columns, so their old values are set
    if (parts.length === 2 && row === "new" && cleared.has(column!)) return set("null");
    if (parts.length === 2 && row === "old" && matched.has(column!)) return set("value");
    return ANY;
  }
  if (n.A_Const) {
    const c = n.A_Const;
    if (c.isnull === true) return set("null");
    if (c.boolval !== undefined) return set(c.boolval.boolval === true ? "true" : "false");
    return set("value");
  }
  if (n.NullTest) {
    const arg = at(n.NullTest.arg),
      isNull = n.NullTest.nulltesttype === "IS_NULL";
    const out = new Set<Kind>();
    if (arg.has("null")) out.add(isNull ? "true" : "false");
    if ([...arg].some(k => k !== "null")) out.add(isNull ? "false" : "true");
    return out;
  }
  if (n.BooleanTest) {
    const test = String(n.BooleanTest.booltesttype);
    const holds = (v: boolean | null) =>
      test === "IS_TRUE"
        ? v === true
        : test === "IS_NOT_TRUE"
          ? v !== true
          : test === "IS_FALSE"
            ? v === false
            : test === "IS_NOT_FALSE"
              ? v !== false
              : test === "IS_UNKNOWN"
                ? v === null
                : v !== null;
    return new Set([...at(n.BooleanTest.arg)].flatMap(truths).map(v => fromTruth(holds(v))));
  }
  if (n.BoolExpr) {
    const args: Kinds[] = (n.BoolExpr.args ?? []).map(at);
    if (n.BoolExpr.boolop === "AND_EXPR") return combine(args, and);
    if (n.BoolExpr.boolop === "OR_EXPR") return combine(args, or);
    if (n.BoolExpr.boolop === "NOT_EXPR")
      return new Set([...(args[0] ?? ANY)].flatMap(truths).map(v => fromTruth(v === null ? null : !v)));
    return ANY;
  }
  if (n.A_Expr) {
    const e = n.A_Expr;
    // IS [NOT] DISTINCT FROM is never NULL; it is decided when each side is known NULL or known set
    if (e.kind === "AEXPR_DISTINCT" || e.kind === "AEXPR_NOT_DISTINCT") {
      const [l, r] = [at(e.lexpr), at(e.rexpr)];
      const onlyNull = (x: Kinds) => x.size === 1 && x.has("null");
      const same =
        onlyNull(l) && onlyNull(r)
          ? true
          : (onlyNull(l) && !r.has("null")) || (onlyNull(r) && !l.has("null"))
            ? false
            : null;
      return same === null ? set("true", "false") : set(fromTruth(same === (e.kind === "AEXPR_NOT_DISTINCT")));
    }
    // A plain operator or pattern match is NULL on any NULL operand.
    if (e.kind === "AEXPR_OP" || e.kind === "AEXPR_LIKE" || e.kind === "AEXPR_ILIKE")
      return strict([e.lexpr, e.rexpr].filter(Boolean).map(at));
    // IN, BETWEEN, ANY, ALL and the rest are NULL on a NULL left side; otherwise a NULL in the list need not decide it.
    const left = at(e.lexpr);
    return [...left].every(k => k === "null") ? set("null") : ANY;
  }
  if (n.TypeCast) return strict([at(n.TypeCast.arg)]);
  if (n.CoalesceExpr) {
    const args: Kinds[] = (n.CoalesceExpr.args ?? []).map(at);
    const out = new Set<Kind>();
    for (const a of args) for (const k of a) if (k !== "null") out.add(k);
    if (args.every(a => a.has("null"))) out.add("null");
    return out;
  }
  if (n.CaseExpr) {
    const out = new Set<Kind>();
    for (const w of n.CaseExpr.args ?? []) for (const k of at(w.CaseWhen?.result)) out.add(k);
    for (const k of n.CaseExpr.defresult ? at(n.CaseExpr.defresult) : set("null")) out.add(k);
    return out;
  }
  if (n.FuncCall) {
    const name = String((n.FuncCall.funcname ?? []).at(-1)?.String?.sval ?? "").toLowerCase();
    return STRICT_FUNCTIONS.has(name) ? strict((n.FuncCall.args ?? []).map(at)) : ANY;
  }
  return ANY;
}

/**
 * True when `when` can be TRUE with every column in `cleared` (lower case) NULL on the new row and every column in
 * `matched` (lower case) set on the old one.
 */
export function allowsCleared(when: SqlNode, cleared: ReadonlySet<string>, matched: ReadonlySet<string>): boolean {
  const k = kinds(when, cleared, matched);
  return k.has("true") || k.has("value");
}
