/**
 * ADR-0048: pure domain validation, static type/nullability inference, and collision-free
 * physical DDL naming for named `Schema.spec.transitionChecks` and database-event Triggers.
 *
 * Pure module: no parser import, no I/O, no runtime side effects.
 */
import { encodeDate, encodeTimestamptz } from "../../../../kernel/scalars.js";
import type { DbTriggerEvent, JsonSchema } from "../model/ManifestGrammar.js";
import { CHECK_FUNCTIONS, notNullColumns, storageColumns, type SqlNode, type SqlSchemaDef } from "../model/SqlIr.js";
import { fnv } from "./PlanFingerprint.js";
import { lookupLocalRef } from "./RootRefChain.js";
import { parseNumeric } from "./SqlTypes.js";

/** Native & internal storage columns that `insert.values` may never supply (compiler fills or forbids them). */
export const RESERVED_DB_TRIGGER_TARGET_COLUMNS: ReadonlySet<string> = new Set([
  "_rid",
  "id",
  "version",
  "created_at",
  "updated_at",
  "author_id",
  "status",
  "published_at",
]);

/** Safe identifier format for `Schema.spec.transitionChecks[].name`. */
export const TRANSITION_CHECK_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

const MAX_IDENT_BYTES = 63;
const UTF8 = new TextEncoder();

function sanitizeIdent(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_]/g, "_");
}

function fitIdent(prefix: string, suffix: string): string {
  const full = `${prefix}_${suffix}`;
  if (UTF8.encode(full).length <= MAX_IDENT_BYTES) return full;
  const suffixBytes = UTF8.encode(`_${suffix}`).length;
  const maxPrefixBytes = Math.max(1, MAX_IDENT_BYTES - suffixBytes);
  let cut = prefix;
  while (UTF8.encode(cut).length > maxPrefixBytes) {
    cut = cut.slice(0, -1);
  }
  return `${cut}_${suffix}`;
}

/** Deterministic, collision-free, <= 63-byte physical DDL names for a Schema transition check. */
export function transitionCheckIdent(schema: string, name: string): { readonly trigger: string; readonly fn: string } {
  const hash = fnv(JSON.stringify(["tchk", schema.toLowerCase(), name.toLowerCase()]));
  const base = `${sanitizeIdent(schema)}_${sanitizeIdent(name)}`;
  return {
    trigger: fitIdent(`_mantle_tchk_${base}`, hash),
    fn: fitIdent(`_mantle_tchk_fn_${base}`, hash),
  };
}

/** Deterministic, collision-free, <= 63-byte physical DDL names for a database-event Trigger. */
export function dbTriggerIdent(
  triggerName: string,
  sourceSchema: string,
  event?: DbTriggerEvent,
): { readonly trigger: string; readonly fn: string } {
  const hash = fnv(JSON.stringify(["dbt", triggerName.toLowerCase(), sourceSchema.toLowerCase()]));
  const base = sanitizeIdent(triggerName);
  const evSuffix = event ? `_${event[0]}` : "";
  return {
    trigger: fitIdent(`_mantle_dbt_${base}`, `${hash}${evSuffix}`),
    fn: fitIdent(`_mantle_dbt_fn_${base}`, hash),
  };
}

/** Generate a PostgreSQL dollar-quote delimiter guaranteed not to appear in `body`. */
export function safeDollarTag(body: string): string {
  let tag = `$mantle_${fnv(body)}$`;
  while (body.includes(tag)) {
    tag = `$mantle_${fnv(tag + body)}$`;
  }
  return tag;
}

/** Strip parser source `location` fields so IR is deterministic across whitespace/offset edits. */
export function stripLocations<T>(node: T): T {
  if (Array.isArray(node)) return node.map(stripLocations) as T;
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "location") continue;
    out[k] = stripLocations(v);
  }
  return out as T;
}

export interface ExprTypeInfo {
  /** Mantle type ("text" | "integer" | "real" | "bool" | "json" | "timestamptz" | "date" | "numeric(p,s)" | "native" | "null"). */
  readonly type: string;
  readonly nullable: boolean;
  /** True when the expression is the literal integer/decimal 0 (safe with numeric(p,s)). */
  readonly isZeroLiteral?: boolean;
}

export interface ExprCheckOptions {
  readonly sourceSchemaName: string;
  readonly sourceSchema: SqlSchemaDef;
  readonly allowOld: boolean;
  readonly allowNew: boolean;
  readonly contextLabel: string;
}

export type ExprCheckResult =
  | { readonly ok: true; readonly info: ExprTypeInfo }
  | { readonly ok: false; readonly message: string };

const COMPARISONS = new Set(["=", "<>", "!=", "<", "<=", ">", ">="]);
const ARITH_OPS = new Set(["+", "-"]);

function isColumnNonNull(schema: SqlSchemaDef, col: string): boolean {
  if (col === "id" || col === "version" || col === "created_at" || col === "updated_at") return true;
  if (schema.publishing && col === "status") return true;
  if (col === schema.scope) return true;
  return notNullColumns(schema).has(col);
}

function isNumericFamily(t: string): boolean {
  return t === "integer" || t === "real" || !!parseNumeric(t);
}

/** Whether two scalar types can be compared or combined in COALESCE / CASE without SQLite/PG divergence. */
function typesCompatible(a: ExprTypeInfo, b: ExprTypeInfo): string | undefined {
  if (a.type === "null" || b.type === "null") return undefined;
  if (a.type === "native" || b.type === "native") {
    return a.type === "native" && b.type === "native"
      ? undefined
      : "native temporal columns (created_at, updated_at) cannot be compared against literals or non-temporal columns";
  }
  if (a.type === "json" || b.type === "json") {
    return "json columns cannot be compared across engines (SQLite stores text while PostgreSQL normalizes jsonb); use IS [NOT] NULL only";
  }
  if (a.type === b.type) return undefined;
  const aNum = parseNumeric(a.type);
  const bNum = parseNumeric(b.type);
  if (aNum || bNum) {
    // SQLite stores numeric(p,s) as scaled integer; only exact same (p,s) or literal 0 matches both engines.
    if (aNum && bNum) return `cannot mix ${a.type} with ${b.type} (different precision/scale)`;
    const other = aNum ? b : a;
    if (other.isZeroLiteral) return undefined;
    return `cannot compare or combine ${aNum ? a.type : b.type} with ${other.type} literal/column (SQLite scales numeric(p,s) as integers)`;
  }
  return `incompatible types '${a.type}' and '${b.type}'`;
}

