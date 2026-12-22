/**
 * `compilePlan` (ADR-0034 decision 3): manifest sources in, the plan's IR out. Every View `sql` and
 * every Procedure `handler.sql` (or its `steps`, joined) goes through `compileSql` with a context built from the Schema
 * declarations. Like `compileSql`, only the CLI and the plugin's helper scripts import this.
 */
import { normalizePosixCron } from "../../../../kernel/cron.js";
import { validateDiagnostic, type Diagnostic, type SourceLocation } from "../../kernel/diagnostic.js";
import {
  isDbTriggerSpec,
  isScheduleTriggerSpec,
  resolveMantleRef,
  stepProgram,
  type DbTriggerManifestSpec,
  type HttpViewSource,
  type JsonSchema,
  type LocalizedText,
  type ProcedureManifest,
  type ScheduleTriggerManifestSpec,
  type TriggerSource,
} from "../../domain/model/ManifestGrammar.js";
import {
  NATIVE_OUTPUT_TYPES,
  type PlanDbTrigger,
  type PlanProcedure,
  type PlanSchedule,
  type PlanErasure,
  type PlanSchema,
  type PlanTrigger,
  type PlanView,
  type RestrictTerm,
  type RuntimePlan,
} from "../../domain/model/RuntimePlan.js";
import { canonical } from "../../domain/service/PlanFingerprint.js";
import { classify, pinnedTarget } from "../../domain/service/SqlClassify.js";
import { refChecks } from "../../domain/service/SqlRowPolicy.js";
import { fieldTypes as typesOf } from "../../domain/service/SqlTypes.js";
import {
  AGGREGATES,
  starCols,
  NATIVE_COLUMNS,
  NATIVE_NOT_NULL,
  notNullColumns,
  viewCacheProblem,
  checkShapeProblem,
  lockIndexProblem,
  lockShapeProblem,
  storageColumnClash,
  storageColumns,
  type SqlContext,
  type SqlDiagnostic,
  type SqlNode,
  type SqlPlan,
  type SqlTransitionCheck,
} from "../../domain/model/SqlIr.js";
import {
  dbTriggerIdent,
  directRowColumnRef,
  nonDecimalTokenProblem,
  stripLocations,
  transitionCheckIdent,
  validateBooleanTriggerExpr,
  validateDbTriggerValueExpr,
} from "../../domain/service/DbTriggerChecks.js";
import { escapeJsonPointerSegment } from "../../domain/service/ManifestFieldChecks.js";
import { parsePgSql, scanPgSql } from "./PgQueryParser.js";
import { parseManifestSources, type ManifestSourceSet } from "../../domain/service/ManifestParser.js";
import { linkManifestSet, type LinkedManifestSet } from "../../domain/service/ManifestLinker.js";
import { d1Dialect as d1 } from "../../../d1/dialect.js";
import { compileSql, relationNames, statementCount, type SqlDialect } from "./compileSql.js";
import { parseRestrict, parseRowTemplate, type UserFieldSpec, type UserScope } from "../../domain/model/UserFields.js";
import { declareUserField, registerUserField } from "../../domain/service/UserReferences.js";
import { SqlRefusal } from "../../domain/service/SqlRefusal.js";
import { outName } from "../../../core/sql/run.js";
import { protectedColumns } from "../../domain/service/SqlRowPolicy.js";
import { allowsCleared } from "../../domain/service/ErasureTransitionChecks.js";

export type CompilePlanResult =
  | { readonly ok: true; readonly plan: RuntimePlan }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

/** The physical columns of the native entry fields an index may name (SchemaIndexChecker); a declared field is its lower-cased name. */
const indexColumn = (field: string) =>
  Object.hasOwn(NATIVE_COLUMNS, field) ? NATIVE_COLUMNS[field]! : field.toLowerCase();

const atSource = (source: SourceLocation, pointer: string) => ({
  path: `${source.sourceId}#/${source.documentIndex}${pointer}`,
  source: { ...source, path: pointer },
});

function toDiagnostic(d: SqlDiagnostic, source: SourceLocation, pointer: string): Diagnostic {
  const at =
    d.line === undefined ? undefined : { line: d.line, column: d.column, ...(d.token ? { token: d.token } : {}) };
  return validateDiagnostic({
    code: d.code,
    severity: "error",
    ...atSource(source, pointer),
    ...(at ? { value: at } : {}),
    message: at
      ? `SQL ${at.line}:${at.column}${at.token ? ` near ${JSON.stringify(at.token)}` : ""}: ${d.message}`
      : d.message,
  });
}

type Columns = Record<string, { schema: string; field: string }>;

/**
 * A View's outputs, read off its compiled SELECT: `keys` are the row's keys in order (undefined when an output has no name or
 * a `*` reads a subquery or `json_each`), `columns` the outputs that are a Schema field read unchanged.
 * `includeGeo` exposes logical geo columns to generators that must refuse them before executing native SQL.
 * `includeAggregates=false` limits selected transport metadata to unchanged column projections.
 */
export function viewOutputs(
  view: SqlPlan,
  schemas: Readonly<Record<string, PlanSchema>>,
  ctes: ReadonlyMap<string, Columns> = new Map(),
  includeGeo = false,
  includeAggregates = true,
): { keys?: string[]; columns: Columns; positions?: string[] } {
  const columns: Columns = Object.create(null);
  const sel = view.stmts[0]?.SelectStmt;
  if (!sel?.targetList) return { columns };
  const outputs = (stmt: SqlNode, scope: ReadonlyMap<string, Columns>) =>
    viewOutputs({ grammar: view.grammar, stmts: [stmt] }, schemas, scope, includeGeo, includeAggregates);
  // a CTE's outputs, like a FROM subquery's, keep the Schema field they read unchanged; a body sees its earlier siblings,
  // and under RECURSIVE every sibling (one not yet read is untyped)
  const scope = new Map(ctes);
  if (sel.withClause?.recursive)
    for (const { CommonTableExpr: c } of sel.withClause.ctes) scope.set(c.ctename, Object.create(null));
  for (const { CommonTableExpr: c } of sel.withClause?.ctes ?? []) {
    const body = outputs(c.ctequery, scope);
    const renamed: string[] | undefined = c.aliascolnames?.map((x: SqlNode) => x.String.sval);
    // a rename names the body's outputs by position, repeated names included
    scope.set(
      c.ctename,
      renamed
        ? Object.fromEntries(
            renamed.flatMap((n, i) =>
              body.columns[body.positions?.[i] ?? ""] ? [[n, body.columns[body.positions![i]!]!]] : [],
            ),
          )
        : body.columns,
    );
  }
  const rels = new Map<string, string | undefined>();
  // a FROM subquery's outputs that read a Schema field unchanged keep its type (including a named View dependency's)
  const subs = new Map<string, Columns>();
  const walk = (n: SqlNode): void => {
    if (n.JoinExpr) return (walk(n.JoinExpr.larg), walk(n.JoinExpr.rarg));
    const v = n.RangeVar;
    if (v)
      rels.set(
        v.alias?.aliasname ?? v.relname,
        v.mantle === "table" && schemas[String(v.relname).toLowerCase()] ? String(v.relname).toLowerCase() : undefined,
      );
    else rels.set((n.RangeSubselect ?? n.RangeFunction)?.alias?.aliasname ?? "", undefined);
    if (v?.mantle === "cte" && scope.has(v.relname)) subs.set(v.alias?.aliasname ?? v.relname, scope.get(v.relname)!);
    if (n.RangeSubselect?.subquery?.SelectStmt)
      subs.set(n.RangeSubselect.alias?.aliasname ?? "", outputs(n.RangeSubselect.subquery, scope).columns);
  };
  for (const f of sel.fromClause ?? []) walk(f);
  const typeOf = (schema: string, col: string) =>
    schemas[schema]!.fields[col] ??
    (col === "published_at" && schemas[schema]!.publishing
      ? "timestamptz"
      : Object.hasOwn(NATIVE_OUTPUT_TYPES, col)
        ? NATIVE_OUTPUT_TYPES[col]
        : undefined);
  const field = (schema: string | undefined, col: string) =>
    schema && typeOf(schema, col) && (includeGeo || typeOf(schema, col) !== "geo") ? { schema, field: col } : undefined;
  let keys: string[] | undefined = [];
  for (const { ResTarget: r } of sel.targetList) {
    // sum, min and max of one column keep its type (a sum of money is money); a count or an average does not
    const agg = r.val?.FuncCall;
    const fn = agg?.funcname?.at(-1)?.String?.sval;
    const arg =
      agg && !agg.over && !agg.agg_distinct && agg.args?.length === 1 ? agg.args[0].ColumnRef?.fields : undefined;
    const refs =
      r.val?.ColumnRef?.fields ??
      (includeAggregates && r.name && arg && ["sum", "min", "max"].includes(fn) ? arg : undefined);
    if (!r.name && refs?.at(-1)?.A_Star) {
      const from = refs.length > 1 ? [rels.get(refs[0].String.sval)] : [...rels.values()];
      if (from.some(s => !s)) {
        keys = undefined;
        continue;
      }
      for (const s of from as string[])
        for (const c of starCols(schemas[s]!)) {
          keys?.push(c);
          const f = field(s, c);
          if (f) columns[c] = f;
        }
      continue;
    }
    const col: string | undefined = refs?.at(-1)?.String?.sval;
    const name: string | undefined = r.name ?? col;
    if (!name) {
      keys = undefined;
      continue;
    }
    keys?.push(name);
    const relName =
      refs?.length === 2
        ? refs[0].String.sval
        : refs?.length === 1 && rels.size === 1
          ? [...rels.keys()][0]
          : undefined;
    const rel = relName === undefined ? undefined : rels.get(relName);
    const f = col ? (field(rel, col) ?? (relName !== undefined ? subs.get(relName)?.[col] : undefined)) : undefined;
    if (
      f &&
      (fn !== "sum" ||
        r.val?.ColumnRef ||
        ["integer", "real"].includes(typeOf(f.schema, f.field)!) ||
        typeOf(f.schema, f.field)!.startsWith("numeric("))
    )
      columns[name] = f;
  }
  return { ...(keys ? { keys: [...new Set(keys)], positions: keys } : {}), columns };
}

