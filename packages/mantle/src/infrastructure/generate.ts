import { describeApp, type AppDescription } from "../domain/describe/index.js";
/** Build-time assembly only. None of these imports enter generated applications. */
import {
  compilePlan,
  lockCondition,
  viewOutputs,
  d1Dialect,
  postgresDialect,
  lowerPlan,
  sqliteSchema,
  postgresSchema,
  type ManifestSourceSet,
  type LoweredStatement,
  type RuntimePlan,
  type SqlNode,
} from "../build/compiler.js";
import { printExpression, wireReturning, wireScalars } from "../domain/wireScalars.js";
import { boundaryType, outputType } from "../domain/columns.js";
import { castCursor, provePaging, type PagingProof } from "../domain/paging.js";
import { dialect as sqliteDialect } from "../kernel/dialect/sqlite.js";
import { cast, dialect as postgresDialect_ } from "../kernel/dialect/postgres.js";
import { adminBindingsOf } from "./adminPaging.js";
import { adminIndexes } from "../domain/adminOrder.js";
import { publishingSql } from "../usecase/publishing.js";
import { erasureSql } from "../usecase/erasure.js";
import { searchDiagnostics } from "../usecase/search.js";
import { generate, PROCEDURE_UNLOWERED, VIEW_UNLOWERED } from "../usecase/generate.js";
import type { GenerateDiagnostic, GenerateResult, Target } from "../domain/generation.js";
import { generatedFiles } from "../domain/entry.js";

/** Each Schema's locks with `when` lowered and printed once (#1822): the Store's guarded writes carry the same condition Core's do. */
const coreLocks = (dialect: Pick<typeof d1Dialect, "print" | "lowering">, schemas: RuntimePlan["schemas"]) =>
  Object.fromEntries(
    Object.entries(schemas).flatMap(([name, s]) =>
      s.locks?.length
        ? [
            [
              name,
              s.locks.map(l => ({
                name: l.name,
                on: l.on,
                message: l.message,
                sql: printExpression(dialect, lockCondition(l.when, schemas, dialect.lowering), schemas),
              })),
            ],
          ]
        : [],
    ),
  );

/** Core's own new-entry-id lowering for a dialect, printed once as an SQL expression: the Store's inserts carry the same one its compiled INSERTs do. */
export const coreNewId = (
  dialect: Pick<typeof d1Dialect, "print" | "lowering">,
  schemas: Parameters<NonNullable<typeof d1Dialect.print>>[1],
): string => printExpression(dialect, dialect.lowering.newId(), schemas);

// JSON, date-time and date inputs are driver-ready text. Declaring their parameter as text makes every driver send it verbatim:
// Bun.SQL would JSON-encode a string bound to jsonb a second time, and postgres.js turns one bound to timestamptz or date into a
// JavaScript Date, which loses microseconds. Core prints `CAST($n AS <type>)`; the PostgreSQL dialect spells what replaces it (the
// same cast the Store writes with). Any other use of such a parameter is refused.
const CORE_CAST: Record<string, string> = { json: "jsonb", timestamptz: "timestamptz", date: "date" };
function castInputs(statement: LoweredStatement, path: string, refusals: GenerateDiagnostic[]): void {
  let sql = statement.sql;
  for (const [i, b] of statement.binds.entries()) {
    const type = b.k === "input" ? String(b.type) : "",
      target = CORE_CAST[type];
    if (!target) continue;
    const param = `$${i + 1}`,
      core = `CAST(${param} AS ${target})`;
    if (
      sql
        .split(core)
        .join("")
        .match(new RegExp(`\\$${i + 1}(?!\\d)`))
    )
      refusals.push({
        code: "GENERATE_UNSUPPORTED",
        path,
        message: `Input ${param} must appear only as ${core}. Wrap each occurrence in ${core}.`,
      });
    sql = sql.replaceAll(core, cast(param, type));
  }
  Object.assign(statement, { sql });
}