function commonType(a: ExprTypeInfo, b: ExprTypeInfo): string {
  if (a.type === "null") return b.type;
  if (b.type === "null") return a.type;
  if (a.type === b.type) return a.type;
  if (parseNumeric(a.type)) return a.type;
  if (parseNumeric(b.type)) return b.type;
  return a.type;
}

/** Reject PG-only numeric literal spellings (`0b..`, `0o..`, `0x..`, `1_000`) using real PostgreSQL lexer tokens. */
export function nonDecimalTokenProblem(
  tokens: readonly { readonly tokenName: string; readonly text: string }[],
): string | undefined {
  for (const token of tokens) {
    if (token.tokenName === "ICONST") {
      if (!/^\d+$/.test(token.text)) {
        return `unsupported numeric literal '${token.text}' (use plain decimal digits without base prefixes or underscores)`;
      }
    } else if (token.tokenName === "FCONST") {
      if (!/^(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(token.text)) {
        return `unsupported numeric literal '${token.text}' (use plain decimal digits without base prefixes or underscores)`;
      }
    }
  }
  return undefined;
}

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

/**
 * Check whether an expression is valid in a trigger `when` or `insert.values` context.
 * Mutates `ColumnRef.fields` in place to normalize `[old|new, physicalLowercaseColumn]`.
 */
export function checkTriggerExpr(
  node: SqlNode | undefined,
  opts: ExprCheckOptions,
  nullableMap?: WeakMap<SqlNode, boolean>,
  evalCache: EvalCache = new WeakMap(),
): ExprCheckResult {
  const columns = storageColumns(opts.sourceSchema);
  const fail = (message: string): ExprCheckResult => ({ ok: false, message: `${opts.contextLabel}: ${message}` });

  const record = (n: SqlNode, res: ExprCheckResult): ExprCheckResult => {
    if (res.ok && nullableMap) nullableMap.set(n, res.info.nullable);
    return res;
  };

  const visit = (n: SqlNode | undefined, allowNativeTemporal: boolean): ExprCheckResult => {
    if (!n || typeof n !== "object") return fail("expression is empty");
    const res = visitNode(n, allowNativeTemporal);
    return record(n, res);
  };

  const visitNode = (n: SqlNode, allowNativeTemporal: boolean): ExprCheckResult => {
    if (n.A_Const) {
      const c = n.A_Const;
      if (c.isnull === true) return { ok: true, info: { type: "null", nullable: true } };
      if (c.sval !== undefined) return { ok: true, info: { type: "text", nullable: false } };
      if (c.ival !== undefined) {
        const val = c.ival.ival ?? 0;
        return { ok: true, info: { type: "integer", nullable: false, isZeroLiteral: val === 0 } };
      }
      if (c.fval !== undefined) {
        const raw = String(c.fval.fval);
        if (/^-?\d+$/.test(raw)) {
          const big = BigInt(raw);
          if (big < INT64_MIN || big > INT64_MAX) {
            return fail(`integer literal '${raw}' exceeds signed 64-bit integer range`);
          }
          return { ok: true, info: { type: "integer", nullable: false, isZeroLiteral: big === 0n } };
        }
        // Only plain decimal floats are portable across PostgreSQL and SQLite (refuse 0b/0o/0x/underscore literals).
        if (!/^-?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$/.test(raw)) {
          return fail(`unsupported numeric literal '${raw}' (use plain decimal digits)`);
        }
        const num = Number(raw);
        if (!Number.isFinite(num)) return fail(`numeric literal '${raw}' is not finite`);
        const mantissa = raw.split(/[eE]/)[0] ?? "";
        if (num === 0 && /[1-9]/.test(mantissa)) {
          return fail(`numeric literal '${raw}' underflows float8`);
        }
        return { ok: true, info: { type: "real", nullable: false, isZeroLiteral: num === 0 } };
      }
      if (c.boolval !== undefined) return { ok: true, info: { type: "bool", nullable: false } };
      return fail("unsupported constant literal");
    }

    if (n.ColumnRef) {
      const fields: SqlNode[] = n.ColumnRef.fields ?? [];
      if (fields.length !== 2 || !fields[0]?.String?.sval || !fields[1]?.String?.sval) {
        return fail("qualify every column with OLD.<column> or NEW.<column>");
      }
      const qualifier = String(fields[0].String.sval).toLowerCase();
      if (qualifier !== "old" && qualifier !== "new") {
        return fail(`column qualifier '${fields[0].String.sval}' must be OLD or NEW`);
      }
      if (qualifier === "old" && !opts.allowOld) {
        return fail("OLD.<column> is not available on INSERT events");
      }
      if (qualifier === "new" && !opts.allowNew) {
        return fail("NEW.<column> is not available on DELETE events");
      }
      const rawCol = String(fields[1].String.sval);
      const col = rawCol.toLowerCase();
      if (col === "_rid") {
        return fail("internal column '_rid' cannot be referenced");
      }
      const colType = columns.get(col);
      if (!colType) {
        return fail(`'${rawCol}' is not a column of Schema '${opts.sourceSchemaName}'`);
      }
      if (colType === "native" && !allowNativeTemporal) {
        return fail(`native temporal column '${rawCol}' is only permitted in IS [NOT] NULL and IS [NOT] DISTINCT FROM`);
      }
      // Normalize qualifier & physical column name in place so both PG and SQLite emit exact quoted columns.
      fields[0] = { String: { sval: qualifier } };
      fields[1] = { String: { sval: col } };
      return {
        ok: true,
        info: { type: colType, nullable: !isColumnNonNull(opts.sourceSchema, col) },
      };
    }

    if (n.BoolExpr) {
      const args: SqlNode[] = n.BoolExpr.args ?? [];
      if (!args.length) return fail("empty boolean expression");
      let nullable = false;
      for (const arg of args) {
        const res = visit(arg, false);
        if (!res.ok) return res;
        if (res.info.type !== "bool") {
          return fail(`boolean operator requires boolean operands, got '${res.info.type}'`);
        }
        nullable ||= res.info.nullable;
      }
      return { ok: true, info: { type: "bool", nullable } };
    }

    if (n.BooleanTest) {
      if (n.BooleanTest.booltesttype === "IS_UNKNOWN" || n.BooleanTest.booltesttype === "IS_NOT_UNKNOWN") {
        return fail("use IS NULL / IS NOT NULL instead of IS [NOT] UNKNOWN (unsupported in SQLite)");
      }
      const res = visit(n.BooleanTest.arg, false);
      if (!res.ok) return res;
      if (res.info.type !== "bool") {
        return fail(`boolean test requires a boolean operand, got '${res.info.type}'`);
      }
      return { ok: true, info: { type: "bool", nullable: false } };
    }

    if (n.NullTest) {
      const res = visit(n.NullTest.arg, true);
      if (!res.ok) return res;
      return { ok: true, info: { type: "bool", nullable: false } };
    }

    if (n.A_Expr) {
      const e = n.A_Expr;
      if (e.kind === "AEXPR_DISTINCT" || e.kind === "AEXPR_NOT_DISTINCT") {
        const left = visit(e.lexpr, true);
        if (!left.ok) return left;
        const right = visit(e.rexpr, true);
        if (!right.ok) return right;
        const problem = typesCompatible(left.info, right.info);
        if (problem) return fail(problem);
        return { ok: true, info: { type: "bool", nullable: false } };
      }

      if (e.kind === "AEXPR_IN") {
        const left = visit(e.lexpr, false);
        if (!left.ok) return left;
        if (left.info.type === "null") {
          return fail("left operand of IN cannot be untyped NULL");
        }
        const items: SqlNode[] = e.rexpr?.List?.items ?? [];
        if (!items.length) return fail("IN requires a non-empty list of expressions");
        let nullable = left.info.nullable;
        for (const item of items) {
          const r = visit(item, false);
          if (!r.ok) return r;
          if (r.info.type === "null") {
            return fail("IN list items cannot be untyped NULL; use IS [NOT] NULL instead");
          }
          const problem = typesCompatible(left.info, r.info);
          if (problem) return fail(problem);
          nullable ||= r.info.nullable;
        }
        return { ok: true, info: { type: "bool", nullable } };
      }

      if (e.kind === "AEXPR_BETWEEN" || e.kind === "AEXPR_NOT_BETWEEN") {
        const left = visit(e.lexpr, false);
        if (!left.ok) return left;
        if (left.info.type === "null") {
          return fail("left operand of BETWEEN cannot be untyped NULL");
        }
        const items: SqlNode[] = e.rexpr?.List?.items ?? [];
        if (items.length !== 2) return fail("BETWEEN requires lower and upper bounds");
        let nullable = left.info.nullable;
        for (const bound of items) {
          const r = visit(bound, false);
          if (!r.ok) return r;
          if (r.info.type === "null") {
            return fail("BETWEEN bounds cannot be untyped NULL");
          }
          const problem = typesCompatible(left.info, r.info);
          if (problem) return fail(problem);
          nullable ||= r.info.nullable;
        }
        return { ok: true, info: { type: "bool", nullable } };
      }

      if (e.kind === "AEXPR_OP") {
        if (!Array.isArray(e.name) || e.name.length !== 1 || !e.name[0]?.String?.sval) {
          return fail("schema-qualified or invalid operator is not allowed");
        }
        const op = e.name[0].String.sval;
        if (!e.lexpr && (op === "+" || op === "-")) {
          const r = visit(e.rexpr, false);
          if (!r.ok) return r;
          if (!isNumericFamily(r.info.type)) {
            return fail(`unary '${op}' requires a numeric operand, got '${r.info.type}'`);
          }
          return r;
        }
        if (e.lexpr && e.rexpr && COMPARISONS.has(op)) {
          const left = visit(e.lexpr, false);
          if (!left.ok) return left;
          const right = visit(e.rexpr, false);
          if (!right.ok) return right;
          if (left.info.type === "null" || right.info.type === "null") {
            return fail("use IS NULL / IS NOT NULL or IS [NOT] DISTINCT FROM instead of comparing with NULL");
          }
          const problem = typesCompatible(left.info, right.info);
          if (problem) return fail(problem);
          return { ok: true, info: { type: "bool", nullable: left.info.nullable || right.info.nullable } };
        }
        if (e.lexpr && e.rexpr && ARITH_OPS.has(op)) {
          const left = visit(e.lexpr, false);
          if (!left.ok) return left;
          const right = visit(e.rexpr, false);
          if (!right.ok) return right;
          if (left.info.type !== "integer" || right.info.type !== "integer") {
            return fail(
              `operator '${op}' requires integer operands in trigger expressions, got '${left.info.type}' and '${right.info.type}'`,
            );
          }
          return {
            ok: true,
            info: {
              type: "integer",
              nullable: left.info.nullable || right.info.nullable,
            },
          };
        }
        return fail(`operator '${op ?? "unknown"}' is not allowed`);
      }

      return fail(`expression kind '${e.kind ?? "unknown"}' is not allowed`);
    }

    if (n.CoalesceExpr) {
      const args: SqlNode[] = n.CoalesceExpr.args ?? [];
      if (!args.length) return fail("COALESCE requires at least one argument");
      let combined: ExprTypeInfo | undefined;
      let anyNonNull = false;
      for (const arg of args) {
        const res = visit(arg, false);
        if (!res.ok) return res;
        if (!res.info.nullable) anyNonNull = true;
        if (!combined) {
          combined = res.info;
        } else if (combined.type === "json" && res.info.type === "json") {
          combined = { type: "json", nullable: combined.nullable && res.info.nullable };
        } else {
          const problem = typesCompatible(combined, res.info);
          if (problem) return fail(`COALESCE: ${problem}`);
          combined = {
            type: commonType(combined, res.info),
            nullable: combined.nullable && res.info.nullable,
          };
        }
      }
      if (!combined || combined.type === "null") {
        return fail("COALESCE must produce a typed non-null value");
      }
      return { ok: true, info: { type: combined.type, nullable: !anyNonNull } };
    }

    if (n.CaseExpr) {
      const c = n.CaseExpr;
      const argRes = c.arg ? visit(c.arg, false) : undefined;
      if (argRes && !argRes.ok) return argRes;
      if (argRes && argRes.info.type === "null") {
        return fail("simple CASE selector cannot be untyped NULL; use searched CASE WHEN ... instead");
      }
      const whens: SqlNode[] = c.args ?? [];
      if (!whens.length) return fail("CASE requires at least one WHEN branch");
      let resultType: ExprTypeInfo | undefined;
      let nullable = false;
      let reachedUnconditional = false;
      const selectorVal = c.arg ? evalStaticScalar(c.arg, evalCache) : undefined;
      for (const w of whens) {
        const cw = w.CaseWhen;
        if (!cw) return fail("invalid CASE branch");
        const cond = visit(cw.expr, false);
        if (!cond.ok) return cond;
        if (argRes) {
          if (cond.info.type === "null") {
            return fail("simple CASE WHEN value cannot be untyped NULL; use searched CASE WHEN <col> IS NULL instead");
          }
          const p = typesCompatible(argRes.info, cond.info);
          if (p) return fail(`CASE WHEN: ${p}`);
        } else if (cond.info.type !== "bool") {
          return fail(`CASE WHEN requires a boolean condition, got '${cond.info.type}'`);
        }
        const thenRes = visit(cw.result, false);
        if (!thenRes.ok) return thenRes;
        const match = evalCaseBranchMatch(c.arg !== undefined, selectorVal, cw.expr, evalCache);
        if (!reachedUnconditional && match !== false) {
          nullable ||= thenRes.info.nullable;
        }
        if (match === true) reachedUnconditional = true;
        if (!resultType) {
          resultType = thenRes.info;
        } else if (resultType.type === "json" && thenRes.info.type === "json") {
          resultType = { type: "json", nullable };
        } else {
          const p = typesCompatible(resultType, thenRes.info);
          if (p) return fail(`CASE THEN: ${p}`);
          resultType = { type: commonType(resultType, thenRes.info), nullable };
        }
      }
      if (c.defresult) {
        const elseRes = visit(c.defresult, false);
        if (!elseRes.ok) return elseRes;
        if (!reachedUnconditional) {
          nullable ||= elseRes.info.nullable;
        }
        if (resultType) {
          if (resultType.type === "json" && elseRes.info.type === "json") {
            resultType = { type: "json", nullable };
          } else {
            const p = typesCompatible(resultType, elseRes.info);
            if (p) return fail(`CASE ELSE: ${p}`);
            resultType = { type: commonType(resultType, elseRes.info), nullable };
          }
        } else {
          resultType = elseRes.info;
        }
      } else if (!reachedUnconditional) {
        nullable = true;
      }
      if (!resultType || resultType.type === "null") {
        return fail("CASE must produce a typed value");
      }
      return { ok: true, info: { type: resultType.type, nullable } };
    }

    if (n.FuncCall) {
      const fc = n.FuncCall;
      if (fc.agg_star || fc.agg_distinct || fc.over || fc.agg_order || fc.agg_filter || fc.func_variadic) {
        return fail("aggregates and window functions are not allowed");
      }
      const parts: string[] = (fc.funcname ?? []).map((x: SqlNode) => x?.String?.sval).filter(Boolean);
      if (parts.length !== 1) {
        return fail(`function '${parts.join(".") || "unknown"}' is not allowed`);
      }
      const fnName = parts[0]!.toLowerCase();
      const spec = CHECK_FUNCTIONS.get(fnName);
      if (!spec) {
        return fail(
          `function '${fnName}()' is not allowed (only ${[...CHECK_FUNCTIONS.keys()].join(", ")} are permitted)`,
        );
      }
      const args: SqlNode[] = fc.args ?? [];
      if (args.length !== 1) return fail(`${fnName}() takes 1 argument`);
      const arg = visit(args[0], false);
      if (!arg.ok) return arg;
      if (!spec.takes.includes(arg.info.type)) {
        return fail(`${fnName}() requires ${spec.takes.join(" or ")}, got '${arg.info.type}'`);
      }
      return {
        ok: true,
        info: {
          type: spec.returns === "argument" ? arg.info.type : spec.returns,
          nullable: arg.info.nullable,
        },
      };
    }

    if (n.TypeCast) {
      return fail("CAST / '::' type casts are not allowed in trigger expressions");
    }
    if (n.SubLink) {
      return fail("subqueries are not allowed in trigger expressions");
    }
    if (n.ParamRef) {
      return fail("parameters are not allowed in trigger expressions");
    }
    return fail(`unsupported SQL construct '${Object.keys(n)[0] ?? "unknown"}'`);
  };

  return visit(node, false);
}

/** Validate a statically boolean `when` expression (transitionCheck or DB Trigger). */
export function validateBooleanTriggerExpr(node: SqlNode | undefined, opts: ExprCheckOptions): string | undefined {
  const res = checkTriggerExpr(node, opts);
  if (!res.ok) return res.message;
  if (res.info.type !== "bool") {
    return `${opts.contextLabel}: 'when' must be a boolean expression, got '${res.info.type}'`;
  }
  return undefined;
}

type EvalCache = WeakMap<SqlNode, StaticLiteral | undefined>;

function equalStaticScalars(a: StaticLiteral, b: StaticLiteral): boolean | undefined {
  if (a.kind === "null" || b.kind === "null") return undefined;
  if (a.kind === "boolean" && b.kind === "boolean") return a.value === b.value;
  if (a.kind === "string" && b.kind === "string") return a.value === b.value;
  if (a.kind === "integer" && b.kind === "integer") return a.big === b.big;
  if (a.kind === "real" && b.kind === "real") return a.num === b.num;
  return undefined;
}

/** Collation-independent ordering for constant scalars; strings return `undefined` (PG literal ordering depends on DB locale). */
function orderStaticScalars(a: StaticLiteral, b: StaticLiteral): -1 | 0 | 1 | undefined {
  if (a.kind === "null" || b.kind === "null" || a.kind === "string" || b.kind === "string") return undefined;
  if (a.kind === "boolean" && b.kind === "boolean") return a.value === b.value ? 0 : a.value ? 1 : -1;
  if (a.kind === "integer" && b.kind === "integer") return a.big < b.big ? -1 : a.big > b.big ? 1 : 0;
  if (a.kind === "real" && b.kind === "real") return a.num < b.num ? -1 : a.num > b.num ? 1 : 0;
  return undefined;
}

/** Evaluate a constant trigger SQL expression under shared SQLite/PG semantics (memoized per AST node), or `undefined` if dynamic. */
function evalStaticScalar(node: SqlNode | undefined, cache: EvalCache): StaticLiteral | undefined {
  if (!node || typeof node !== "object") return undefined;
  if (cache.has(node)) return cache.get(node);
  const result = evalStaticScalarUncached(node, cache);
  cache.set(node, result);
  return result;
}

function evalStaticScalarUncached(node: SqlNode, cache: EvalCache): StaticLiteral | undefined {
  const direct = extractDirectLiteral(node);
  if (direct) return direct;
  if (node.BoolExpr) {
    const op = node.BoolExpr.boolop;
    const args: SqlNode[] = node.BoolExpr.args ?? [];
    if (op === "NOT_EXPR" && args.length === 1) {
      const v = evalStaticScalar(args[0], cache);
      if (!v) return undefined;
      if (v.kind === "null") return v;
      return v.kind === "boolean" ? { kind: "boolean", value: !v.value } : undefined;
    }
    if (op === "AND_EXPR") {
      let sawNull = false;
      let sawDynamic = false;
      for (const arg of args) {
        const v = evalStaticScalar(arg, cache);
        if (v?.kind === "boolean" && !v.value) return { kind: "boolean", value: false };
        if (!v) sawDynamic = true;
        else if (v.kind === "null") sawNull = true;
        else if (v.kind !== "boolean") return undefined;
      }
      if (sawDynamic) return undefined;
      return sawNull ? { kind: "null" } : { kind: "boolean", value: true };
    }
    if (op === "OR_EXPR") {
      let sawNull = false;
      let sawDynamic = false;
      for (const arg of args) {
        const v = evalStaticScalar(arg, cache);
        if (v?.kind === "boolean" && v.value) return { kind: "boolean", value: true };
        if (!v) sawDynamic = true;
        else if (v.kind === "null") sawNull = true;
        else if (v.kind !== "boolean") return undefined;
      }
      if (sawDynamic) return undefined;
      return sawNull ? { kind: "null" } : { kind: "boolean", value: false };
    }
    return undefined;
  }
  if (node.NullTest) {
    const v = evalStaticScalar(node.NullTest.arg, cache);
    if (!v) return undefined;
    const isNull = v.kind === "null";
    return { kind: "boolean", value: node.NullTest.nulltesttype === "IS_NULL" ? isNull : !isNull };
  }
  if (node.BooleanTest) {
    const v = evalStaticScalar(node.BooleanTest.arg, cache);
    if (!v) return undefined;
    const t = node.BooleanTest.booltesttype;
    const isTrue = v.kind === "boolean" && v.value;
    const isFalse = v.kind === "boolean" && !v.value;
    if (t === "IS_TRUE") return { kind: "boolean", value: isTrue };
    if (t === "IS_NOT_TRUE") return { kind: "boolean", value: !isTrue };
    if (t === "IS_FALSE") return { kind: "boolean", value: isFalse };
    if (t === "IS_NOT_FALSE") return { kind: "boolean", value: !isFalse };
    return undefined;
  }
  if (node.A_Expr) {
    const e = node.A_Expr;
    if (e.kind === "AEXPR_OP" && !e.lexpr) {
      const op = e.name?.[0]?.String?.sval;
      const r = evalStaticScalar(e.rexpr, cache);
      if (!r) return undefined;
      if (r.kind === "null") return r;
      if (op === "+") return r;
      if (op === "-") {
        if (r.kind === "integer") {
          const neg = -r.big;
          return neg >= INT64_MIN && neg <= INT64_MAX ? { kind: "integer", big: neg, num: Number(neg) } : undefined;
        }
        if (r.kind === "real") return { kind: "real", num: -r.num };
      }
      return undefined;
    }
    if (e.kind === "AEXPR_DISTINCT" || e.kind === "AEXPR_NOT_DISTINCT") {
      const l = evalStaticScalar(e.lexpr, cache);
      const r = evalStaticScalar(e.rexpr, cache);
      if (!l || !r) return undefined;
      const equal =
        l.kind === "null" && r.kind === "null"
          ? true
          : l.kind === "null" || r.kind === "null"
            ? false
            : equalStaticScalars(l, r);
      if (equal === undefined) return undefined;
      return { kind: "boolean", value: e.kind === "AEXPR_DISTINCT" ? !equal : equal };
    }
    if (e.kind === "AEXPR_OP" && e.lexpr && e.rexpr) {
      const op = e.name?.[0]?.String?.sval;
      const l = evalStaticScalar(e.lexpr, cache);
      const r = evalStaticScalar(e.rexpr, cache);
      if (!l || !r) return undefined;
      if (l.kind === "null" || r.kind === "null") return { kind: "null" };
      if (op === "=" || op === "<>" || op === "!=") {
        const eq = equalStaticScalars(l, r);
        return eq === undefined ? undefined : { kind: "boolean", value: op === "=" ? eq : !eq };
      }
      if (op && COMPARISONS.has(op)) {
        const cmp = orderStaticScalars(l, r);
        if (cmp === undefined) return undefined;
        const ok = op === "<" ? cmp < 0 : op === "<=" ? cmp <= 0 : op === ">" ? cmp > 0 : cmp >= 0;
        return { kind: "boolean", value: ok };
      }
      if ((op === "+" || op === "-") && l.kind === "integer" && r.kind === "integer") {
        const val = op === "+" ? l.big + r.big : l.big - r.big;
        return val >= INT64_MIN && val <= INT64_MAX ? { kind: "integer", big: val, num: Number(val) } : undefined;
      }
    }
    if (e.kind === "AEXPR_IN") {
      const l = evalStaticScalar(e.lexpr, cache);
      if (!l) return undefined;
      if (l.kind === "null") return { kind: "null" };
      const negated = e.name?.[0]?.String?.sval === "<>";
      let sawDynamic = false;
      let sawNull = false;
      for (const item of e.rexpr?.List?.items ?? []) {
        const r = evalStaticScalar(item, cache);
        if (!r) sawDynamic = true;
        else if (r.kind === "null") sawNull = true;
        else if (equalStaticScalars(l, r) === true) return { kind: "boolean", value: !negated };
      }
      if (sawDynamic) return undefined;
      return sawNull ? { kind: "null" } : { kind: "boolean", value: negated };
    }
    if (e.kind === "AEXPR_BETWEEN" || e.kind === "AEXPR_NOT_BETWEEN") {
      const l = evalStaticScalar(e.lexpr, cache);
      const items: SqlNode[] = e.rexpr?.List?.items ?? [];
      if (!l || items.length !== 2) return undefined;
      if (l.kind === "null") return { kind: "null" };
      const lo = evalStaticScalar(items[0], cache);
      const hi = evalStaticScalar(items[1], cache);
      // SQL 3VL: `x BETWEEN lo AND hi` is `(x >= lo) AND (x <= hi)`; a FALSE side dominates NULL/dynamic.
      const loCmp = lo ? (lo.kind === "null" ? null : orderStaticScalars(l, lo)) : undefined;
      const hiCmp = hi ? (hi.kind === "null" ? null : orderStaticScalars(l, hi)) : undefined;
      const loOk: boolean | null | undefined = loCmp === null ? null : loCmp === undefined ? undefined : loCmp >= 0;
      const hiOk: boolean | null | undefined = hiCmp === null ? null : hiCmp === undefined ? undefined : hiCmp <= 0;
      const inside: boolean | null | undefined =
        loOk === false || hiOk === false
          ? false
          : loOk === true && hiOk === true
            ? true
            : loOk === undefined || hiOk === undefined
              ? undefined
              : null;
      if (inside === undefined) return undefined;
      if (inside === null) return { kind: "null" };
      return { kind: "boolean", value: e.kind === "AEXPR_BETWEEN" ? inside : !inside };
    }
    return undefined;
  }
  if (node.CoalesceExpr) {
    for (const arg of node.CoalesceExpr.args ?? []) {
      const v = evalStaticScalar(arg, cache);
      if (!v) return undefined;
      if (v.kind !== "null") return v;
    }
    return { kind: "null" };
  }
  if (node.CaseExpr) {
    const hasSelector = node.CaseExpr.arg !== undefined;
    const selectorVal = hasSelector ? evalStaticScalar(node.CaseExpr.arg, cache) : undefined;
    for (const w of node.CaseExpr.args ?? []) {
      const cw = w?.CaseWhen;
      if (!cw) return undefined;
      const match = evalCaseBranchMatch(hasSelector, selectorVal, cw.expr, cache);
      if (match === undefined) return undefined;
      if (match) return evalStaticScalar(cw.result, cache);
    }
    return node.CaseExpr.defresult ? evalStaticScalar(node.CaseExpr.defresult, cache) : { kind: "null" };
  }
  if (node.FuncCall) {
    const fn = node.FuncCall.funcname?.[0]?.String?.sval?.toLowerCase();
    const arg = node.FuncCall.args?.length === 1 ? evalStaticScalar(node.FuncCall.args[0], cache) : undefined;
    if (!fn || !arg) return undefined;
    if (arg.kind === "null") return arg;
    if (fn === "lower" && arg.kind === "string") {
      return { kind: "string", value: arg.value.replace(/[A-Z]/g, c => c.toLowerCase()) };
    }
    if (fn === "upper" && arg.kind === "string") {
      return { kind: "string", value: arg.value.replace(/[a-z]/g, c => c.toUpperCase()) };
    }
    if (fn === "length" && arg.kind === "string") {
      const n = [...arg.value].length;
      return { kind: "integer", big: BigInt(n), num: n };
    }
    if (fn === "abs" && arg.kind === "integer") {
      const v = arg.big < 0n ? -arg.big : arg.big;
      return v <= INT64_MAX ? { kind: "integer", big: v, num: Number(v) } : undefined;
    }
    if (fn === "abs" && arg.kind === "real") {
      return { kind: "real", num: Math.abs(arg.num) };
    }
  }
  return undefined;
}

/** Shared reachability check for one CASE WHEN branch (handles searched and simple constant CASE). */
function evalCaseBranchMatch(
  hasSelector: boolean,
  selectorVal: StaticLiteral | undefined,
  cond: SqlNode | undefined,
  cache: EvalCache,
): boolean | undefined {
  if (!hasSelector) {
    const v = evalStaticScalar(cond, cache);
    if (!v) return undefined;
    if (v.kind === "null") return false;
    return v.kind === "boolean" ? v.value : undefined;
  }
  if (!selectorVal) return undefined;
  const w = evalStaticScalar(cond, cache);
  if (!w) return undefined;
  if (selectorVal.kind === "null" || w.kind === "null") return false;
  return equalStaticScalars(selectorVal, w);
}

type StaticLiteral =
  | { readonly kind: "null" }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "integer"; readonly big: bigint; readonly num: number }
  | { readonly kind: "real"; readonly num: number };