/** The functions whose result is always a JSON document (SQLite's JSON text, PostgreSQL's json/jsonb), never a scalar. */
const JSON_FUNCS = new Set([
  "json_group_array",
  "json_group_object",
  "json_set",
  "json_insert",
  "json_remove",
  "jsonb_agg",
  "jsonb_object_agg",
  "jsonb_build_object",
  "jsonb_build_array",
  "jsonb_strip_nulls",
  "to_jsonb",
]);
/** A JSON document by construction: a JSON function, `CAST(… AS jsonb)`, a scalar subquery of one, or a COALESCE of those (a literal fallback must itself be JSON). */
const isJson = (n: SqlNode | undefined): boolean => {
  if (n?.FuncCall) return JSON_FUNCS.has(n.FuncCall.funcname?.at(-1)?.String?.sval);
  if (n?.TypeCast) return n.TypeCast.typeName?.names?.at(-1)?.String?.sval === "jsonb";
  const sub = n?.SubLink?.subLinkType === "EXPR_SUBLINK" ? n.SubLink.subselect?.SelectStmt : undefined;
  if (sub) return sub.targetList?.length === 1 && isJson(sub.targetList[0].ResTarget?.val);
  const args: SqlNode[] | undefined = n?.CoalesceExpr?.args;
  const literal = (a: SqlNode) => {
    const text = a.A_Const?.sval?.sval;
    try {
      return text !== undefined && (JSON.parse(text), true);
    } catch {
      return false;
    }
  };
  return !!args?.some(isJson) && args.every(a => isJson(a) || literal(a));
};
/** The named outputs of a View's top-level SELECT that are computed JSON documents, so selected boundaries can type them as `json`. */
export const jsonOutputs = (view: SqlPlan): ReadonlySet<string> =>
  new Set(
    (view.stmts[0]?.SelectStmt?.targetList ?? []).flatMap(({ ResTarget: r }: SqlNode) =>
      r?.name && isJson(r.val) ? [r.name as string] : [],
    ),
  );
/** An aggregate call outside a window and outside a subquery: without GROUP BY, the select then returns one row even over no rows. */
const aggregates = (v: unknown): boolean => {
  if (Array.isArray(v)) return v.some(aggregates);
  if (!v || typeof v !== "object" || "SubLink" in v) return false;
  const call = (v as SqlNode).FuncCall;
  const name = call?.funcname
    ?.map((x: SqlNode) => x.String?.sval)
    .join(".")
    .replace(/^pg_catalog\./, "");
  return (!!call && !call.over && AGGREGATES.has(name)) || Object.values(v).some(aggregates);
};

/**
 * The View outputs that are a Schema table's column read unchanged, each with its storage type and whether the table declares it NOT NULL
 * (`NATIVE_NOT_NULL` and `notNullColumns`, the rule the initial DDL prints). The read must be a bare column of the select's only source or
 * of a named one, on the inner side of every join, in a select that cannot aggregate over no rows; a FROM subquery (an inlined View
 * included) passes such a column through. Text composed from such columns and string literals with `||` or COALESCE is also here,
 * as `text`. A CTE, set operation, other expression or ambiguous name is not here, so its type stays nullable.
 */
export function tableOutputs(
  view: SqlPlan,
  schemas: Readonly<Record<string, PlanSchema>>,
): Record<string, { type: string; notNull: boolean }> {
  const out: Record<string, { type: string; notNull: boolean }> = Object.create(null);
  const read = (
    sel: SqlNode | undefined,
    qual: string | undefined,
    name: string,
  ): { type: string; notNull: boolean } | undefined => {
    if (!sel || sel.op !== "SETOP_NONE" || sel.withClause) return undefined;
    const items: { node: SqlNode; nullable: boolean }[] = [];
    // Mantle SQL joins INNER or LEFT; a LEFT join null-extends its right side
    const from = (n: SqlNode, nullable: boolean): void => {
      if (n.JoinExpr) {
        from(n.JoinExpr.larg, nullable);
        from(n.JoinExpr.rarg, nullable || n.JoinExpr.jointype !== "JOIN_INNER");
      } else items.push({ node: n, nullable });
    };
    for (const f of sel.fromClause ?? []) from(f, false);
    const alias = (n: SqlNode) =>
      n.RangeVar
        ? (n.RangeVar.alias?.aliasname ?? n.RangeVar.relname)
        : (n.RangeSubselect ?? n.RangeFunction)?.alias?.aliasname;
    const hit = qual === undefined ? items : items.filter(i => alias(i.node) === qual);
    if (hit.length !== 1 || (qual === undefined && items.length !== 1)) return undefined;
    const { node, nullable } = hit[0]!;
    let found: { type: string; notNull: boolean } | undefined;
    if (node.RangeVar?.mantle === "table") {
      const s = schemas[String(node.RangeVar.relname).toLowerCase()];
      const type = s && name !== "_rid" ? storageColumns(s).get(name) : undefined;
      if (type)
        found = {
          type: type === "native" ? "timestamptz" : type,
          notNull: NATIVE_NOT_NULL.has(name) || notNullColumns(s!).has(name),
        };
    } else if (node.RangeSubselect && !node.RangeSubselect.lateral && !node.RangeSubselect.alias?.colnames?.length) {
      const inner = node.RangeSubselect.subquery?.SelectStmt;
      const outs = (inner?.targetList ?? []).filter((t: SqlNode) => outName(t) === name);
      found = outs.length === 1 ? typed(inner, outs[0].ResTarget.val) : undefined;
    }
    return found && { type: found.type, notNull: found.notNull && !nullable };
  };
  const bare = (sel: SqlNode, val: SqlNode | undefined) => {
    const f = val?.ColumnRef?.fields;
    if (!f || f.length > 2 || f.some((x: SqlNode) => !x.String)) return undefined;
    const got = read(sel, f.length === 2 ? f[0].String.sval : undefined, f.at(-1).String.sval);
    // without GROUP BY, an aggregate makes one row even over no rows, and a bare column beside it is then NULL (SQLite)
    return (
      got && {
        type: got.type,
        notNull:
          got.notNull && (!!sel.groupClause || !(sel.havingClause || aggregates([sel.targetList, sel.sortClause]))),
      }
    );
  };
  // #2091: `||` (text only when both sides are: it also joins arrays and jsonb) and COALESCE over text columns and string
  // literals are text. `||` is NULL when either side is; COALESCE is NULL only when every argument is. Anything else stays untyped.
  const typed = (sel: SqlNode, val: SqlNode | undefined): { type: string; notNull: boolean } | undefined => {
    const op =
      val?.A_Expr?.kind === "AEXPR_OP" && val.A_Expr.name?.at(-1)?.String?.sval === "||" ? val.A_Expr : undefined;
    const args: SqlNode[] | undefined = op?.lexpr ? [op.lexpr, op.rexpr] : val?.CoalesceExpr?.args;
    if (!args) return bare(sel, val);
    const got = args.map(a =>
      a.A_Const && !a.A_Const.isnull && "sval" in a.A_Const ? { type: "text", notNull: true } : typed(sel, a),
    );
    if (!got.every(g => g?.type === "text")) return undefined;
    return { type: "text", notNull: op ? got.every(g => g!.notNull) : got.some(g => g!.notNull) };
  };
  const sel = view.stmts[0]?.SelectStmt;
  for (const { ResTarget: r } of sel?.targetList ?? []) {
    const name: string | undefined = r.name ?? r.val?.ColumnRef?.fields?.at(-1)?.String?.sval;
    const got = name ? typed(sel, r.val) : undefined;
    if (got) out[name!] = got;
  }
  return out;
}