/** Operational records are added in Admin only through a Procedure placed with `uiSchema.collectionAction`; name the Schemas left without one. */
function adminCreateWarnings(plan: RuntimePlan): string[] {
  const placed = new Set<string>(),
    unbound: string[] = [];
  for (const [name, p] of Object.entries(plan.procedures)) {
    const collection = p.uiSchema?.["collectionAction"];
    if (typeof collection !== "string") continue;
    // A more specific warning replaces the generic missing-create advice for this collection.
    placed.add(collection.toLowerCase());
    if (!p.admin)
      unbound.push(
        `Procedure '${name}' places a collectionAction on '${collection}' without a native Admin operation. Set admin: true to show the action or remove the placement.`,
      );
  }
  return Object.values(plan.schemas)
    .filter(s => {
      const required = new Set(s.schema.required ?? []);
      // Folded children open from their parent; translations from their language tabs.
      const folded = Object.entries(s.schema.properties ?? {}).some(
        ([name, property]) =>
          required.has(name) && (property as { "x-mantle-ref"?: unknown })?.["x-mantle-ref"] != null,
      );
      // Field-scoped rows belong to their members, who create them.
      return (
        !s.singleton &&
        !s.publishing &&
        s.schema.readOnly !== true &&
        !s.scope &&
        !s.translates &&
        !folded &&
        !placed.has(s.name.toLowerCase())
      );
    })
    .map(
      s =>
        `Schema '${s.name}' is operational and writable, but no Procedure places a create action on it, so Admin cannot add its records. Add a Procedure with admin: true and uiSchema.collectionAction: ${s.name}, or mark the Schema readOnly.${s.userScopes?.length ? ` That Procedure takes ${s.userScopes.map(u => `'${u.column}'`).join(", ")} as an optional input for callers holding { all: true } (field scope in the Schema reference).` : ""}`,
    )
    .concat(
      unbound,
      Object.values(plan.schemas)
        // A create action's Procedure writes the field itself; only Admin's generic create needs the default.
        .filter(s => s.schema.readOnly !== true && !placed.has(s.name.toLowerCase()))
        .flatMap(s =>
          Object.entries(s.schema.properties ?? {})
            .filter(
              ([name, property]) =>
                (property as { readOnly?: unknown })?.readOnly === true &&
                (s.schema.required ?? []).includes(name) &&
                (property as { default?: unknown }).default === undefined,
            )
            .map(
              ([name]) =>
                `Schema '${s.name}' field '${name}' is required and readOnly without a default, so Admin's generic create cannot fill it. Give it a default (Admin stores it on create), or create the records through a Procedure with admin: true and uiSchema.collectionAction: ${s.name}.`,
            ),
        ),
    );
}

/** Admin's list search matches a Schema's `searchableFields` besides the entry id; name the field a Schema without any is listed by. */
function adminSearchWarnings(plan: RuntimePlan): string[] {
  return Object.values(plan.schemas)
    .filter(s => !s.singleton && !s.translates && !s.search?.length)
    .flatMap(s => {
      const properties = (s.schema.properties ?? {}) as Record<
        string,
        { type?: unknown; format?: unknown; "x-mantle-ref"?: unknown } | undefined
      >;
      const primary = (s.uiSchema?.["list"] as { primaryField?: unknown } | undefined)?.primaryField;
      // searchableFields takes string properties only, not a date or date-time (stored as a number); a reference lists its
      // target's title, not the stored id people would type
      const field = [primary, "title"].find(
        (f): f is string =>
          typeof f === "string" &&
          [properties[f]?.type].flat().includes("string") &&
          !["date", "date-time"].includes(String(properties[f]?.format)) &&
          properties[f]?.["x-mantle-ref"] == null,
      );
      return field
        ? [
            `Schema '${s.name}' declares no searchableFields, so Admin's list search matches the entry id only and a search for its '${field}' finds nothing. Add searchableFields: [${field}] to search it.`,
          ]
        : [];
    });
}

/** Warn about SQL's case folding without changing the authored output names. */
function outputNameWarnings(plan: RuntimePlan): string[] {
  const warnings: string[] = [];
  const inspect = (kind: string, name: string, stmts: readonly SqlNode[]) => {
    for (const stmt of stmts) {
      const select = stmt.SelectStmt,
        write = stmt.InsertStmt ?? stmt.UpdateStmt ?? stmt.DeleteStmt;
      const targets = kind === "View" ? select?.targetList : write?.returningClause?.exprs;
      const relations = new Map<string, string | undefined>();
      const from = (node: SqlNode): void => {
        if (node.JoinExpr) {
          from(node.JoinExpr.larg);
          from(node.JoinExpr.rarg);
          return;
        }
        const r = node.RangeVar ?? node;
        if (r.relname) relations.set(r.alias?.aliasname ?? r.relname, r.mantle === "table" ? r.relname : undefined);
      };
      if (write) from(write.relation);
      for (const node of select?.fromClause ?? write?.fromClause ?? write?.usingClause ?? []) from(node);
      for (const { ResTarget: target } of targets ?? []) {
        const refs = target.val?.ColumnRef?.fields;
        if (target.name || !refs?.every((ref: SqlNode) => ref.String) || refs.length > 2) continue;
        const column = refs.at(-1).String.sval;
        const candidates =
          refs.length === 2
            ? [relations.get(refs[0].String.sval)]
            : [...relations.values()].filter(schema => schema && plan.schemas[schema]?.fields[column]);
        if (candidates.length !== 1 || !candidates[0]) continue;
        const declared = plan.schemas[candidates[0]]?.names?.[column];
        if (declared && declared !== column) {
          const reference = refs.length === 2 ? `${refs[0].String.sval}.${declared}` : declared;
          warnings.push(
            `${kind} '${name}' field '${declared}' outputs storage name '${column}'; use ${reference} AS "${declared}" to preserve the declared name.`,
          );
        }
      }
    }
  };
  for (const [name, view] of Object.entries(plan.views)) inspect("View", name, view.stmts);
  for (const [name, procedure] of Object.entries(plan.procedures))
    if ("sql" in procedure.handler) inspect("Procedure", name, procedure.handler.sql.stmts);
  return [...new Set(warnings)];
}