function negateStaticLiteral(lit: StaticLiteral): StaticLiteral {
  if (lit.kind === "integer") {
    const neg = -lit.big;
    return { kind: "integer", big: neg, num: Number(neg) };
  }
  if (lit.kind === "real") return { kind: "real", num: -lit.num };
  return lit;
}

function extractDirectLiteral(node: SqlNode | undefined): StaticLiteral | undefined {
  if (!node || typeof node !== "object" || !node.A_Const) return undefined;
  const c = node.A_Const;
  if (c.isnull === true) return { kind: "null" };
  if (c.sval !== undefined) return { kind: "string", value: String(c.sval.sval ?? "") };
  if (c.boolval !== undefined) return { kind: "boolean", value: c.boolval.boolval === true };
  if (c.ival !== undefined) {
    const n = Number(c.ival.ival ?? 0);
    return { kind: "integer", big: BigInt(n), num: n };
  }
  if (c.fval !== undefined) {
    const raw = String(c.fval.fval);
    if (/^-?\d+$/.test(raw)) {
      const big = BigInt(raw);
      return { kind: "integer", big, num: Number(big) };
    }
    return { kind: "real", num: Number(raw) };
  }
  return undefined;
}

function collectStaticValueLiterals(
  node: SqlNode | undefined,
  allowNullOutput: boolean,
  nullableMap: WeakMap<SqlNode, boolean>,
  evalCache: EvalCache,
): StaticLiteral[] {
  const constant = evalStaticScalar(node, evalCache);
  if (constant) return constant.kind === "null" && !allowNullOutput ? [] : [constant];
  if (node?.A_Expr?.kind === "AEXPR_OP" && !node.A_Expr.lexpr) {
    const op = node.A_Expr.name?.[0]?.String?.sval;
    if (op === "+" || op === "-") {
      const inner = collectStaticValueLiterals(node.A_Expr.rexpr, allowNullOutput, nullableMap, evalCache);
      return op === "-" ? inner.map(negateStaticLiteral) : inner;
    }
  }
  if (node?.CoalesceExpr) {
    const args: SqlNode[] = node.CoalesceExpr.args ?? [];
    const out: StaticLiteral[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const isLast = i === args.length - 1;
      out.push(...collectStaticValueLiterals(arg, isLast && allowNullOutput, nullableMap, evalCache));
      if (nullableMap.get(arg) === false) break;
    }
    return out;
  }
  if (node?.CaseExpr) {
    const out: StaticLiteral[] = [];
    let reachedUnconditional = false;
    const hasSelector = node.CaseExpr.arg !== undefined;
    const selectorVal = hasSelector ? evalStaticScalar(node.CaseExpr.arg, evalCache) : undefined;
    for (const w of node.CaseExpr.args ?? []) {
      const cw = w?.CaseWhen;
      if (!cw) continue;
      const match = evalCaseBranchMatch(hasSelector, selectorVal, cw.expr, evalCache);
      if (match === false) continue;
      out.push(...collectStaticValueLiterals(cw.result, allowNullOutput, nullableMap, evalCache));
      if (match === true) {
        reachedUnconditional = true;
        break;
      }
    }
    if (!reachedUnconditional) {
      if (node.CaseExpr.defresult) {
        out.push(...collectStaticValueLiterals(node.CaseExpr.defresult, allowNullOutput, nullableMap, evalCache));
      } else if (allowNullOutput) {
        out.push({ kind: "null" });
      }
    }
    return out;
  }
  return [];
}

