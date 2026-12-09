/** Builders for the IR nodes Core writes itself (policy fills, Store's JSON converter, the runner's pre-reads, the TTL sweep). */
import type { SqlNode as N } from "../../spec/domain/index.js";

export const S = (s: string) => ({ String: { sval: s } });
/** `ref("t", "id")` is `t.id`. */
export const ref = (...f: string[]): N => ({ ColumnRef: { fields: f.map(S) } });
export const op = (o: string, l: N, r: N): N => ({ A_Expr: { kind: "AEXPR_OP", name: [S(o)], lexpr: l, rexpr: r } });
/** Integers past int32 must be `fval` in libpg-query's shape; 0 must keep its `ival` key. */
export const num = (n: number): N =>
  Number.isSafeInteger(n) && Math.abs(n) < 2 ** 31
    ? { A_Const: { ival: { ival: n } } }
    : { A_Const: { fval: { fval: String(n) } } };
export const target = (val: N, name?: string): N => ({ ResTarget: name ? { name, val } : { val } });

/** Nodes that print as one unit on both engines; anything else is an expression a printer must parenthesize as an operand. */
const ATOMIC = new Set([
  "ColumnRef",
  "A_Const",
  "ParamRef",
  "FuncCall",
  "TypeCast",
  "CaseExpr",
  "CoalesceExpr",
  "MinMaxExpr",
  "RowExpr",
  "Raw",
]);
const atomic = (x: N | undefined) =>
  !x ||
  typeof x !== "object" ||
  Object.keys(x).some(k => ATOMIC.has(k)) ||
  (x.SubLink && ["EXPR_SUBLINK", "ARRAY_SUBLINK"].includes(x.SubLink.subLinkType));
/** `x` in parentheses: the printers' `Raw` prints its parts inside `( )`. */
export const paren = (x: N | undefined) => (atomic(x) ? x : { Raw: { parts: [x] } });

/**
 * An operator, test or `IN (subquery)` with each non-atomic operand in parentheses. pgsql-deparser prints the operands of BETWEEN,
 * LIKE, IN and IS as written, so a nested condition there would read as another expression (SQLite groups `a BETWEEN 0 AND b IN
 * (...)` left to right) or not parse (PostgreSQL). Both printers pass every A_Expr, NullTest, BooleanTest and SubLink through it.
 */
export function parenthesized(key: "A_Expr" | "NullTest" | "BooleanTest" | "SubLink", n: N): N {
  if (key === "NullTest" || key === "BooleanTest") return { ...n, arg: paren(n.arg) };
  if (key === "SubLink") return n.testexpr ? { ...n, testexpr: paren(n.testexpr) } : n;
  const r = n.rexpr;
  const rexpr = r?.List
    ? { List: { ...r.List, items: r.List.items.map(paren) } }
    : r?.FuncCall && r.FuncCall.funcname?.at(-1)?.String?.sval === "like_escape"
      ? { FuncCall: { ...r.FuncCall, args: r.FuncCall.args?.map(paren) } }
      : paren(r);
  return { ...n, ...(n.lexpr ? { lexpr: paren(n.lexpr) } : {}), ...(r ? { rexpr } : {}) };
}

/** The table a write statement targets, lower-cased, or undefined for a read. */
export function writeTarget(ast: N): string | undefined {
  const node = ast as Record<string, { relation?: { relname?: string } }>;
  const stmt = node.InsertStmt ?? node.UpdateStmt ?? node.DeleteStmt;
  return stmt?.relation?.relname?.toLowerCase();
}

export const q = (id: string) => `"${id.replace(/"/g, '""')}"`;
export const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Wrap a trigger expression AST in a single-target SELECT so dialect deparsers can print it. */
export const triggerSelectAst = (expr: N): N => ({
  SelectStmt: {
    targetList: [{ ResTarget: { val: expr } }],
    limitOption: "LIMIT_OPTION_DEFAULT",
    op: "SETOP_NONE",
  },
});

/** Canonical shortest IEEE-754 float8 SQL literal so SQLite (`sqlite3AtoF`) and PostgreSQL (`float8`) parse identical values. */
export function canonicalFloatSql(raw: string): string {
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  const text = String(n);
  return /[.eE]/.test(text) ? text : `${text}.0`;
}

/** Format a trigger `OLD.<col>` / `NEW.<col>` ColumnRef as double-quoted `OLD."col"` / `NEW."col"`, or `undefined`. */
export function formatTriggerRowRef(node: N): string | undefined {
  const f = node.fields;
  if (f?.length === 2 && f[0]?.String?.sval && f[1]?.String?.sval) {
    const qual = String(f[0].String.sval).toLowerCase();
    if (qual === "old" || qual === "new") {
      return `${qual.toUpperCase()}.${q(String(f[1].String.sval))}`;
    }
  }
  return undefined;
}