/** A first write `INSERT … SELECT` that reads a declared table or View (in FROM, WHERE, WITH or a set-operation branch,
 *  subqueries included) writes nothing when the SELECT finds no row, and the call still succeeds (#2171). Writes after
 *  it may depend on it, so only the first is named. The target list is not read: a scalar subquery there yields a row.
 *  ponytail: an ungrouped aggregate (`SELECT count(*) FROM t`) always yields one row and still warns; the author writes
 *  the handler as steps. An exemption would hide real zero-row cases (`LIMIT 0`, SQLite's scalar `min(a, b)`). */
function emptyInsertSelectWarnings(plan: RuntimePlan): string[] {
  const tagged = (node: unknown): boolean =>
    !!node &&
    typeof node === "object" &&
    ((node as SqlNode).mantle === "table" || (node as SqlNode).mantle === "view" || Object.values(node).some(tagged));
  const readsRows = (node: SqlNode | undefined): boolean => {
    const select = node?.SelectStmt ?? node;
    return (
      !!select &&
      ([select.fromClause, select.whereClause, select.withClause].some(tagged) ||
        [select.larg, select.rarg].some(readsRows))
    );
  };
  return Object.entries(plan.procedures).flatMap(([name, procedure]) => {
    if (!("sql" in procedure.handler) || procedure.handler.steps) return [];
    const select = procedure.handler.sql.stmts[0]?.InsertStmt?.selectStmt?.SelectStmt;
    return select && !select.valuesLists && readsRows(select)
      ? [
          `Procedure '${name}' starts with INSERT … SELECT: when the SELECT finds no row it writes nothing and the call still succeeds. If writing nothing means the request failed, write the handler as steps and give that step onNoRows: conflict; a handler written as steps does not get this warning (mantle help sql-patterns, "Create only if the parent exists").`,
        ]
      : [];
  });
}

/** A SQL Procedure returns raw `{ results }`; an authored `output` that names other fields, or composes one
 *  (`$ref`, `oneOf`; generation already refuses `anyOf` and `allOf` in an output), is not applied (#2172). */
function sqlOutputWarnings(plan: RuntimePlan): string[] {
  return Object.entries(plan.procedures).flatMap(([name, { handler, output }]) =>
    "sql" in handler &&
    (["$ref", "oneOf"].some(key => Object.hasOwn(output, key)) ||
      [...Object.keys(output.properties ?? {}), ...(output.required ?? [])].some(field => field !== "results"))
      ? [
          `Procedure '${name}' has a sql or steps handler, so it returns { results } (one array of RETURNING rows per statement) and the fields its output schema names are not applied; declare output: { type: object }. For a named result, read the row back through a View or use a ref handler (mantle help procedure).`,
        ]
      : [],
  );
}

/** An admin MCP Trigger once registered the native operation too; name the Procedures that have not said whether they are one. */
function adminOptInWarnings(plan: RuntimePlan): string[] {
  const tools = new Set(
    Object.values(plan.triggers).flatMap(t =>
      "procedure" in t && t.source.kind === "mcp" && t.source.surface === "admin" ? [t.procedure] : [],
    ),
  );
  return Object.entries(plan.procedures)
    .filter(
      // A collection placement without the opt-in has its own warning.
      ([name, p]) => p.admin === undefined && tools.has(name) && typeof p.uiSchema?.["collectionAction"] !== "string",
    )
    .map(
      ([name]) =>
        `Procedure '${name}' is an admin MCP tool but not a native Admin operation, so Admin shows no button for it and POST /operations/${name} is not found. Set spec.admin: true to offer it in Admin too, or spec.admin: false to keep it a tool only.`,
    );
}