function resolvePropertyRef(root: JsonSchema | undefined, ref: string): JsonSchema | undefined {
  if (!root) return undefined;
  if (ref === "#") return root;
  return lookupLocalRef(root, ref);
}

function literalMatchesType(lit: StaticLiteral, schemaType: string): boolean {
  if (schemaType === "null") return lit.kind === "null";
  if (schemaType === "string") return lit.kind === "string";
  if (schemaType === "boolean") return lit.kind === "boolean";
  if (schemaType === "integer") return lit.kind === "integer" || (lit.kind === "real" && Number.isInteger(lit.num));
  if (schemaType === "number") return lit.kind === "integer" || lit.kind === "real";
  return false;
}

function literalMatchesJson(lit: StaticLiteral, expected: unknown): boolean {
  if (lit.kind === "null") return expected === null;
  if (lit.kind === "string") return expected === lit.value;
  if (lit.kind === "boolean") return expected === lit.value;
  if (lit.kind === "integer") {
    return (
      typeof expected === "number" &&
      Number.isFinite(expected) &&
      Number.isInteger(expected) &&
      BigInt(expected) === lit.big
    );
  }
  return typeof expected === "number" && expected === lit.num;
}

/** Parse a finite JS decimal/scientific string into exact `{ coeff, exp }` representing `coeff * 10^exp`. */
function toExactDecimal(raw: string): { readonly coeff: bigint; readonly exp: number } {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw);
  if (!m) return { coeff: 0n, exp: 0 };
  const sign = m[1] === "-" ? -1n : 1n;
  const whole = m[2]!;
  const frac = m[3] ?? "";
  const exp = Number(m[4] ?? "0") - frac.length;
  return { coeff: sign * BigInt(whole + frac), exp };
}

