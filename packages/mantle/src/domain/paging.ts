/** Build-time proofs for the compiler's keyset keys. No AST reaches a generated operation. */
import {
  NATIVE_COLUMNS,
  NATIVE_NOT_NULL,
  d1Dialect,
  indexDefinitions,
  pgType,
  sqliteType,
  notNullColumns,
  type LoweredPage,
  type RuntimePlan,
  type PlanSchema,
  type SqlNode,
} from "../build/compiler.js";
import { declaredType, SCALAR } from "./columns.js";

/** Storage column -> the native field a manifest index names. */
const NATIVE_FIELDS = new Map(Object.entries(NATIVE_COLUMNS).map(([field, column]) => [column, field]));

type Field = { schema: PlanSchema; name: string; type: string; notNull: boolean; source: object };
type Relation = {
  fields: Map<string, Field>;
  names: ReadonlySet<string>;
  single: boolean;
  unique: boolean;
  fixed: Set<string>;
  sets: Set<string>;
  /** Columns only an OR compares (a restrict OR-clause, #2105): never fixed, they only guide the refusal. */
  ors: Set<string>;
};
export type PagingProof = { types: string[]; single: boolean; reason?: string };
const fieldName = (n: SqlNode) => n.ColumnRef?.fields?.at(-1)?.String?.sval;
const scalar = (n: SqlNode): boolean => !!(n.ParamRef || n.A_Const || (n.TypeCast && scalar(n.TypeCast.arg)));
// A user-field term lowers to the dialect's anyOf, `(col) IN (SELECT value FROM json_each((?)))` or `(col) = ANY(CAST(...(?)...))`.
const anyOf = (raw: SqlNode) =>
  raw?.length === 8 &&
  raw[1]?.ColumnRef &&
  raw[5]?.ParamRef &&
  /^ (IN \(SELECT value FROM json_each\(|= ANY\()/.test(raw[3]);
// A scope prints `/*s:field*/ kept /*|*/ kept OR 1 = 1 /*;*/`, so `{ all: true }` drops it; any other anyOf is a restrict, which it never lifts.
const scopeTerm = (raw: SqlNode) => typeof raw?.[0] === "string" && raw[0].startsWith("/*s:");
const restricts = (n: SqlNode): boolean =>
  !!n &&
  typeof n === "object" &&
  (anyOf(n.Raw?.parts) || (!scopeTerm(n.Raw?.parts) && Object.values(n).some(restricts)));
const aggregate = (n: SqlNode): boolean =>
  !!n &&
  !n.SubLink &&
  !n.SelectStmt &&
  ((n.FuncCall &&
    !n.FuncCall.over &&
    ["count", "sum", "min", "max", "avg"].includes(n.FuncCall.funcname?.at(-1)?.String?.sval)) ||
    Object.values(n).some(v => v && typeof v === "object" && (Array.isArray(v) ? v.some(aggregate) : aggregate(v))));

/** Only complete grouped tuples, base ids and non-fanning joins are proved. */
export function provePaging(plan: RuntimePlan, ast: SqlNode): PagingProof | undefined {
  const storageType = plan.dialect.name === d1Dialect.name ? sqliteType : pgType;
  // Input casts are already lowered. Check literal defaults against the declared type.
  const fixedValue = (n: SqlNode, type: string): boolean => {
    // SQL TRIM lowers to trim on SQLite and pg_catalog.btrim on PostgreSQL.
    const call = n.FuncCall;
    if (call && ["trim", "btrim"].includes(call.funcname.at(-1)?.String?.sval))
      return type === "text" && call.args?.length === 1 && fixedValue(call.args[0], "text");
    if (n.CoalesceExpr) return n.CoalesceExpr.args.every((arg: SqlNode) => fixedValue(arg, type));
    if (n.TypeCast) return scalar(n.TypeCast.arg) && n.TypeCast.typeName.names.at(-1).String.sval === storageType(type);
    const c = n.A_Const;
    return !!(
      c &&
      ((c.sval && type === "text") ||
        (c.ival && ["integer", "int4", "int8"].includes(type)) ||
        ((c.ival || c.fval) && (type === "real" || type === "float8")) ||
        (c.boolval && type === "bool"))
    );
  };
  let reason: string | undefined;
  const fail = (message: string) => {
    reason = message;
    return undefined;
  };
  const select = (
    s: SqlNode,
    inherited: ReadonlyMap<string, Relation | undefined> = new Map(),
  ): { relation: Relation; keys: Field[] } | undefined => {
    if (!s || s.distinctClause || (s.op && s.op !== "SETOP_NONE")) return;
    const ctes = new Map(inherited);
    for (const c of s.withClause?.ctes ?? []) {
      const n = c.CommonTableExpr;
      ctes.set(n.ctename, undefined);
      ctes.set(n.ctename, n.aliascolnames?.length ? undefined : select(n.ctequery.SelectStmt, ctes)?.relation);
    }
    reason = undefined;
    const aliases = new Map<string, Relation>();
    const reduced = !!s.groupClause?.length || (s.targetList ?? []).some((t: SqlNode) => aggregate(t.ResTarget.val));
    const bySource = (rows: Relation[], field: Field) => rows.find(r => r.fields.get("id")?.source === field.source);
    // WHERE binds a key to fixed values. ON can also bind it to one row of the opposite side.
    const lookup = (
      side: Relation,
      condition: SqlNode | undefined,
      column: (n: SqlNode) => Field | undefined,
      other?: Relation[],
    ): boolean => {
      if (side.single) return true;
      const id = side.fields.get("id");
      if (!side.unique || !id || !condition) return false;
      const matched = new Set<string>();
      const match = (key: SqlNode, value: SqlNode) => {
        const f = column(key);
        if (f?.source !== id.source) return;
        const v = column(value);
        // A bare bind such as auth.uid() fixes a primary id. An implicit owner bind
        // can disappear on trusted reads, so it cannot complete a partitioned key.
        const bound = value.ParamRef ? f.name === id.name : fixedValue(value, f.type);
        // SQLite can match distinct text keys ('1', '01') to the same integer.
        if (v ? other && bySource(other, v) && v.type === f.type : bound) matched.add(f.name);
      };
      const collect = (term: SqlNode) => {
        if (term?.BoolExpr?.boolop === "AND_EXPR") return term.BoolExpr.args.forEach(collect);
        const e = term?.A_Expr;
        if (e?.kind !== "AEXPR_OP" || e.name?.[0]?.String?.sval !== "=") return;
        match(e.lexpr, e.rexpr);
        match(e.rexpr, e.lexpr);
      };
      collect(condition);
      // Use the same physical keys as DDL, including every partition prefix.
      return (
        matched.has(id.name) ||
        indexDefinitions(id.schema.name, id.schema).some(
          index => index.unique && index.columns.length && index.columns.every(name => matched.has(name)),
        )
      );
    };
    // Each preserved row source can independently supply the result's identity.
    const relation = (n: SqlNode): Relation[] | undefined => {
      if (n.JoinExpr) {
        const left = relation(n.JoinExpr.larg),
          before = new Set(aliases.keys()),
          right = relation(n.JoinExpr.rarg);
        if (!left || !right) return;
        const column = (v: SqlNode): Field | undefined =>
          v?.ColumnRef?.fields?.length === 2
            ? aliases.get(v.ColumnRef.fields[0].String?.sval)?.fields.get(fieldName(v)!)
            : undefined;
        const rightSingle = right.some(r => lookup(r, n.JoinExpr.quals, column, left));
        const leftSingle = left.some(l => lookup(l, n.JoinExpr.quals, column, right));
        if (!rightSingle && (!leftSingle || n.JoinExpr.jointype === "JOIN_LEFT") && !reduced)
          return fail(
            `Fanning join '${[...aliases.keys()].filter(alias => !before.has(alias)).join(", ")}': cannot prove a single match. Use = on the joined Schema's id or every column of one unique key (including scope) with values of the same type, or reduce it to one row.`,
          );
        if (n.JoinExpr.jointype === "JOIN_FULL" || n.JoinExpr.jointype === "JOIN_RIGHT") return;
        // The right side of LEFT JOIN may be absent: its fields cannot become NOT NULL cursor keys.
        if (n.JoinExpr.jointype === "JOIN_LEFT")
          for (const [alias, r] of aliases)
            if (!before.has(alias)) r.fields = new Map([...r.fields].map(([k, f]) => [k, { ...f, notNull: false }]));
        if (n.JoinExpr.jointype === "JOIN_INNER" && leftSingle && rightSingle) return [...left, ...right];
        return rightSingle ? left : leftSingle ? right : [{ ...left[0]!, unique: false }];
      }
      const r = n.RangeVar,
        sub = n.RangeSubselect;
      let fact: Relation | undefined;
      if (r && r.mantle !== "cte" && plan.schemas[r.relname]) {
        const schema = plan.schemas[r.relname]!,
          notNull = notNullColumns(schema),
          source = {};
        const fields = new Map<string, Field>();
        for (const name of [
          ...Object.keys(schema.fields),
          "id",
          "version",
          "created_at",
          "updated_at",
          "author_id",
          "status",
        ]) {
          const type = declaredType(schema.fields, name) ?? "text";
          fields.set(name, { schema, name, type, notNull: NATIVE_NOT_NULL.has(name) || notNull.has(name), source });
        }
        fact = {
          fields,
          names: new Set(fields.keys()),
          single: schema.singleton === true,
          unique: true,
          fixed: new Set(),
          sets: new Set(),
          ors: new Set(),
        };
      } else if (r?.mantle === "cte") fact = ctes.get(r.relname);
      else if (sub) fact = select(sub.subquery.SelectStmt, ctes)?.relation;
      if (fact) {
        // Two aliases of one Schema/CTE are distinct row sources, including a singleton joined to many rows.
        const sources = new Map<object, object>();
        fact = {
          ...fact,
          fields: new Map(
            [...fact.fields].map(([name, f]) => {
              if (!sources.has(f.source)) sources.set(f.source, {});
              return [name, { ...f, source: sources.get(f.source)! }];
            }),
          ),
          fixed: new Set(fact.fixed),
          sets: new Set(fact.sets),
          ors: new Set(fact.ors),
        };
        aliases.set(r?.alias?.aliasname ?? r?.relname ?? sub.alias.aliasname, fact);
      }
      return fact && [fact];
    };
    let candidates: Relation[] = [];
    for (const n of s.fromClause ?? []) {
      const rows = relation(n);
      if (!rows) return;
      if (!candidates.length || candidates.some(r => r.single)) candidates = rows;
      else if (!rows.some(r => r.single)) return;
    }
    let base: Relation = candidates[0] ?? {
      fields: new Map(),
      names: new Set(),
      single: true,
      unique: false,
      fixed: new Set(),
      sets: new Set(),
      ors: new Set(),
    };
    const targets = new Map<string, SqlNode>();
    const names = new Set<string>();
    for (const { ResTarget: t } of s.targetList ?? []) {
      const name = t.name ?? fieldName(t.val);
      // SQLite takes the first of duplicate names (case-insensitive). A star can hide one too.
      if ((name && names.has(name.toLowerCase())) || (s !== ast.SelectStmt && t.val.ColumnRef?.fields.at(-1)?.A_Star))
        return fail("Ambiguous paging projection: name each derived column explicitly and use distinct aliases.");
      if (name) names.add(name.toLowerCase());
      targets.set(name, t.val);
    }
    const resolve = (n: SqlNode, output = true): Field | undefined => {
      const fields = n?.ColumnRef?.fields;
      if (fields?.every((f: SqlNode) => f.String) && fields.length <= 2) {
        const name = fieldName(n)!;
        if (fields.length === 2) return aliases.get(fields[0].String.sval)?.fields.get(name);
        if (output && targets.has(name)) return resolve(targets.get(name)!, false);
        const matches = [...aliases.values()].filter(r => r.names.has(name));
        return matches.length === 1 ? matches[0]!.fields.get(name) : undefined;
      }
      const f = n?.FuncCall;
      if (
        f &&
        !f.over &&
        !f.agg_filter &&
        ["min", "max"].includes(f.funcname?.at(-1)?.String?.sval) &&
        f.args?.length === 1 &&
        s.groupClause?.length
      )
        return resolve(f.args[0], false);
      const pos = n?.A_Const?.ival?.ival;
      if (output && pos > 0) return resolve(s.targetList[pos - 1]?.ResTarget.val, false);
      return;
    };
    // Columns an OR compares to a value, as `fixed` tests an equality (a restrict OR-clause, #2105, or the View's own SQL):
    // an OR fixes none of them, so they only guide the refusal.
    const either = (n: SqlNode): void => {
      const raw = n?.Raw?.parts,
        e = n?.A_Expr,
        col = anyOf(raw)
          ? resolve(raw[1], false)
          : e?.kind === "AEXPR_OP" && e.name?.[0]?.String?.sval === "="
            ? scalar(e.rexpr)
              ? resolve(e.lexpr, false)
              : scalar(e.lexpr)
                ? resolve(e.rexpr, false)
                : undefined
            : undefined;
      if (col && col.source === base.fields.get("id")?.source) base.ors.add(col.name);
    };
    const fixed = (n: SqlNode): void => {
      if (n?.BoolExpr?.boolop === "AND_EXPR") n.BoolExpr.args.forEach(fixed);
      if (n?.BoolExpr?.boolop === "OR_EXPR") n.BoolExpr.args.forEach(either);
      // `col IN auth.user(field)` (a scope or restrict) never fixes a prefix (#1644): the plan is prepared for a set, so
      // native ORDER BY after it reads and sorts all the caller's rows. It is only remembered for the refusal's guidance.
      const raw = n?.Raw?.parts;
      if (scopeTerm(raw)) return fixed(raw[1]);
      if (anyOf(raw)) {
        const col = resolve(raw[1], false);
        if (col && col.source === base.fields.get("id")?.source) base.sets.add(col.name);
        return;
      }
      const e = n?.A_Expr;
      if (e?.kind !== "AEXPR_OP" || e.name?.[0]?.String?.sval !== "=") return;
      const value = scalar(e.rexpr) ? e.rexpr : scalar(e.lexpr) ? e.lexpr : undefined;
      if (!value) return;
      const col = resolve(value === e.rexpr ? e.lexpr : e.rexpr, false);
      // A numeric CAST gives the comparison numeric affinity even for a text id.
      if (col?.type === "text" && value.TypeCast && value.TypeCast.typeName.names.at(-1).String.sval !== "text") return;
      if (col) bySource(candidates, col)?.fixed.add(col.name);
    };
    const fields = new Map<string, Field>();
    for (const [name, expr] of targets) {
      const field = resolve(expr, false);
      if (field && name) fields.set(name, field);
    }
    const group: SqlNode[] = s.groupClause ?? [],
      sorts: SqlNode[] = s.sortClause ?? [];
    const keys = sorts.map(k => resolve(k.SortBy.node));
    // A one-to-one inner join can be paged from either side. Keep the ordered row's index and id.
    const ordered = keys.find(k => k && k.name !== "id") ?? keys[0] ?? fields.get("id");
    if (ordered) base = bySource(candidates, ordered) ?? base;
    fixed(s.whereClause);
    if (sorts.length && reduced && !group.length)
      return fail("An aggregate without GROUP BY returns one row: remove its ORDER BY.");
    const computed = keys.findIndex(k => !k);
    if (computed >= 0)
      return fail(
        `ORDER BY key ${computed + 1} is not a column: a paged View's cursor is its ORDER BY keys, so each is a Schema field, id or a GROUP BY key, selected or not. Order by the column itself; a computed order is accepted only in an internal View, which is not paged.`,
      );
    if (keys.some(k => k && !k.notNull))
      return fail(
        `Nullable ORDER BY key '${keys.find(k => k && !k.notNull)!.name}': make the operational Schema field required and non-null, and order by the preserved side of a LEFT JOIN.`,
      );
    if (keys.some(k => !k?.notNull || (!SCALAR.has(k.type) && !/^numeric\(/.test(k.type)))) return;
    const same = (a: Field | undefined, b: Field | undefined) => a && b && a.name === b.name && a.source === b.source;
    if (sorts.length) {
      if (group.length) {
        // Full GROUP BY keys, not an id from an arbitrary row in the group, make the result unique.
        if (
          !group.every(g => {
            // GROUP BY prefers an input column over a colliding output alias; ORDER BY does the reverse.
            const source =
              g.ColumnRef?.fields?.length === 1 ? [...aliases.values()].filter(r => r.names.has(fieldName(g)!)) : [];
            const f = source.length
              ? source.length === 1
                ? source[0]!.fields.get(fieldName(g)!)
                : undefined
              : resolve(g);
            return f?.notNull && keys.some(k => same(k, f));
          })
        )
          return;
      } else {
        if (!base.unique || !keys.some(k => same(k, base.fields.get("id"))))
          return fail(
            "Incomplete ORDER BY key tuple: include the base Schema's id as a tiebreak and preserve its row identity.",
          );
        const order = keys.filter(k => k!.name !== "id") as Field[];
        if (order.length) {
          const schema = order[0]!.schema;
          if (order.some(f => f.source !== base.fields.get("id")?.source)) return;
          const serving = (prefix: ReadonlySet<string>) =>
            [...(schema.indexes ?? []), ...(schema.unique ?? [])].find(index => {
              let i = 0;
              while (i < index.length && prefix.has(index[i]!) && index[i] !== order[0]!.name) i++;
              return order.every((f, n) => index[i + n] === f.name);
            });
          if (!serving(base.fixed)) {
            // SQL names a column (`created_at`), a manifest index the field (`createdAt`).
            const index = serving(new Set([...base.fixed, ...base.sets, ...base.ors])),
              named = (c: string) => schema.names?.[c] ?? c,
              field = (c: string) => schema.names?.[c] ?? NATIVE_FIELDS.get(c) ?? c;
            const columns = order.map(f => named(f.name)).join(", "),
              fields = order.map(f => field(f.name)).join(", ");
            if (!index)
              return fail(
                `Missing index for ORDER BY (${columns}): declare a Schema index with [${fields}] in this order after any fixed equality prefix.`,
              );
            const prefix = index.slice(0, index.indexOf(order[0]!.name)),
              set = prefix.filter(c => !base.fixed.has(c)),
              eq = [...base.fixed].filter(c => c !== "id" && !order.some(f => f.name === c));
            // A column only an OR compares (#2105): an equality input fixes it; an index on the ordered columns is read in
            // order and filtered. Ordering by the OR's column first would scan that whole index too, so it is not offered.
            const unfixed = set.filter(c => base.ors.has(c) && !base.sets.has(c)),
              quoted = (cs: string[]) => cs.map(c => `'${field(c)}'`).join(", ");
            // The equality way names every unfixed prefix column: one a user-field term binds to a set needs its own too.
            const others = set.filter(c => !unfixed.includes(c));
            if (unfixed.length)
              return fail(
                `ORDER BY (${columns}) needs index [${index.map(field).join(", ")}] past ${quoted(unfixed)}, which an OR (such as a restrict OR-clause) never fixes${others.length ? `, and ${quoted(others)}, which a user-field scope or restrict binds to a set of values` : ""}: every page would sort all of the caller's matching rows. Bounded: ${set.length > 1 ? `View inputs bound with equality on ${quoted(set)}` : "a View input bound with equality on that column"}; or index [${[...eq.map(field), fields].join(", ")}, id], read in order and filtered (handbook: reference/schema.md#index-prefixes-for-paged-views).`,
              );
            // The suggested order is the index from its first set-bound column: an equality-fixed column between stays in it.
            const lead = prefix.slice(prefix.indexOf(set[0]!));
            // The scope-first order is offered only when SQL can name every added column and none can be null. The owner
            // scope column is NOT NULL in storage, but a View cannot address it.
            const notNull = notNullColumns(schema),
              owner = lead.filter(c => c === schema.scope),
              nullable = lead.filter(c => !NATIVE_NOT_NULL.has(c) && !notNull.has(c) && c !== schema.scope);
            const dir = (f: Field) => (sorts[keys.indexOf(f)]!.SortBy.sortby_dir === "SORTBY_DESC" ? " DESC" : "");
            const sorted = [
              ...lead.map(c => named(c) + dir(order[0]!)),
              ...order.map(f => named(f.name) + dir(f)),
            ].join(", ");
            const desc = order.some(f => dir(f))
              ? ", read backwards; on PostgreSQL confirm with EXPLAIN that no Sort remains"
              : "";
            // `{ all: true }` drops only scope terms: offer it an index on the View's equality-fixed columns, unless a restrict remains.
            const ways = [
              ...(nullable.length || owner.length ? [] : [`ORDER BY ${sorted} (same index${desc})`]),
              ...(restricts(ast)
                ? []
                : [`for { all: true } callers only, index [${[...eq.map(field), fields].join(", ")}, id]`]),
            ];
            const why = [
              ...(owner.length ? [`${quoted(owner)} is the owner column, which SQL cannot name`] : []),
              ...(nullable.length ? [`${quoted(nullable)} can be null`] : []),
            ];
            const unavailable = why.length
              ? ` Scope-first ORDER BY unavailable: ${why.join("; ")}${ways.length ? "." : ""}`
              : "";
            return fail(
              `ORDER BY (${columns}) needs index [${index.map(field).join(", ")}] past ${quoted(set)}, which a user-field scope or restrict binds to a set of values: every page would sort all of the caller's rows.${unavailable}${ways.length ? ` Bounded: ${ways.join("; ")}` : ""} (handbook: reference/schema.md#index-prefixes-for-paged-views).`,
            );
          }
        }
      }
    }
    const single =
      !candidates.length ||
      (!group.length && (s.targetList ?? []).some((t: SqlNode) => aggregate(t.ResTarget.val))) ||
      s.limitCount?.A_Const?.ival?.ival === 1 ||
      candidates.some(r => lookup(r, s.whereClause, n => resolve(n, false)));
    return {
      relation: {
        fields,
        names: new Set(targets.keys()),
        single,
        unique: !group.length && base.unique && !!same(fields.get("id"), base.fields.get("id")),
        fixed: base.fixed,
        sets: base.sets,
        ors: base.ors,
      },
      keys: keys as Field[],
    };
  };
  const result = select(ast.SelectStmt);
  return result
    ? { types: result.keys.map(f => f.type), single: result.relation.single }
    : reason
      ? { types: [], single: false, reason }
      : undefined;
}

/** Cast only cursor ParamRefs in the outer predicate, never authored literals or bare projections. */
export function castCursor(
  ast: SqlNode,
  sources: LoweredPage["sources"],
  types: readonly string[],
  postgres: boolean,
): SqlNode {
  const typeOf = (source: (typeof sources)[number] | undefined) =>
    source && "cursor" in source ? types[source.cursor] : undefined;
  const typed = (type: string | undefined) =>
    type && (postgres ? ["timestamptz", "date"] : ["integer", "int4", "int8"]).includes(type);
  if (!sources.some(source => typed(typeOf(source)))) return ast;
  const where = structuredClone(ast.SelectStmt.whereClause),
    base = ast.SelectStmt.limitCount.ParamRef.number - sources.length,
    pending = [where];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== "object") continue;
    if (node.ParamRef) {
      const number = node.ParamRef.number,
        type = typeOf(sources[number - base - 1]);
      if (typed(type)) {
        delete node.ParamRef;
        node.Raw = {
          parts: postgres
            ? ["CAST(CAST(", { ParamRef: { number } }, ` AS text) AS ${type})`]
            : ["CAST(", { ParamRef: { number } }, " AS INTEGER)"],
        };
      }
    } else pending.push(...Object.values(node));
  }
  return { ...ast, SelectStmt: { ...ast.SelectStmt, whereClause: where } };
}