function missingMcpWarnings(plan: RuntimePlan, withAdmin: boolean): string[] {
  const mcp = new Set<string>(),
    adminMcp = new Set<string>(),
    http = new Set<string>();
  for (const t of Object.values(plan.triggers)) {
    if (!("procedure" in t)) continue;
    if (t.source.kind === "http") http.add(t.procedure);
    if (t.source.kind === "mcp") {
      mcp.add(t.procedure);
      if (t.source.surface === "admin") adminMcp.add(t.procedure);
    }
  }
  return Object.entries(plan.procedures).flatMap(([name, p]) => {
    const admin = withAdmin && p.admin && !adminMcp.has(name),
      unpaired = http.has(name) && !mcp.has(name);
    if (!admin && !unpaired) return [];
    const adminOnly = p.requires?.auth?.all.includes("ctx.admin");
    const surface = admin || adminOnly ? "admin" : "public";
    const gap = admin ? "is an Admin operation but has no admin mcp Trigger" : "has an http Trigger but no mcp Trigger";
    return [
      `Procedure '${name}' ${gap}, so the user's AI cannot reach this operation${admin ? " through admin MCP" : ""}. Add a Trigger with spec.source: { kind: mcp, surface: ${surface} } and spec.target: { procedure: ${name} }.${admin && unpaired && !adminOnly ? " Its http Trigger also serves callers who are not admins: add a second one with surface: public for their AI." : ""}`,
    ];
  });
}

export interface GenerateRequest {
  /** Module exporting erase, relative to the generated output directory. */
  readonly erasureModule?: string;
  readonly target: Target;
  readonly admin?: boolean;
  readonly sources: ManifestSourceSet /** Select the optional generated site/media capability and deployment tables. */;
  readonly site?: import("../build/compiler.js").SiteDefaults;
}