/** Exact base-10 divisibility check for JSON Schema `multipleOf` without float division rounding drift. */
function isExactMultipleOf(lit: Extract<StaticLiteral, { kind: "integer" | "real" }>, mult: number): boolean {
  const a = lit.kind === "integer" ? { coeff: lit.big, exp: 0 } : toExactDecimal(String(lit.num));
  if (a.coeff === 0n) return true;
  const b = toExactDecimal(String(mult));
  if (b.coeff === 0n) return false;
  const absA = a.coeff < 0n ? -a.coeff : a.coeff;
  const absB = b.coeff < 0n ? -b.coeff : b.coeff;
  const minExp = Math.min(a.exp, b.exp);
  // If `a` has strictly smaller magnitude than `mult` (for non-zero `a`), it can never be a multiple.
  if (lit.kind === "real" && Math.abs(lit.num) < mult) return false;
  if (lit.kind === "integer" && Number.isInteger(mult)) {
    return absA % BigInt(mult) === 0n;
  }
  const aScaled = absA * 10n ** BigInt(a.exp - minExp);
  const bScaled = absB * 10n ** BigInt(b.exp - minExp);
  return aScaled % bScaled === 0n;
}

/** Exact comparison between a numeric StaticLiteral and a finite JS number bound (-1 | 0 | 1). */
function compareNumericLiteral(lit: Extract<StaticLiteral, { kind: "integer" | "real" }>, bound: number): -1 | 0 | 1 {
  if (lit.kind === "integer") {
    if (Number.isInteger(bound)) {
      const b = BigInt(bound);
      return lit.big < b ? -1 : lit.big > b ? 1 : 0;
    }
    const fl = BigInt(Math.floor(bound));
    return lit.big <= fl ? -1 : 1;
  }
  return lit.num < bound ? -1 : lit.num > bound ? 1 : 0;
}