/** Compile a linked manifest set to the sealed plan. Every refusal is reported, one per SQL source. */
export async function compileLinkedPlan(
  linked: LinkedManifestSet,
  dialect: SqlDialect = d1,
): Promise<CompilePlanResult> {
  const schemas: Record<string, PlanSchema> = {};
  const erasure: Record<string, PlanErasure> = {};
  const userFields: Record<string, UserFieldSpec> = Object.create(null);
  const diagnostics: Diagnostic[] = [];
  for (const { manifest: m } of linked.schemas) {
    const template = m.spec.scope === undefined ? undefined : parseRowTemplate(m.spec.scope);
    const scope = template && typeof template === "object" ? template.owner?.toLowerCase() : undefined;
    const userScopes =
      template && typeof template === "object"
        ? template.terms.map(({ column, field }) => {
            const property = m.spec.schema.properties?.[column];
            const type = property?.type === "string" ? ("string" as const) : ("number" as const);
            try {
              registerUserField(userFields, field, {
                type,
                ...([property?.type].flat().includes("integer") ? { integer: true as const } : {}),
                multiple: true,
                ...(property?.enum ? { enum: property.enum as (string | number)[] } : {}),
              });
            } catch (error) {
              if (!(error instanceof SqlRefusal)) throw error;
              diagnostics.push(
                validateDiagnostic({
                  code: error.code,
                  severity: "error",
                  path: `schemas/${m.metadata.name}/scope`,
                  message: error.message,
                }),
              );
            }
            return { column: column.toLowerCase(), field, type };
          })
        : [];
    const props = m.spec.schema.properties ?? {};
    const lower = (xs: readonly string[]) => xs.map(x => x.toLowerCase());
    if (m.spec.erasure) {
      const { action, anonymize, reason, follow, ignore } = m.spec.erasure,
        fields = typesOf(m.spec.schema);
      erasure[m.metadata.name.toLowerCase()] = {
        action,
        ...(anonymize
          ? {
              anonymize: lower(anonymize).flatMap(f => (fields[f] === "geo" ? [`${f}_lat`, `${f}_lng`] : [f])),
            }
          : {}),
        ...(reason ? { reason } : {}),
        ...(follow ? { follow: lower(follow) } : {}),
        ...(ignore
          ? { ignore: Object.fromEntries(Object.entries(ignore).map(([f, why]) => [f.toLowerCase(), why])) }
          : {}),
      };
    }
    schemas[m.metadata.name.toLowerCase()] = {
      name: m.metadata.name,
      title: m.spec.title,
      ...(m.spec.description ? { description: m.spec.description } : {}),
      ...(m.spec.uiSchema ? { uiSchema: m.spec.uiSchema } : {}),
      ...(m.spec.localized ? { localized: true } : {}),
      ...(scope ? { scope } : {}),
      ...(userScopes.length ? { userScopes } : {}),
      ...(m.spec.ttl ? { ttl: m.spec.ttl.field.toLowerCase(), ttlSeconds: m.spec.ttl.expireAfterSeconds } : {}),
      publishing: m.spec.lifecycle === "publishing",
      ...(m.spec.publishing?.liveEdits ? { liveEdits: true as const } : {}),
      schema: m.spec.schema,
      ...(m.spec.translates ? { translates: { parent: m.spec.translates.parent, on: m.spec.translates.on } } : {}),
      fields: typesOf(m.spec.schema),
      names: Object.fromEntries(Object.keys(props).map(n => [n.toLowerCase(), n])),
      ...(m.spec.searchableFields?.length ? { search: lower(m.spec.searchableFields) } : {}),
      ...(m.spec.singleton ? { singleton: true } : {}),
      ...(m.spec.uniqueIndexes?.length ? { unique: m.spec.uniqueIndexes.map(lower) } : {}),
      ...(m.spec.indexes?.length ? { indexes: m.spec.indexes.map(cols => cols.map(indexColumn)) } : {}),
    };
  }
  // ADR-0037 decision 3: the Views a FROM may name, by name with `-` as `_`; an internal View without input or requires becomes native SQL
  const refs: Record<string, { select?: SqlNode; refusal?: string }> = {};
  const refName = (name: string) => name.toLowerCase().replace(/-/g, "_");
  const refOf = new Map(linked.views.map(x => [refName(x.manifest.metadata.name), x]));
  const readable = new Set<string>();
  for (const [ref, { manifest: v }] of refOf) {
    if (Object.hasOwn(schemas, ref)) continue; // the name reads the Schema: a View named like its Schema is never a relation
    const why =
      v.spec.surface !== "internal"
        ? `a ${v.spec.surface} View`
        : v.spec.input
          ? "a View with an input"
          : v.spec.requires
            ? "a View with requires"
            : undefined;
    if (!why) readable.add(ref);
    // a readable View is replaced by its SELECT once it compiles (in dependency order, below); until then it is refused
    refs[ref] = {
      refusal: why
        ? `${ref} is ${why}: FROM reads only an internal View without input or requires`
        : `${ref} did not compile`,
    };
  }
  const ctxOf = (kind: SqlContext["kind"], input: JsonSchema | undefined, isPublic = false): SqlContext => ({
    schemas,
    inputs: typesOf(input),
    kind,
    public: isPublic,
    views: refs,
  });
  /** `steps`: the line each step starts on in `sql` (stepProgram), so a refusal points into the step that holds it. */
  const compile = async (
    kind: SqlContext["kind"],
    sql: string,
    input: JsonSchema | undefined,
    source: SourceLocation,
    pointer: string,
    isPublic = false,
    steps?: readonly number[],
  ) => {
    const res = await compileSql(sql, ctxOf(kind, input, isPublic), dialect);
    if (res.ok) return res;
    const d = res.diagnostic,
      step = steps && d.line !== undefined ? steps.findLastIndex(start => start < d.line!) : -1;
    if (steps)
      diagnostics.push(
        step < 0
          ? toDiagnostic(d, source, "/spec/handler/steps")
          : toDiagnostic({ ...d, line: d.line! - steps[step]! }, source, `/spec/handler/steps/${step}/sql`),
      );
    else diagnostics.push(toDiagnostic(d, source, pointer));
  };

  const whereOf = (name: string, text: string) =>
    compileSql(
      `SELECT 1 FROM "${name.replace(/"/g, '""')}" WHERE ${text}`,
      { schemas, inputs: {}, kind: "view" },
      dialect,
    );
  // a check is compiled as the WHERE of a read of its own Schema, so its columns resolve against that Schema
  for (const { manifest: m, source } of linked.schemas) {
    const name = m.metadata.name.toLowerCase();
    const clash = storageColumnClash(schemas[name]!.fields ?? {});
    if (clash)
      diagnostics.push(
        toDiagnostic(
          {
            code: "SQL_SHAPE",
            message: `field '${clash}' is a column storage creates for another purpose (_rid, or a geo field's _lat/_lng)`,
          },
          source,
          `/spec/schema/properties/${clash}`,
        ),
      );
    const checks: SqlNode[] = [];
    for (const [i, text] of (m.spec.checks ?? []).entries()) {
      const pointer = `/spec/checks/${i}`;
      const res = await whereOf(name, text);
      if (!res.ok) {
        diagnostics.push(toDiagnostic(res.diagnostic, source, pointer));
        continue;
      }
      const where: SqlNode | undefined = res.plan.stmts[0]?.SelectStmt?.whereClause;
      const problem = where
        ? checkShapeProblem(where, storageColumns(schemas[name]!))
        : "a check is one boolean expression";
      if (problem) {
        diagnostics.push(toDiagnostic({ code: "SQL_SHAPE", message: problem }, source, pointer));
        continue;
      }
      checks.push(where!);
    }
    if (checks.length) schemas[name] = { ...schemas[name]!, checks };
    // Named BEFORE UPDATE transition checks (ADR-0048)
    const transitionChecks: SqlTransitionCheck[] = [];
    for (const [i, tc] of (m.spec.transitionChecks ?? []).entries()) {
      const pointer = `/spec/transitionChecks/${i}/when`;
      const parsed = await parseTriggerWhen(tc.when);
      if (!parsed.ok) {
        diagnostics.push(
          validateDiagnostic({
            code: "SCHEMA_TRANSITION_CHECK_INVALID",
            severity: "error",
            ...atSource(source, pointer),
            message: `Schema '${m.metadata.name}' transitionCheck '${tc.name}': ${parsed.message}`,
          }),
        );
        continue;
      }
      const problem = validateBooleanTriggerExpr(parsed.expr, {
        sourceSchemaName: m.metadata.name,
        sourceSchema: schemas[name]!,
        allowOld: true,
        allowNew: true,
        contextLabel: `Schema '${m.metadata.name}' transitionCheck '${tc.name}'`,
      });
      if (problem) {
        diagnostics.push(
          validateDiagnostic({
            code: "SCHEMA_TRANSITION_CHECK_INVALID",
            severity: "error",
            ...atSource(source, pointer),
            message: problem,
          }),
        );
        continue;
      }
      transitionChecks.push({ name: tc.name, when: parsed.expr, source: tc.when, message: tc.message });
    }
    if (transitionChecks.length) schemas[name] = { ...schemas[name]!, transitionChecks };
  }
  // a lock (#1822) compiles like a check, as the WHERE of a read of its own Schema; its subqueries read stored rows (no reader
  // scope), or a referencing row the caller cannot see would let the write through. Indexes are all known by now.
  const field = (schema: string, column: string) =>
    schemas[schema]!.names?.[column] ?? Object.keys(NATIVE_COLUMNS).find(f => NATIVE_COLUMNS[f] === column) ?? column;
  for (const { manifest: m, source } of linked.schemas) {
    const name = m.metadata.name.toLowerCase(),
      locks: NonNullable<PlanSchema["locks"]>[number][] = [];
    for (const [i, lock] of (m.spec.lock ?? []).entries()) {
      const pointer = `/spec/lock/${i}/when`;
      const res = await whereOf(name, lock.when);
      if (!res.ok) {
        diagnostics.push(toDiagnostic(res.diagnostic, source, pointer));
        continue;
      }
      const select: SqlNode | undefined = res.plan.stmts[0]?.SelectStmt,
        where: SqlNode | undefined = select?.whereClause;
      // `when` is spliced after WHERE: a GROUP BY, ORDER BY or LIMIT it carries would land on the read and be dropped
      const tail = Object.keys(select ?? {}).find(
        k => !["targetList", "fromClause", "whereClause", "op", "limitOption"].includes(k),
      );
      const problem = tail
        ? `a lock's when is one boolean expression: ${tail} is refused`
        : where
          ? lockShapeProblem(where, schemas, name)
          : "a lock is one boolean expression";
      if (problem) {
        diagnostics.push(toDiagnostic({ code: "SQL_SHAPE", message: problem }, source, pointer));
        continue;
      }
      const unindexed = lockIndexProblem(where!, schemas);
      if (unindexed) {
        const target = schemas[unindexed.schema]!.name,
          columns = unindexed.columns.map(c => field(unindexed.schema, c));
        diagnostics.push(
          validateDiagnostic({
            code: "LOCK_INDEX_MISSING",
            severity: "error",
            ...atSource(source, pointer),
            message: `Schema '${m.metadata.name}' lock '${lock.name}': no index serves its EXISTS on '${target}', which every guarded write runs. ${columns.length ? `Declare indexes: [[${columns.join(", ")}]] on Schema '${target}'` : unindexed.or ? "OR is not index-proven: split it into separate locks, each with an equality on an indexed column" : `Correlate the subquery to the locked row by an equality on one of '${target}''s columns (e.g. ${target}.<field> = ${name}.id), then index that column`} (handbook: reference/schema.md#locks).`,
          }),
        );
        continue;
      }
      // every subquery relation gets a reserved alias (authored `_mantle*` aliases are refused), so no statement alias the lock is
      // spliced into can capture its references; a reference to the locked row (`<schema>.col`) is left for the write's alias
      let serial = 0;
      const rename = (n: unknown, from: string, to: string): void => {
        if (!n || typeof n !== "object") return;
        const f = (n as SqlNode).ColumnRef?.fields;
        if (f?.length === 2 && f[0].String?.sval === from) f[0] = { String: { sval: to } };
        Object.values(n).forEach(x => rename(x, from, to));
      };
      const system = (n: unknown): void => {
        if (!n || typeof n !== "object") return;
        const s = (n as SqlNode).SubLink?.subselect?.SelectStmt,
          v = s?.fromClause?.[0]?.RangeVar;
        if (v) {
          const to = `_mantle_lock_${serial++}`;
          rename(s, v.alias?.aliasname ?? v.relname, to);
          v.alias = { aliasname: to };
          v.mantle = "system";
        }
        Object.values(n).forEach(system);
      };
      system(where);
      locks.push({ name: lock.name, on: [...lock.on], when: where!, message: lock.message });
    }
    if (locks.length) schemas[name] = { ...schemas[name]!, locks };
  }

  // a View compiles after the Views it reads; a cycle is refused
  type LinkedView = (typeof linked.views)[number];
  const order: LinkedView[] = [];
  const state = new Map<string, "visiting" | "done">();
  const reads = new Map(
    await Promise.all(
      linked.views.map(
        async x =>
          [
            x.manifest.metadata.name,
            [...(await relationNames(x.manifest.spec.sql))].filter(r => readable.has(r)),
          ] as const,
      ),
    ),
  );
  const procedureReads = new Map(
    await Promise.all(
      linked.procedures.flatMap(({ manifest: p }) => {
        const sql = (p.spec.handler as { sql?: string }).sql;
        return sql === undefined
          ? []
          : [(async () => [sql, [...(await relationNames(sql))].filter(r => readable.has(r))] as const)()];
      }),
    ),
  );
  const viewRefs = (sql: string): readonly string[] =>
    reads.get(linked.views.find(x => x.manifest.spec.sql === sql)?.manifest.metadata.name ?? "") ??
    procedureReads.get(sql) ??
    [];
  const visit = (x: LinkedView, path: string[]): void => {
    const name = x.manifest.metadata.name;
    if (state.get(name) === "done") return;
    if (state.get(name) === "visiting") {
      diagnostics.push(
        toDiagnostic(
          { code: "SQL_RELATION", message: `View '${name}' reads itself: ${[...path, name].join(" -> ")}` },
          x.source,
          "/spec/sql",
        ),
      );
      return;
    }
    state.set(name, "visiting");
    for (const r of reads.get(name) ?? []) visit(refOf.get(r)!, [...path, name]);
    state.set(name, "done");
    order.push(x);
  };
  for (const x of linked.views) visit(x, []);
  const compiled = new Map<string, SqlPlan | undefined>();
  for (const { manifest: v, source } of order) {
    // a View that reads one that failed (or a cycle) is not compiled: the first diagnostic is the one to fix
    if ((reads.get(v.metadata.name) ?? []).some(r => !refs[r]?.select)) continue;
    const result = await compile("view", v.spec.sql, v.spec.input, source, "/spec/sql", v.spec.surface === "public");
    const plan = result?.plan;
    compiled.set(v.metadata.name, plan);
    const ref = refName(v.metadata.name);
    if (plan && readable.has(ref)) refs[ref] = { select: result!.reference };
  }
  const views: Record<string, PlanView> = {};
  for (const { manifest: v, source } of linked.views) {
    const plan = compiled.get(v.metadata.name);
    const cacheProblem = plan && v.spec.cache ? viewCacheProblem(plan.stmts, schemas) : undefined;
    if (cacheProblem)
      diagnostics.push(
        validateDiagnostic({
          code: "VIEW_CACHE_INVALID",
          severity: "error",
          ...atSource(source, "/spec/cache"),
          message: `View '${v.metadata.name}': ${cacheProblem}.`,
        }),
      );
    const outputs = plan ? viewOutputs(plan, schemas) : undefined;
    const columns = outputs?.columns ?? {};
    // searchFields and filterFields become conditions on the View's outputs (ADR-0032 decision 5), so each must name one
    const list = (v.spec.uiSchema?.["list"] ?? {}) as Record<string, string[] | undefined>;
    for (const key of ["searchFields", "filterFields"] as const)
      for (const [i, f] of (list[key] ?? []).entries()) {
        if (!outputs?.keys || outputs.keys.some(k => k === f || k === f.toLowerCase())) continue;
        diagnostics.push(
          validateDiagnostic({
            code: "VIEW_UI_INVALID",
            severity: "error",
            ...atSource(source, `/spec/uiSchema/list/${key}/${i}`),
            value: f,
            expected: `one of the View's outputs: ${outputs.keys.join(", ")}`,
            message: `View '${v.metadata.name}' uiSchema.list.${key} names '${f}', which the View's SELECT does not output.`,
          }),
        );
      }
    // a column is read off the row by its exact key: a field read carries the declared name, anything else the name SQL gave it
    const wire = (outputs?.keys ?? []).map(k =>
      columns[k]?.field === k ? (schemas[columns[k]!.schema]!.names?.[k] ?? k) : k,
    );
    for (const [i, f] of (list["columns"] ?? []).entries()) {
      if (!outputs?.keys || wire.includes(f)) continue;
      const folded = wire.find(k => k.toLowerCase() === f.toLowerCase());
      diagnostics.push(
        validateDiagnostic({
          code: "VIEW_UI_INVALID",
          severity: "error",
          ...atSource(source, `/spec/uiSchema/list/columns/${i}`),
          value: f,
          expected: `one of the View's outputs: ${wire.join(", ")}`,
          message: folded
            ? `View '${v.metadata.name}' uiSchema.list.columns names '${f}', but the row carries '${folded}': an unquoted alias folds to lower case, so write AS "${f}".`
            : `View '${v.metadata.name}' uiSchema.list.columns names '${f}', which the View's SELECT does not output.`,
        }),
      );
    }
    if (plan)
      views[v.metadata.name] = {
        ...plan,
        ...(Object.keys(columns).length ? { columns } : {}),
        ...(v.spec.title ? { title: v.spec.title } : {}),
        ...(v.spec.description ? { description: v.spec.description } : {}),
        ...(v.spec.uiSchema ? { uiSchema: v.spec.uiSchema } : {}),
        inputs: typesOf(v.spec.input),
        ...(v.spec.input ? { input: v.spec.input } : {}),
        source: v.spec.sql,
        surface: v.spec.surface,
        ...(v.spec.requires ? { requires: v.spec.requires } : {}),
        ...(v.spec.cache ? { sharedMaxAge: v.spec.cache.sharedMaxAge } : {}),
      };
  }
  const procedures: Record<string, PlanProcedure> = Object.create(null);
  const declaredSchema = new Map(
    linked.schemas.map(x => [x.manifest.metadata.name.toLowerCase(), x.manifest.metadata.name]),
  );
  /** ADR-0032 decision 2: a program with exactly one row op that pins `id` to an input gets that target, by the rule Store classifies with. */
  const inferTarget = (p: ProcedureManifest, stmts: readonly SqlNode[]) => {
    const rows = stmts.filter(s => classify(s) === "row");
    const pinned = rows.length === 1 ? pinnedTarget(rows[0]!) : undefined;
    const props = Object.keys(p.spec.input.properties ?? {});
    const declared = (lower: string) => props.find(k => k.toLowerCase() === lower);
    const id = pinned && declared(pinned.id);
    const schema = pinned && declaredSchema.get(pinned.schema.toLowerCase());
    // the same shape an explicit target must have: a required string id (PROCEDURE_TARGET_INVALID otherwise)
    if (
      !pinned ||
      !id ||
      !schema ||
      !p.spec.input.required?.includes(id) ||
      p.spec.input.properties![id]!.type !== "string"
    )
      return undefined;
    const version = pinned.version && declared(pinned.version);
    // the same shapes an explicit target must have: a numeric version, or none at all
    if (version && !["number", "integer"].includes(String(p.spec.input.properties![version]!.type))) return undefined;
    return { schema, id, ...(version ? { version } : {}) };
  };
  for (const { manifest: p, source } of linked.procedures) {
    const common = {
      ...(p.spec.title ? { title: p.spec.title } : {}),
      ...(p.spec.description ? { description: p.spec.description } : {}),
      ...(p.spec.uiSchema ? { uiSchema: p.spec.uiSchema } : {}),
      input: p.spec.input,
      output: p.spec.output,
      inputs: typesOf(p.spec.input),
      ...(p.spec.requires ? { requires: p.spec.requires } : {}),
      ...(p.spec.mcp ? { mcp: p.spec.mcp } : {}),
    };
    if ("ref" in p.spec.handler) {
      procedures[p.metadata.name] = {
        ...common,
        ...(p.spec.target ? { target: p.spec.target } : {}),
        handler: { ref: p.spec.handler.ref },
        ...(p.spec.db ? { db: p.spec.db } : {}),
      };
      continue;
    }
    // #1874: `steps` compile as the program they join to (same batch, same checks), once each step is one statement
    const { sql, steps } = p.spec.handler;
    let single = true;
    for (const [i, step] of (steps ?? []).entries()) {
      const n = await statementCount(step.sql);
      if (n === 1) continue;
      single = false;
      diagnostics.push(
        toDiagnostic(
          typeof n === "number"
            ? {
                code: "SQL_SHAPE",
                message: `Procedure '${p.metadata.name}' handler.steps[${i}] must be exactly one statement; it has ${n || "none"}. Write each statement as its own step`,
              }
            : n,
          source,
          `/spec/handler/steps/${i}/sql`,
        ),
      );
    }
    const plan = single
      ? (
          await compile(
            "procedure",
            sql,
            p.spec.input,
            source,
            "/spec/handler/sql",
            false,
            steps && stepProgram(steps).lines,
          )
        )?.plan
      : undefined;
    const target = p.spec.target ?? (plan ? inferTarget(p, plan.stmts) : undefined);
    for (const stmt of plan?.stmts ?? []) {
      const write = stmt.UpdateStmt ?? stmt.InsertStmt,
        columns = write ? protectedColumns(schemas[write.relation.relname]!) : [];
      const sets = stmt.UpdateStmt?.targetList ?? stmt.InsertStmt?.onConflictClause?.targetList ?? [];
      if (sets.some((set: SqlNode) => columns.includes(set.ResTarget.name.toLowerCase())))
        diagnostics.push(
          validateDiagnostic({
            code: "USER_FIELD_POSITION",
            severity: "error",
            path: `procedures/${p.metadata.name}/handler/sql`,
            message: "The scoped column is never writable through SET.",
          }),
        );
    }
    // #1874: onNoRows turns a set-op write into one that must write a row; a row op already must change exactly one. (A step
    // that is a read never gets here: a Procedure statement is a write.)
    for (const [i, step] of (plan ? (steps ?? []) : []).entries()) {
      if (!step.onNoRows || classify(plan!.stmts[i]!) !== "row") continue;
      const at = `/spec/handler/steps/${i}/onNoRows`;
      diagnostics.push(
        validateDiagnostic({
          code: "SQL_SHAPE",
          severity: "error",
          ...atSource(source, at),
          value: step.onNoRows,
          message: `Procedure '${p.metadata.name}' handler.steps[${i}].onNoRows applies to a set-op write; this step is a row op (one-row INSERT … VALUES, or UPDATE/DELETE with WHERE id = …), which already must change exactly one row.`,
        }),
      );
    }
    if (plan)
      procedures[p.metadata.name] = {
        ...common,
        ...(target ? { target } : {}),
        handler: { sql: plan, source: sql, ...(steps ? { steps } : {}) },
      };
  }
  if (diagnostics.length) return { ok: false, diagnostics };
  // `restrict`: extra row terms a target puts on the Schemas its SQL reads. The scope's two terms, joined by AND or OR
  // (ADR-0046, #2105; `scope` is AND-only), AND-ed onto the scope, so it never widens.
  const touched = (node: unknown, includeCtes = false, found = new Set<string>()): Set<string> => {
    if (!node || typeof node !== "object") return found;
    const n = node as SqlNode,
      rel = includeCtes || n.RangeVar?.mantle !== "cte" ? n.RangeVar?.relname : undefined;
    if (rel) found.add(rel);
    for (const kind of ["InsertStmt", "UpdateStmt", "DeleteStmt"])
      if (n[kind]?.relation?.relname) found.add(n[kind].relation.relname);
    Object.values(node).forEach(child => touched(child, includeCtes, found));
    return found;
  };
  type Restrict = NonNullable<PlanView["restrict"]>;
  const restrictOf = (
    kind: "views" | "procedures",
    name: string,
    raw: Readonly<Record<string, string>> | undefined,
    stmts: unknown,
  ) => {
    if (!raw) return undefined;
    if (typeof raw !== "object" || Array.isArray(raw)) {
      diagnostics.push(
        validateDiagnostic({
          code: "USER_FIELD_CONFLICT",
          severity: "error",
          path: `${kind}/${name}/restrict`,
          message: `restrict maps each Schema to a predicate, e.g. restrict: { orders: "author_id = auth.uid()" }.`,
        }),
      );
      return undefined;
    }
    const read = touched(stmts),
      out: Record<string, Restrict[string]> = {};
    for (const [key, text] of Object.entries(raw)) {
      const table = key.toLowerCase(),
        schema = schemas[table],
        path = `${kind}/${name}/restrict/${key}`;
      const fail = (message: string) => {
        diagnostics.push(validateDiagnostic({ code: "USER_FIELD_CONFLICT", severity: "error", path, message }));
      };
      if (!schema || !read.has(table)) {
        fail(`restrict key '${key}' is not a Schema this target's SQL reads.`);
        continue;
      }
      const template = parseRestrict(text);
      if (typeof template === "string") {
        fail(`restrict: ${template}`);
        continue;
      }
      const column = (c: string) => Object.keys(schema.fields).find(f => f === c.toLowerCase());
      // `= auth.uid()` must read a column the system stamps from the caller, or a writer could claim someone else's rows.
      const writable = [template.owner, ...template.or.flat().map(t => ("owner" in t ? t.owner : undefined))].find(
        o => o && o.toLowerCase() !== "author_id" && o.toLowerCase() !== schema.scope,
      );
      if (writable) {
        fail(
          `restrict '${writable} = auth.uid()': use author_id (stamped from the caller on insert) or the Schema's own '= auth.uid()' scope column; '${writable}' is writable.`,
        );
        continue;
      }
      const owner = template.owner?.toLowerCase();
      // Each distinct term is resolved once, so a mistake the CNF rewrite copies into several clauses is reported once.
      const resolved = new Map<string, UserScope[]>();
      const userTerm = (t: { column: string; field: string }) => {
        const key = `${t.column.toLowerCase()}\0${t.field}`;
        if (!resolved.has(key)) resolved.set(key, resolveTerm(t));
        return resolved.get(key)!;
      };
      const resolveTerm = ({ column: c, field }: { column: string; field: string }): UserScope[] => {
        const found = column(c);
        if (!found) {
          fail(`restrict column '${c}' is not a field of '${schema.name}'.`);
          return [];
        }
        const property = schema.schema?.properties?.[schema.names?.[found] ?? c],
          type = property?.type === "string" ? ("string" as const) : ("number" as const);
        try {
          registerUserField(userFields, field, {
            type,
            ...([property?.type].flat().includes("integer") ? { integer: true as const } : {}),
            multiple: true,
            ...(property?.enum ? { enum: property.enum as (string | number)[] } : {}),
          });
        } catch (error) {
          if (!(error instanceof SqlRefusal)) throw error;
          fail(error.message);
        }
        return [{ column: found, field, type }];
      };
      // A bare `auth.user('field')` (#2188) names no column: its field is a single boolean.
      const flag = ({ field }: { field: string }) => {
        if (!resolved.has(field)) {
          resolved.set(field, []);
          try {
            registerUserField(userFields, field, { type: "boolean", multiple: false });
          } catch (error) {
            if (!(error instanceof SqlRefusal)) throw error;
            fail(error.message);
          }
        }
        return [{ field }];
      };
      const terms = template.terms.flatMap(userTerm);
      // A clause of two or more terms (#2105): its terms in canonical order, so describe and composition compare clauses.
      const or = template.or.map(clause =>
        clause
          .flatMap((t): RestrictTerm[] =>
            "owner" in t ? [{ owner: t.owner.toLowerCase() }] : "column" in t ? userTerm(t) : flag(t),
          )
          .sort((a, b) => (canonical(a) < canonical(b) ? -1 : 1)),
      );
      out[table] = { ...(owner ? { owner } : {}), terms, ...(or.length ? { or } : {}) };
    }
    return Object.keys(out).length ? out : undefined;
  };
  // A restricted View stays restricted when another target reads it: that target carries the View's restrict too
  // (AND-ed onto every relation of the Schema it names). `order` lists a View after the Views it reads.
  const inherit = (own: Restrict | undefined, sql: string | undefined, path: string): Restrict | undefined => {
    const merged: Record<string, { owner?: string; terms: UserScope[]; or?: (readonly RestrictTerm[])[] }> =
      Object.fromEntries(
        Object.entries(own ?? {}).map(([k, r]) => [
          k,
          { ...(r.owner ? { owner: r.owner } : {}), terms: [...r.terms], ...(r.or ? { or: [...r.or] } : {}) },
        ]),
      );
    for (const ref of sql === undefined ? [] : viewRefs(sql))
      for (const [table, r] of Object.entries(views[refOf.get(ref)!.manifest.metadata.name]?.restrict ?? {})) {
        const into = (merged[table] ??= { terms: [] });
        if (r.owner && into.owner && r.owner !== into.owner) {
          diagnostics.push(
            validateDiagnostic({
              code: "USER_FIELD_CONFLICT",
              severity: "error",
              path,
              message: `reads Views whose restrict on '${table}' names different owner columns.`,
            }),
          );
          continue;
        }
        if (r.owner) into.owner = r.owner;
        for (const t of r.terms)
          if (!into.terms.some(x => x.column === t.column && x.field === t.field)) into.terms.push(t);
        for (const clause of r.or ?? [])
          if (!into.or?.some(x => canonical(x) === canonical(clause))) (into.or ??= []).push(clause);
      }
    return Object.keys(merged).length ? merged : undefined;
  };
  for (const { manifest: v } of order) {
    const view = views[v.metadata.name],
      restrict =
        view &&
        inherit(
          restrictOf("views", v.metadata.name, v.spec.restrict, view.stmts),
          v.spec.sql,
          `views/${v.metadata.name}/restrict`,
        );
    if (restrict) views[v.metadata.name] = { ...view!, restrict };
  }
  for (const { manifest: p } of linked.procedures) {
    const proc = procedures[p.metadata.name];
    if (p.spec.restrict && proc && "ref" in proc.handler) {
      diagnostics.push(
        validateDiagnostic({
          code: "USER_FIELD_CONFLICT",
          severity: "error",
          path: `procedures/${p.metadata.name}/restrict`,
          message: "restrict applies to SQL Procedures; a ref handler restricts rows through its scoped ctx.store.",
        }),
      );
      continue;
    }
    const restrict =
      proc &&
      "sql" in proc.handler &&
      inherit(
        restrictOf("procedures", p.metadata.name, p.spec.restrict, proc.handler.sql.stmts) || undefined,
        (p.spec.handler as { sql?: string }).sql,
        `procedures/${p.metadata.name}/restrict`,
      );
    // The one place the trusted-only rule is decided (policy.ts insert enforces it): INSERT ... SELECT into a field-scoped
    // table, or an insert into one this target restricts. Without a field scope a restricted insert fails generation.
    const trustedOnly =
      !!proc &&
      "sql" in proc.handler &&
      proc.handler.sql.stmts.some(stmt => {
        const ins = stmt.InsertStmt,
          t = String(ins?.relation.relname ?? "").toLowerCase();
        return (
          !!ins &&
          ((!!schemas[t]?.userScopes?.length &&
            (!ins.selectStmt?.SelectStmt?.valuesLists || !!(restrict && restrict[t]))) ||
            // INSERT ... SELECT that writes a reference to a scoped Schema (#1757): the check reads the one VALUES row
            (!ins.selectStmt?.SelectStmt?.valuesLists &&
              !!schemas[t] &&
              refChecks(schemas[t], schemas).some(r =>
                ins.cols?.some((x: SqlNode) => String(x.ResTarget.name).toLowerCase() === r.column),
              )))
        );
      });
    if (restrict || trustedOnly)
      procedures[p.metadata.name] = {
        ...proc!,
        ...(restrict ? { restrict } : {}),
        ...(trustedOnly ? { trustedOnly: true as const } : {}),
      };
  }
  const transportTriggers = linked.triggers.filter(
    (
      entry,
    ): entry is typeof entry & {
      readonly manifest: {
        readonly spec: Exclude<typeof entry.manifest.spec, DbTriggerManifestSpec | ScheduleTriggerManifestSpec>;
      };
    } => !isDbTriggerSpec(entry.manifest.spec) && !isScheduleTriggerSpec(entry.manifest.spec),
  );
  const triggers: Record<string, PlanTrigger> = Object.fromEntries(
    transportTriggers.map(({ manifest: { metadata, spec } }): [string, PlanTrigger] => [
      metadata.name,
      "view" in spec.target
        ? { source: spec.source as HttpViewSource, view: spec.target.view }
        : { source: spec.source as TriggerSource, procedure: spec.target.procedure },
    ]),
  );
  // Compile scheduled Triggers (ADR-0049): isolated from transport `plan.triggers` and `targetHash`.
  const schedules: Record<string, PlanSchedule> = Object.create(null);
  for (const entry of linked.triggers) {
    const spec = entry.manifest.spec;
    if (!isScheduleTriggerSpec(spec)) continue;
    const isSweep = entry.target.manifest.kind === "Schema";
    Object.defineProperty(schedules, entry.manifest.metadata.name, {
      enumerable: true,
      configurable: true,
      writable: true,
      value: {
        cron: normalizePosixCron(spec.source.cron),
        procedure: spec.target.procedure,
        ...(spec.target.input !== undefined ? { input: spec.target.input } : {}),
        ...(isSweep ? { sweep: true as const } : {}),
      } satisfies PlanSchedule,
    });
  }
  // Compile database-event Triggers (ADR-0048: AFTER -> single INSERT)
  const dbTriggers: Record<string, PlanDbTrigger> = Object.create(null);
  for (const entry of linked.triggers) {
    const spec = entry.manifest.spec;
    if (!isDbTriggerSpec(spec)) continue;
    const { manifest: t, source } = entry;
    const sourceKey = spec.on.schema.toLowerCase();
    const targetKey = spec.insert.schema.toLowerCase();
    const sourceSchema = schemas[sourceKey];
    const targetSchema = schemas[targetKey];
    if (!sourceSchema || !targetSchema) continue; // graph validation already reported missing Schema

    const allowOld = !spec.on.events.includes("insert");
    const allowNew = !spec.on.events.includes("delete");
    let compiledWhen: SqlNode | undefined;
    let triggerFailed = false;

    if (spec.when !== undefined) {
      const parsed = await parseTriggerWhen(spec.when);
      if (!parsed.ok) {
        diagnostics.push(
          validateDiagnostic({
            code: "TRIGGER_DB_VALUE_INVALID",
            severity: "error",
            ...atSource(source, "/spec/when"),
            message: `Trigger '${t.metadata.name}' when: ${parsed.message}`,
          }),
        );
        triggerFailed = true;
      } else {
        const problem = validateBooleanTriggerExpr(parsed.expr, {
          sourceSchemaName: sourceSchema.name,
          sourceSchema,
          allowOld,
          allowNew,
          contextLabel: `Trigger '${t.metadata.name}' when`,
        });
        if (problem) {
          diagnostics.push(
            validateDiagnostic({
              code: "TRIGGER_DB_VALUE_INVALID",
              severity: "error",
              ...atSource(source, "/spec/when"),
              message: problem,
            }),
          );
          triggerFailed = true;
        } else {
          compiledWhen = parsed.expr;
        }
      }
    }
    if (triggerFailed) continue;

    const requiredLower = new Set((targetSchema.schema.required ?? []).map(r => r.toLowerCase()));
    const targetScopeCols = new Set([
      ...(targetSchema.scope ? [targetSchema.scope] : []),
      ...(targetSchema.userScopes ?? []).map(u => u.column),
    ]);
    const compiledValues: { readonly column: string; readonly expr: SqlNode; readonly source: string }[] = [];
    const valueByLower = new Map<string, { rawKey: string; expr: SqlNode }>();

    for (const [rawKey, exprText] of Object.entries(spec.insert.values)) {
      const col = rawKey.toLowerCase();
      const targetType = targetSchema.fields[col];
      if (!targetType || targetType === "geo") continue; // graph validation already reported
      const ptr = `/spec/insert/values/${escapeJsonPointerSegment(rawKey)}`;
      const parsed = await parseTriggerScalarExpr(exprText);
      if (!parsed.ok) {
        diagnostics.push(
          validateDiagnostic({
            code: "TRIGGER_DB_VALUE_INVALID",
            severity: "error",
            ...atSource(source, ptr),
            message: `Trigger '${t.metadata.name}' insert.values.${rawKey}: ${parsed.message}`,
          }),
        );
        triggerFailed = true;
        break;
      }
      const authoredProp = targetSchema.names[col] ?? rawKey;
      const propSchema = targetSchema.schema.properties?.[authoredProp];
      const allowsNull =
        propSchema?.nullable === true || (Array.isArray(propSchema?.type) && propSchema.type.includes("null"));
      const targetInRequired = requiredLower.has(col) || targetScopeCols.has(col);
      const targetRequired = (requiredLower.has(col) && !allowsNull) || targetScopeCols.has(col);
      const problem = validateDbTriggerValueExpr(parsed.expr, {
        sourceSchemaName: sourceSchema.name,
        sourceSchema,
        allowOld,
        allowNew,
        contextLabel: `Trigger '${t.metadata.name}' insert.values.${rawKey}`,
        targetSchemaName: targetSchema.name,
        targetColumn: rawKey,
        targetType,
        targetRequired,
        targetInRequired,
        targetPropertySchema: propSchema,
      });
      if (problem) {
        diagnostics.push(
          validateDiagnostic({
            code: "TRIGGER_DB_VALUE_INVALID",
            severity: "error",
            ...atSource(source, ptr),
            message: problem,
          }),
        );
        triggerFailed = true;
        break;
      }
      compiledValues.push({ column: col, expr: parsed.expr, source: exprText });
      valueByLower.set(col, { rawKey, expr: parsed.expr });
    }

    if (!triggerFailed) {
      const expectedQual: "old" | "new" = spec.on.events.includes("delete") ? "old" : "new";
      // Verify direct scope column projection from source row into target scope columns
      if (targetSchema.scope) {
        const entryVal = valueByLower.get(targetSchema.scope);
        const ref = directRowColumnRef(entryVal?.expr);
        if (!ref || ref.qualifier !== expectedQual || ref.column !== sourceSchema.scope) {
          diagnostics.push(
            validateDiagnostic({
              code: "TRIGGER_DB_SCOPE_MISMATCH",
              severity: "error",
              ...atSource(
                source,
                entryVal ? `/spec/insert/values/${escapeJsonPointerSegment(entryVal.rawKey)}` : "/spec/insert/values",
              ),
              message: `Trigger '${t.metadata.name}' must project '${expectedQual.toUpperCase()}.${sourceSchema.scope}' directly into owner scope column '${targetSchema.scope}'.`,
            }),
          );
          triggerFailed = true;
        }
      }
      if (!triggerFailed) {
        for (const tu of targetSchema.userScopes ?? []) {
          const su = (sourceSchema.userScopes ?? []).find(u => u.field === tu.field);
          const entryVal = valueByLower.get(tu.column);
          const ref = directRowColumnRef(entryVal?.expr);
          if (!su || !ref || ref.qualifier !== expectedQual || ref.column !== su.column) {
            diagnostics.push(
              validateDiagnostic({
                code: "TRIGGER_DB_SCOPE_MISMATCH",
                severity: "error",
                ...atSource(
                  source,
                  entryVal ? `/spec/insert/values/${escapeJsonPointerSegment(entryVal.rawKey)}` : "/spec/insert/values",
                ),
                message: `Trigger '${t.metadata.name}' must project '${expectedQual.toUpperCase()}.${su?.column ?? tu.column}' directly into scope column '${tu.column}' (auth.user('${tu.field}')).`,
              }),
            );
            triggerFailed = true;
            break;
          }
        }
      }
      // Verify x-mantle-ref rule (ADR-0048 §2.2): allowed only when referencing on.schema via NEW/OLD.<field>
      // or when both insert.schema and the resolved referenced Schema are unscoped.
      if (!triggerFailed) {
        const targetIsUnscoped = !targetSchema.scope && !(targetSchema.userScopes?.length ?? 0);
        for (const { column, expr } of compiledValues) {
          const authoredProp = targetSchema.names[column] ?? column;
          const prop = targetSchema.schema.properties?.[authoredProp];
          const mref = prop ? resolveMantleRef(prop) : undefined;
          if (!mref) continue;
          const refSchemaKey = mref.schema.toLowerCase();
          const refSchema = Object.hasOwn(schemas, refSchemaKey) ? schemas[refSchemaKey] : undefined;
          const directRef = directRowColumnRef(expr);
          const refsSourceDirectly =
            refSchemaKey === sourceKey && directRef !== undefined && directRef.column === mref.field.toLowerCase();
          const unscopedRef =
            refSchema !== undefined && targetIsUnscoped && !refSchema.scope && !(refSchema.userScopes?.length ?? 0);
          if (!refsSourceDirectly && !unscopedRef) {
            const rawKey = valueByLower.get(column)?.rawKey ?? column;
            diagnostics.push(
              validateDiagnostic({
                code: "TRIGGER_DB_SCOPE_MISMATCH",
                severity: "error",
                ...atSource(source, `/spec/insert/values/${escapeJsonPointerSegment(rawKey)}`),
                message: !refSchema
                  ? `Trigger '${t.metadata.name}' writes x-mantle-ref column '${rawKey}' referencing undeclared Schema '${mref.schema}'.`
                  : `Trigger '${t.metadata.name}' writes x-mantle-ref column '${rawKey}' (referencing '${mref.schema}.${mref.field}'); v1 permits x-mantle-ref writes only via ${expectedQual.toUpperCase()}.${mref.field} to source Schema '${sourceSchema.name}' or between unscoped Schemas.`,
              }),
            );
            triggerFailed = true;
            break;
          }
        }
      }
    }

    if (!triggerFailed) {
      const ofCols = spec.on.of
        ? [
            ...new Set(
              spec.on.of.flatMap(c => {
                const lower = c.toLowerCase();
                return sourceSchema.fields[lower] === "geo" ? [`${lower}_lat`, `${lower}_lng`] : [lower];
              }),
            ),
          ]
        : undefined;
      compiledValues.sort((a, b) => (a.column < b.column ? -1 : a.column > b.column ? 1 : 0));
      Object.defineProperty(dbTriggers, t.metadata.name, {
        value: {
          on: {
            schema: sourceSchema.name,
            events: [...spec.on.events],
            ...(ofCols ? { of: ofCols } : {}),
          },
          ...(compiledWhen ? { when: compiledWhen, whenSource: spec.when } : {}),
          insert: {
            schema: targetSchema.name,
            values: compiledValues,
          },
        },
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }

  // Physical DDL name collision detection across all transitionChecks and dbTriggers (PG 63-byte ident limit)
  const seenFunctions = new Map<string, string>();
  const seenTableTriggers = new Map<string, string>();
  const claimFn = (fnName: string, label: string, source: SourceLocation, pointer: string): boolean => {
    const prevFn = seenFunctions.get(fnName);
    if (prevFn && prevFn !== label) {
      diagnostics.push(
        validateDiagnostic({
          code: "DDL_NAME_COLLISION",
          severity: "error",
          ...atSource(source, pointer),
          message: `${label} physical DDL function name '${fnName}' collides with ${prevFn}. Rename one.`,
        }),
      );
      return false;
    }
    seenFunctions.set(fnName, label);
    return true;
  };
  const claimTrg = (
    table: string,
    trigName: string,
    label: string,
    source: SourceLocation,
    pointer: string,
  ): boolean => {
    const tableKey = `${table}\0${trigName}`;
    const prevTrg = seenTableTriggers.get(tableKey);
    if (prevTrg && prevTrg !== label) {
      diagnostics.push(
        validateDiagnostic({
          code: "DDL_NAME_COLLISION",
          severity: "error",
          ...atSource(source, pointer),
          message: `${label} physical DDL trigger name '${trigName}' on '${table}' collides with ${prevTrg}. Rename one.`,
        }),
      );
      return false;
    }
    seenTableTriggers.set(tableKey, label);
    return true;
  };
  for (const { manifest: m, source } of linked.schemas) {
    const sKey = m.metadata.name.toLowerCase();
    for (const [i, tc] of (schemas[sKey]?.transitionChecks ?? []).entries()) {
      const id = transitionCheckIdent(sKey, tc.name);
      const label = `Schema '${m.metadata.name}' transitionCheck '${tc.name}'`;
      const ptr = `/spec/transitionChecks/${i}/name`;
      if (claimFn(id.fn, label, source, ptr)) claimTrg(sKey, id.trigger, label, source, ptr);
    }
  }
  for (const { manifest: t, source } of linked.triggers) {
    if (!isDbTriggerSpec(t.spec) || !Object.hasOwn(dbTriggers, t.metadata.name)) continue;
    const dbt = dbTriggers[t.metadata.name]!;
    const sKey = dbt.on.schema.toLowerCase();
    const label = `Trigger '${t.metadata.name}'`;
    const pgId = dbTriggerIdent(t.metadata.name, sKey);
    if (!claimFn(pgId.fn, label, source, "/metadata/name")) continue;
    if (!claimTrg(sKey, pgId.trigger, label, source, "/metadata/name")) continue;
    for (const ev of dbt.on.events) {
      const evId = dbTriggerIdent(t.metadata.name, sKey, ev);
      if (!claimTrg(sKey, evId.trigger, label, source, "/metadata/name")) break;
    }
  }
  // Declarations merge last, so each is checked against every use (ADR-0046, 2026-12-01 amendment).
  const descriptions: Record<string, LocalizedText> = Object.create(null);
  for (const { manifest: m, source } of linked.userFields) {
    const { type, multiple = false, enum: values, description } = m.spec;
    try {
      declareUserField(userFields, m.metadata.name, {
        type: type === "integer" ? "number" : type,
        ...(type === "integer" ? { integer: true as const } : {}),
        multiple,
        ...(values ? { enum: values } : {}),
      });
    } catch (error) {
      if (!(error instanceof SqlRefusal)) throw error;
      diagnostics.push(
        validateDiagnostic({
          code: error.code,
          severity: "error",
          ...atSource(source, "/spec"),
          message: error.message,
        }),
      );
    }
    if (description) descriptions[m.metadata.name] = description;
  }
  const warnings: string[] = [];
  // A boolean field's values are true and false.
  for (const [field, spec] of Object.entries(userFields))
    if (!spec.enum && spec.type !== "boolean")
      warnings.push(
        `USER_FIELD_VALUES_UNENUMERATED: '${field}' has no enum; no generated list of all values is available.`,
      );
  const scopedFields = (schema: string) =>
    (schemas[schema]?.userScopes ?? [])
      .map(u => u.field)
      .sort()
      .join(",");
  for (const [name, view] of Object.entries(views)) {
    const read = [...touched(view.stmts, true)].filter(schema => schemas[schema]);
    if (view.surface === "public" && read.some(schema => schemas[schema]!.userScopes?.length))
      warnings.push(
        `USER_SCOPE_PUBLIC_ANON_EMPTY: public View '${name}' reads field-scoped data; anonymous callers are refused (UNAUTHENTICATED).`,
      );
    if (view.surface === "admin" && read.some(schema => schemas[schema]!.userScopes?.length))
      warnings.push(
        `USER_SCOPE_ADMIN_VALUES: admin View '${name}' reads field-scoped data; admins without values for those fields see no rows.`,
      );
    const sets = new Set(read.filter(schema => schemas[schema]!.userScopes?.length).map(scopedFields));
    if (sets.size > 1)
      warnings.push(
        `USER_SCOPE_JOIN_DROPS: View '${name}' joins Schemas scoped by different fields (${[...sets].join(" / ")}); rows outside any caller set are dropped.`,
      );
  }
  // A Schema that references a field-scoped Schema must carry that Schema's terms, or it would expose rows the referenced scope hides.
  for (const schema of Object.values(schemas))
    for (const [field, property] of Object.entries(schema.schema?.properties ?? {})) {
      const raw = (property as Record<string, unknown>)["x-mantle-ref"],
        ref = typeof raw === "string" ? raw : (raw as { schema?: string } | undefined)?.schema;
      const target = ref ? schemas[ref.toLowerCase()] : undefined;
      for (const term of target ? (target.userScopes ?? []) : [])
        if (!(schema.userScopes ?? []).some(u => u.field === term.field))
          diagnostics.push(
            validateDiagnostic({
              code: "USER_FIELD_CONFLICT",
              severity: "error",
              path: `schemas/${schema.name}/scope`,
              message: `'${schema.name}.${field}' references '${target!.name}', which is scoped by auth.user('${term.field}'); scope '${schema.name}' by the same field so its rows cannot expose what that scope hides.`,
            }),
          );
    }
  // ADR-0051: a database Trigger on UPDATE or DELETE could copy the erased values elsewhere; first version: retain only.
  const erasureError = (schema: string, message: string) =>
    diagnostics.push(
      validateDiagnostic({
        code: "SCHEMA_ERASURE_INVALID",
        severity: "error",
        path: `schemas/${schema}/erasure`,
        message: `${message} (ADR-0051).`,
      }),
    );
  const actionOf = (schema: string) => erasure[schema.toLowerCase()]?.action;
  for (const [name, t] of Object.entries(dbTriggers)) {
    const action = actionOf(t.on.schema),
      target = actionOf(t.insert.schema);
    if (action && action !== "retain" && t.on.events.some(e => e === "update" || e === "delete"))
      erasureError(
        t.on.schema,
        `Schema '${t.on.schema}' declares erasure '${action}', but database Trigger '${name}' fires on ${t.on.events.join("/")} and could copy erased values elsewhere; use retain`,
      );
    // Rows a Trigger inserts carry no author_id, so erasure by author would miss the copies.
    else if (action && action !== "retain" && target && target !== "retain")
      erasureError(
        t.insert.schema,
        `Schema '${t.insert.schema}' declares erasure '${target}', but database Trigger '${name}' inserts rows copied from '${t.on.schema}' that erasure cannot find; use retain`,
      );
  }
  // #2319: erasure's UPDATE sets columns to NULL; a transition check that can never be TRUE then fails every erasure.
  for (const [key, s] of Object.entries(schemas)) {
    const e = erasure[key];
    if (!e || !s.transitionChecks?.length) continue;
    // each way erasure updates a row: its own (author_id), through a followed reference, both at once, or as a
    // co-author of a deleted owner's Schema (author_id only)
    const union = "detaches, in one UPDATE, a row the subject wrote that also follows every followed field";
    const writes: [how: string, cleared: string[]][] =
      e.action === "detach"
        ? [
            ["detaches the subject's own rows", ["author_id", ...(e.anonymize ?? [])]],
            ...(e.follow ?? []).map((column): [string, string[]] => [
              `clears '${column}' on rows that follow it`,
              [column, ...(e.anonymize ?? [])],
            ]),
            // one UPDATE: a row matched more than one way gets the union
            ...(e.follow?.length
              ? [[union, ["author_id", ...e.follow, ...(e.anonymize ?? [])]] as [string, string[]]]
              : []),
          ]
        : e.action === "delete" && s.scope
          ? [["clears author_id on rows the subject wrote for other owners", ["author_id"]]]
          : [];
    // the columns erasure matched the row on (all but anonymize) hold a value before the UPDATE; the union may be a
    // combination the Schema's checks rule out, so it assumes nothing about OLD
    const lower = (cs: string[]) => new Set(cs.map(c => c.toLowerCase()));
    for (const check of s.transitionChecks)
      for (const [how, cleared] of writes) {
        const matchedOf = (cs: string[]) => lower(how === union ? [] : cs.filter(c => !e.anonymize?.includes(c)));
        if (!allowsCleared(check.when, lower(cleared), matchedOf(cleared))) {
          // Name the column the check refuses on its own, when one does.
          const blocking = cleared.find(c => !allowsCleared(check.when, lower([c]), matchedOf([c]))) ?? cleared[0];
          erasureError(
            s.name,
            `Schema '${s.name}' declares erasure '${e.action}', which ${how} (setting ${cleared.join(", ")} to NULL), but transitionCheck '${check.name}' can never hold then, so every such erasure would fail; allow NULL in the check (for example \`… OR NEW.${blocking} IS NULL\`), or declare ${e.action === "delete" ? "retain" : "delete or retain"}`,
          );
          break;
        }
      }
  }
  // A translation of an erased entry goes with it.
  for (const s of Object.values(schemas))
    if (s.translates && actionOf(s.translates.parent) === "delete" && actionOf(s.name) && actionOf(s.name) !== "delete")
      erasureError(
        s.name,
        `Schema '${s.name}' translates '${s.translates.parent}', which declares erasure 'delete'; declare delete too`,
      );
  if (diagnostics.length) return { ok: false, diagnostics };
  return {
    ok: true,
    plan: {
      dialect: { name: dialect.name, version: dialect.version },
      schemas,
      views,
      procedures,
      triggers,
      ...(Object.keys(dbTriggers).length ? { dbTriggers } : {}),
      ...(Object.keys(schedules).length ? { schedules } : {}),
      ...(Object.keys(erasure).length ? { erasure } : {}),
      ...(Object.keys(userFields).length
        ? { access: { userFields, warnings, ...(Object.keys(descriptions).length ? { descriptions } : {}) } }
        : {}),
    },
  };
}

/** Parse a standalone trigger `when` SQL expression without allowing trailing SELECT clauses. */
async function parseTriggerWhen(
  text: string,
): Promise<{ readonly ok: true; readonly expr: SqlNode } | { readonly ok: false; readonly message: string }> {
  if (/\0|\p{Cs}/u.test(text)) {
    return { ok: false, message: "SQL expression cannot contain NUL or unpaired Unicode surrogates" };
  }
  try {
    const wrapped = `SELECT 1 WHERE ${text}`;
    const { stmts } = await parsePgSql(wrapped);
    if (stmts.length !== 1) return { ok: false, message: "must be a single SQL boolean expression" };
    const sel = stmts[0]?.SelectStmt;
    const tail = Object.keys(sel ?? {}).find(k => !["targetList", "whereClause", "op", "limitOption"].includes(k));
    if (!sel || sel.op !== "SETOP_NONE" || tail || !sel.whereClause) {
      return {
        ok: false,
        message: tail
          ? `disallowed SQL clause '${tail}' in boolean expression`
          : "must be a single SQL boolean expression",
      };
    }
    const litProblem = nonDecimalTokenProblem(await scanPgSql(wrapped));
    if (litProblem) return { ok: false, message: litProblem };
    return { ok: true, expr: stripLocations(sel.whereClause) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** Parse a standalone scalar SQL expression for `insert.values.<col>` with no trailing clauses or alias. */
async function parseTriggerScalarExpr(
  text: string,
): Promise<{ readonly ok: true; readonly expr: SqlNode } | { readonly ok: false; readonly message: string }> {
  if (/\0|\p{Cs}/u.test(text)) {
    return { ok: false, message: "SQL expression cannot contain NUL or unpaired Unicode surrogates" };
  }
  try {
    const wrapped = `SELECT ${text}`;
    const { stmts } = await parsePgSql(wrapped);
    if (stmts.length !== 1) return { ok: false, message: "must be a single scalar SQL expression" };
    const sel = stmts[0]?.SelectStmt;
    const tail = Object.keys(sel ?? {}).find(k => !["targetList", "op", "limitOption"].includes(k));
    const target = sel?.targetList?.length === 1 ? sel.targetList[0]?.ResTarget : undefined;
    if (!sel || sel.op !== "SETOP_NONE" || tail || !target?.val || target.name !== undefined) {
      return {
        ok: false,
        message: tail
          ? `disallowed SQL clause '${tail}' in value expression`
          : target?.name !== undefined
            ? "value expression cannot carry an AS alias"
            : "must be a single scalar SQL expression",
      };
    }
    const litProblem = nonDecimalTokenProblem(await scanPgSql(wrapped));
    if (litProblem) return { ok: false, message: litProblem };
    return { ok: true, expr: stripLocations(target.val) };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

/** The plugin's contract: parse, link and compile manifest sources in one call. */
export async function compilePlan(
  sources: ManifestSourceSet,
  dialect: SqlDialect = d1,
  defaultLifecycle: "operational" | "publishing" = "publishing",
): Promise<CompilePlanResult> {
  const parsed = parseManifestSources(sources, defaultLifecycle);
  if (!parsed.ok) return parsed;
  const linked = linkManifestSet(parsed.value);
  return linked.ok ? compileLinkedPlan(linked.value, dialect) : linked;
}