export async function generateFromSources(
  request: GenerateRequest,
  schema?: () => readonly string[],
): Promise<GenerateResult & Pick<AppDescription, "schedules">> {
  const postgres = request.target.endsWith("postgres");
  const dialect = postgres ? postgresDialect() : d1Dialect;
  const compiled = await compilePlan(request.sources, dialect, "operational", request.admin);
  if (!compiled.ok)
    return { ok: false, diagnostics: compiled.diagnostics.map(({ code, path, message }) => ({ code, path, message })) };
  const wire = postgres ? postgresDialect_ : sqliteDialect;
  const viewKeys = Object.fromEntries(
    Object.entries(compiled.plan.views).map(([name, view]) => {
      const output = viewOutputs(view, compiled.plan.schemas);
      return [name, output.positions?.length === output.keys?.length ? output.keys : undefined];
    }),
  );
  const refusals: GenerateDiagnostic[] = [],
    paging: Record<string, PagingProof | undefined> = {};
  const lower = (boundary: boolean) =>
    lowerPlan(compiled.plan, dialect, {
      pageQuery(ast, name) {
        // Core visits public/caller before trusted. Prove the real caller equality prefixes;
        // a trusted all-scope read does not acquire a fictional scope predicate.
        if (!Object.hasOwn(paging, name)) paging[name] = provePaging(compiled.plan, ast);
        return ast;
      },
      project(ast, kind, name, page) {
        if (kind === "procedure") return wireReturning(ast, compiled.plan.schemas, wire);
        if (page && !page.flat) ast = castCursor(ast, page.sources, paging[name]?.types ?? [], postgres);
        const keys =
          page && !page.flat
            ? [...page.names, ...Array.from({ length: page.nkeys }, (_, i) => `_k${i}`)]
            : viewKeys[name];
        if (!keys) return ast;
        const types =
          page && !page.flat
            ? [...page.names.map(key => boundaryType(compiled.plan, name, key)), ...(paging[name]?.types ?? [])]
            : keys.map(key => (page ? boundaryType(compiled.plan, name, key) : outputType(compiled.plan, name, key)));
        let projected = wireScalars(ast, keys, types, wire, boundary && !!page);
        if (typeof projected !== "string" && page && !page.flat && !boundary)
          projected = wireScalars(
            projected,
            keys,
            [
              ...page.names.map(() => undefined),
              ...(paging[name]?.types ?? []).map(type =>
                ["integer", "int8", "int4"].includes(type) ? type : undefined,
              ),
            ],
            wire,
            true,
          );
        if (typeof projected !== "string") return projected;
        refusals.push({ code: "GENERATE_UNSUPPORTED", path: `views/${name}`, message: projected });
        return ast;
      },
    });
  const { lowered, warnings } = lower(false);
  const wireLowered = lower(true).lowered;
  if (postgres) {
    const seen = new Set<LoweredStatement>();
    const plans = [lowered, wireLowered];
    for (const plan of plans)
      for (const [kind, all] of [
        ["views", plan.views],
        ["procedures", plan.procedures],
      ] as const)
        for (const [name, modes] of Object.entries(all)) {
          for (const statement of Object.values(modes).flat() as LoweredStatement[])
            if (!seen.has(statement)) {
              seen.add(statement);
              castInputs(statement, `${kind}/${name}`, refusals);
              if (statement.probe) castInputs(statement.probe as LoweredStatement, `${kind}/${name}`, refusals);
              if ("paged" in statement)
                for (const page of Object.values((statement as import("../build/compiler.js").LoweredView).paged)) {
                  const inputPage = { ...statement, sql: page.sql };
                  castInputs(inputPage, `${kind}/${name}`, refusals);
                  Object.assign(page, { sql: inputPage.sql });
                }
            }
        }
  }
  const searchProblems = searchDiagnostics(warnings);
  refusals.push(...searchProblems);
  const adminReads = request.admin ? await adminBindingsOf(compiled.plan, dialect, paging, wire, refusals) : undefined;
  const { adminPages, adminEntries } = adminReads ?? {};
  const report = await describeApp(compiled.plan);
  const result = generate({
    description: report,
    erasureModule: request.erasureModule,
    target: request.target,
    admin: request.admin,
    adminPages,
    adminEntries,
    site: request.site,
    plan: compiled.plan,
    lowered,
    wireLowered,
    viewKeys,
    newId: coreNewId(dialect, compiled.plan.schemas),
    locks: coreLocks(dialect, compiled.plan.schemas),
    paging,
  });
  const unlowered = [VIEW_UNLOWERED, PROCEDURE_UNLOWERED];
  // A View or Procedure the runtime cannot lower names only that; the lowering's own refusal says why.
  const explain = (d: GenerateDiagnostic): GenerateDiagnostic => {
    const at = `plan#/${d.path} (`;
    const why = unlowered.includes(d.message)
      ? warnings.find(w => w.startsWith(at) && /^\w+\): /.test(w.slice(at.length)))
      : undefined;
    if (!why) return d;
    const mode = why.slice(at.length, why.indexOf("): ")),
      reason = why.slice(why.indexOf("): ") + 3);
    return {
      ...d,
      message:
        d.message === VIEW_UNLOWERED
          ? `This View's ${mode} SQL could not be lowered: ${reason}`
          : `${d.message} ${reason}`,
    };
  };
  if (refusals.length) {
    const diagnostics = result.ok
      ? []
      : result.diagnostics.filter(d => !searchProblems.some(p => p.path === d.path) || !unlowered.includes(d.message));
    return { ok: false, diagnostics: [...refusals, ...diagnostics.map(explain)] };
  }
  if (!result.ok) return { ...result, diagnostics: result.diagnostics.map(explain) };
  const accessTargets = Object.fromEntries(report.targets.map(({ _meta: m }) => [m.id, { targetHash: m.targetHash }]));
  const gatewayFiles = generatedFiles({
    "access-targets.ts": `import type { AccessTarget, UserFields } from "@aotter/mantle/contracts";\nexport const targets: Readonly<Record<string, AccessTarget>> = ${JSON.stringify(accessTargets)};\nexport const userFields: UserFields = ${JSON.stringify(compiled.plan.access?.userFields ?? {})};\n`,
  });
  const ddl = [
    ...(postgres ? postgresSchema : sqliteSchema)(compiled.plan.schemas, compiled.plan.dbTriggers),
    ...publishingSql(compiled.plan.schemas, !postgres),
    ...(report.erasure ? [erasureSql(!postgres)] : []),
    ...(request.admin ? adminIndexes(compiled.plan.schemas, !postgres) : []),
    ...(schema?.() ?? []),
  ];
  const { "site-schema.sql": siteSql = "", ...files } = result.files;
  return {
    ...result,
    ...(report.schedules && { schedules: report.schedules }),
    warnings: [
      ...missingMcpWarnings(compiled.plan, !!request.admin),
      ...outputNameWarnings(compiled.plan),
      ...emptyInsertSelectWarnings(compiled.plan),
      ...sqlOutputWarnings(compiled.plan),
      ...(request.admin
        ? [
            ...adminCreateWarnings(compiled.plan),
            ...adminOptInWarnings(compiled.plan),
            ...adminSearchWarnings(compiled.plan),
          ]
        : []),
      ...(compiled.plan.access?.warnings ?? []),
    ],
    files: { ...files, ...gatewayFiles, ...generatedFiles({ "schema.sql": ddl.join(";\n\n") + ";\n" + siteSql }) },
  };
}