function formatStaticLiteral(lit: StaticLiteral): string {
  if (lit.kind === "null") return "NULL";
  if (lit.kind === "integer") return lit.big.toString();
  if (lit.kind === "real") return String(lit.num);
  return JSON.stringify(lit.value);
}

/** Validate a static literal against target JSON Schema constraints ($ref, type, enum, const, oneOf, bounds, length, pattern, format). */
function validateStaticLiteralAgainstSchema(
  lit: StaticLiteral,
  propSchema: JsonSchema,
  rootSchema: JsonSchema | undefined,
  memo: Map<JsonSchema, string | undefined>,
  active: Set<JsonSchema>,
): string | undefined {
  if (memo.has(propSchema)) return memo.get(propSchema);
  if (active.has(propSchema)) return undefined;
  active.add(propSchema);

  const run = (): string | undefined => {
    if (lit.kind === "null" && propSchema.nullable) return undefined;

    if (typeof propSchema.$ref === "string") {
      const resolved = resolvePropertyRef(rootSchema, propSchema.$ref);
      if (resolved) {
        const refProblem = validateStaticLiteralAgainstSchema(lit, resolved, rootSchema, memo, active);
        if (refProblem) return refProblem;
      }
    }

    if (propSchema.type !== undefined) {
      const types = Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type];
      if (types.length && !types.some(t => literalMatchesType(lit, t))) {
        return `literal ${formatStaticLiteral(lit)} does not match type ${types.join(" | ")}`;
      }
    }

    if (propSchema.enum && !propSchema.enum.some(option => literalMatchesJson(lit, option))) {
      return `literal ${formatStaticLiteral(lit)} is not in enum [${propSchema.enum.map(v => JSON.stringify(v)).join(", ")}]`;
    }
    if (propSchema.const !== undefined && !literalMatchesJson(lit, propSchema.const)) {
      return `literal ${formatStaticLiteral(lit)} violates const ${JSON.stringify(propSchema.const)}`;
    }
    if (propSchema.oneOf?.length) {
      let matches = 0;
      for (const branch of propSchema.oneOf) {
        if (!validateStaticLiteralAgainstSchema(lit, branch, rootSchema, memo, active)) {
          matches++;
        }
      }
      if (matches !== 1) {
        return matches === 0
          ? `literal ${formatStaticLiteral(lit)} does not match any oneOf branch`
          : `literal ${formatStaticLiteral(lit)} matches ${matches} oneOf branches (must match exactly one)`;
      }
    }

    if (lit.kind === "string") {
      if (/\0|\p{Cs}/u.test(lit.value)) {
        return "string literal cannot contain NUL or unpaired surrogates";
      }
      const codePoints = [...lit.value].length;
      if (typeof propSchema.minLength === "number" && codePoints < propSchema.minLength) {
        return `literal ${JSON.stringify(lit.value)} violates minLength (${propSchema.minLength})`;
      }
      if (typeof propSchema.maxLength === "number" && codePoints > propSchema.maxLength) {
        return `literal ${JSON.stringify(lit.value)} violates maxLength (${propSchema.maxLength})`;
      }
      const maxBytes = propSchema["x-mantle-maxBytes"];
      if (typeof maxBytes === "number" && UTF8.encode(lit.value).length > maxBytes) {
        return `literal ${JSON.stringify(lit.value)} violates x-mantle-maxBytes (${maxBytes})`;
      }
      if (typeof propSchema.pattern === "string") {
        try {
          if (!new RegExp(propSchema.pattern).test(lit.value)) {
            return `literal ${JSON.stringify(lit.value)} does not match pattern ${JSON.stringify(propSchema.pattern)}`;
          }
        } catch {
          // Invalid patterns are already reported by SchemaSpecChecks.
        }
      }
      if (propSchema.format === "email" && !/^[^\s@]+@[^\s@]+$/u.test(lit.value)) {
        return `literal ${JSON.stringify(lit.value)} is not a valid email`;
      }
      if (propSchema.format === "uri") {
        let ok = false;
        try {
          const u = new URL(lit.value);
          ok = u.protocol === "http:" || u.protocol === "https:";
        } catch {}
        if (!ok) return `literal ${JSON.stringify(lit.value)} is not an absolute http/https URI`;
      }
      if (propSchema.format === "date") {
        try {
          encodeDate(lit.value);
        } catch {
          return `literal ${JSON.stringify(lit.value)} is not a valid date`;
        }
      }
      if (propSchema.format === "date-time") {
        try {
          encodeTimestamptz(lit.value);
        } catch {
          return `literal ${JSON.stringify(lit.value)} is not a valid date-time`;
        }
      }
    } else if (lit.kind === "integer" || lit.kind === "real") {
      if (typeof propSchema.minimum === "number" && Number.isFinite(propSchema.minimum)) {
        if (compareNumericLiteral(lit, propSchema.minimum) < 0) {
          return `literal ${formatStaticLiteral(lit)} violates minimum (${propSchema.minimum})`;
        }
      }
      if (typeof propSchema.maximum === "number" && Number.isFinite(propSchema.maximum)) {
        if (compareNumericLiteral(lit, propSchema.maximum) > 0) {
          return `literal ${formatStaticLiteral(lit)} violates maximum (${propSchema.maximum})`;
        }
      }
      const exclMin = propSchema.exclusiveMinimum;
      if (typeof exclMin === "number" && Number.isFinite(exclMin)) {
        if (compareNumericLiteral(lit, exclMin) <= 0) {
          return `literal ${formatStaticLiteral(lit)} violates exclusiveMinimum (${exclMin})`;
        }
      }
      const exclMax = propSchema.exclusiveMaximum;
      if (typeof exclMax === "number" && Number.isFinite(exclMax)) {
        if (compareNumericLiteral(lit, exclMax) >= 0) {
          return `literal ${formatStaticLiteral(lit)} violates exclusiveMaximum (${exclMax})`;
        }
      }
      const mult = propSchema.multipleOf;
      if (typeof mult === "number" && Number.isFinite(mult) && mult > 0) {
        if (!isExactMultipleOf(lit, mult)) {
          return `literal ${formatStaticLiteral(lit)} violates multipleOf (${mult})`;
        }
      }
    }
    return undefined;
  };

  const result = run();
  active.delete(propSchema);
  memo.set(propSchema, result);
  return result;
}

/** Validate one `insert.values.<col>` scalar expression against the target column's type, requiredness, and static schema constraints. */
export function validateDbTriggerValueExpr(
  node: SqlNode | undefined,
  opts: ExprCheckOptions & {
    readonly targetSchemaName: string;
    readonly targetColumn: string;
    readonly targetType: string;
    readonly targetRequired: boolean;
    /** Whether the target property is listed in `required` (or is a scope column), even if nullable. */
    readonly targetInRequired?: boolean;
    readonly targetPropertySchema?: JsonSchema;
    readonly targetRootSchema?: JsonSchema;
  },
): string | undefined {
  const nullableMap = new WeakMap<SqlNode, boolean>();
  const evalCache: EvalCache = new WeakMap();
  const res = checkTriggerExpr(node, opts, nullableMap, evalCache);
  if (!res.ok) return res.message;
  const info = res.info;
  if (opts.targetRequired && info.nullable) {
    return `${opts.contextLabel}: expression for required column '${opts.targetSchemaName}.${opts.targetColumn}' may be NULL; wrap it in COALESCE(..., <non-null fallback>)`;
  }
  if (info.type === "native") {
    return `${opts.contextLabel}: native temporal columns (created_at, updated_at) cannot be written into '${opts.targetSchemaName}.${opts.targetColumn}'`;
  }
  if (info.type !== "null") {
    const problem = targetTypeCompatibility(info, opts.targetType);
    if (problem) {
      return `${opts.contextLabel}: ${problem} for '${opts.targetSchemaName}.${opts.targetColumn}'`;
    }
  }
  if (opts.targetPropertySchema) {
    const inRequired = opts.targetInRequired ?? opts.targetRequired;
    const literals = collectStaticValueLiterals(node, info.nullable, nullableMap, evalCache);
    for (const rawLit of literals) {
      // For an optional column (not in `required`), SQL NULL represents an omitted property (matching Store writes).
      if (rawLit.kind === "null" && !inRequired) continue;
      // Integer literals written into a floating-point `number` (`real` / `float8`) column convert to IEEE-754 float8 at storage time.
      const lit: StaticLiteral =
        opts.targetType === "real" && rawLit.kind === "integer" ? { kind: "real", num: Number(rawLit.big) } : rawLit;
      const constraintProblem = validateStaticLiteralAgainstSchema(
        lit,
        opts.targetPropertySchema,
        opts.targetRootSchema,
        new Map(),
        new Set(),
      );
      if (constraintProblem) {
        return `${opts.contextLabel}: ${constraintProblem} for '${opts.targetSchemaName}.${opts.targetColumn}'`;
      }
    }
  }
  return undefined;
}

function targetTypeCompatibility(source: ExprTypeInfo, targetType: string): string | undefined {
  if (source.type === targetType) return undefined;
  if (targetType === "real" && source.type === "integer") return undefined;
  const targetNum = parseNumeric(targetType);
  if (targetNum && source.isZeroLiteral) return undefined;
  return `expression of type '${source.type}' is not assignable to '${targetType}'`;
}

/** If `node` is directly `OLD.<col>` or `NEW.<col>`, return `{ qualifier, column }`; otherwise `undefined`. */
export function directRowColumnRef(
  node: SqlNode | undefined,
): { qualifier: "old" | "new"; column: string } | undefined {
  const fields: SqlNode[] | undefined = node?.ColumnRef?.fields;
  if (fields?.length !== 2) return undefined;
  const q = fields[0]?.String?.sval?.toLowerCase();
  const c = fields[1]?.String?.sval?.toLowerCase();
  if ((q !== "old" && q !== "new") || !c) return undefined;
  return { qualifier: q, column: c };
}
