/** Graph checks across Triggers, Procedures and Views: targets, sql handlers, and MCP tool names. */
import { validateDiagnostic, type Diagnostic } from "../../kernel/diagnostic.js";
import {
  isDbTriggerSpec,
  isScheduleTriggerSpec,
  resolveLocalizedText,
  type DbTriggerManifestSpec,
  type ProcedureManifest,
  type ScheduleTriggerManifestSpec,
  type SchemaManifest,
  type TriggerManifest,
  type ViewManifest,
  type JsonSchema,
} from "../model/ManifestGrammar.js";
import { parseRowTemplate } from "../model/UserFields.js";
import { storageColumns } from "../model/SqlIr.js";
import { fieldTypes } from "./SqlTypes.js";
import { RESERVED_DB_TRIGGER_TARGET_COLUMNS } from "./DbTriggerChecks.js";
import { escapeJsonPointerSegment } from "./ManifestFieldChecks.js";
import { bestMatch, manifestPath, type ManifestFilePaths } from "./ManifestPathDiagnoser.js";
import { mcpToolNameSegment } from "./McpToolNaming.js";
import { validateProcedureScheduleInput, validateSweepScheduleInput } from "./ScheduleInputCheck.js";

/** `Procedure.spec.target` names what the handler mutates and locks. */
export function checkProcedureTarget(
  procedure: ProcedureManifest,
  schemasByName: ReadonlyMap<string, SchemaManifest>,
  filePaths?: ManifestFilePaths,
): Diagnostic[] {
  const target = procedure.spec.target;
  if (!target) return [];
  const name = procedure.metadata.name;
  const fail = (pointer: string, value: unknown, expected: string, message: string, candidates?: readonly string[]) => [
    validateDiagnostic({
      code: "PROCEDURE_TARGET_INVALID",
      severity: "error",
      path: manifestPath("Procedure", name, `/spec/target${pointer}`, filePaths),
      value,
      expected,
      ...(candidates ? { candidates } : {}),
      message,
    }),
  ];
  if (!schemasByName.has(target.schema)) {
    return fail(
      "/schema",
      target.schema,
      "the metadata.name of an existing Schema",
      `Procedure '${name}' target references unknown Schema '${target.schema}'.`,
      [...schemasByName.keys()],
    );
  }
  const input = procedure.spec.input;
  const properties = input.properties ?? {};
  const required = new Set(input.required ?? []);
  if (!required.has(target.id) || !hasType(properties[target.id], ["string"])) {
    return fail(
      "/id",
      target.id,
      "a required string input property",
      `Procedure '${name}' target.id '${target.id}' must be a required string property of spec.input.`,
      Object.keys(properties),
    );
  }
  if (target.version !== undefined && !hasType(properties[target.version], ["number", "integer"])) {
    return fail(
      "/version",
      target.version,
      "a number input property",
      `Procedure '${name}' target.version '${target.version}' must be a number property of spec.input.`,
      Object.keys(properties),
    );
  }
  return [];
}

export function checkSqlHandler(p: ProcedureManifest, filePaths?: ManifestFilePaths): Diagnostic[] {
  // Declared annotations must not contradict what a `sql` handler proves (#972): it always writes,
  // and a DELETE destroys. A false hint would tell a client to skip the confirmation the MCP spec
  // defaults to. What the statements do is otherwise checked by compilePlan; a `DELETE FROM` inside
  // a string literal over-rejects, which is the safe direction.
  const h = p.spec.handler;
  if (!("sql" in h)) return [];
  const hint = (key: "readOnlyHint" | "destructiveHint", value: boolean, message: string) =>
    p.spec.mcp?.[key] === value
      ? [
          validateDiagnostic({
            code: "INVALID_MANIFEST_ENVELOPE",
            severity: "error",
            path: manifestPath("Procedure", p.metadata.name, `/spec/mcp/${key}`, filePaths),
            value,
            expected: `no ${key}, or ${key}: ${!value}, on this sql handler`,
            message: `Procedure '${p.metadata.name}' declares mcp.${key}: ${value} but its sql handler ${message}.`,
          }),
        ]
      : [];
  return [
    ...hint("readOnlyHint", true, "writes"),
    ...(/\bdelete\s+from\b/i.test(h.sql) ? hint("destructiveHint", false, "deletes") : []),
  ];
}

/** Scalar input types a GET path parameter may bind, `null` aside (ADR-0047 §2). */
const PATH_PARAM_TYPES = ["string", "integer", "number", "boolean"] as const;

export function checkTriggerRefs(
  triggers: ReadonlyArray<TriggerManifest>,
  proceduresByName: ReadonlyMap<string, ProcedureManifest>,
  viewsByName: ReadonlyMap<string, ViewManifest>,
  filePaths?: ManifestFilePaths,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const httpRoutes = new Map<string, string>();
  // One description warning per Procedure, not per surface it is exposed on.
  const undescribedMcpProcedures = new Set<string>();

  for (const t of triggers) {
    if (isDbTriggerSpec(t.spec) || isScheduleTriggerSpec(t.spec)) continue;
    if ("view" in t.spec.target) {
      const problem = checkViewTrigger(t, t.spec.target.view, viewsByName, httpRoutes, filePaths);
      if (problem) out.push(problem);
      continue;
    }
    const procName = t.spec.target.procedure;
    if (!proceduresByName.has(procName)) {
      out.push(
        validateDiagnostic({
          code: "TRIGGER_TARGET_PROCEDURE_UNKNOWN",
          severity: "error",
          path: manifestPath("Trigger", t.metadata.name, "/spec/target/procedure", filePaths),
          value: procName,
          expected: "name of a declared Procedure",
          candidates: [...proceduresByName.keys()],
          suggestion: bestMatch(procName, [...proceduresByName.keys()]),
          message: `Trigger '${t.metadata.name}' targets unknown Procedure '${procName}'.`,
        }),
      );
    }

    if (t.spec.source.kind === "http") {
      const httpPath = t.spec.source.path;
      const pathProblem = httpPathProblem(t, httpPath, filePaths);
      if (pathProblem) out.push(pathProblem);
      // Only track valid paths for collision detection — emitting both
      // TRIGGER_PATH_INVALID and TRIGGER_PATH_COLLISION for the same
      // bad path produces noisy diagnostics that misdescribe the root
      // cause (collision is secondary; the path is the real error).
      const collision = claimRoute(t, t.spec.source.method, httpPath, httpRoutes, filePaths);
      if (collision) out.push(collision);
      else if (!pathProblem) httpRoutes.set(routeKey(t.spec.source.method, httpPath), t.metadata.name);
    }

    if (t.spec.source.kind === "mcp") {
      // An MCP tool is described to a cold agent by `spec.description`.
      // The catalog falls back to "Invoke Procedure '<name>'." when it is
      // absent, which reads like a description and hides the gap; the
      // authoring gate is the one place that can still see it (#970).
      const target = proceduresByName.get(procName);
      if (
        target &&
        !undescribedMcpProcedures.has(procName) &&
        !resolveLocalizedText(target.spec.description, "en")?.trim()
      ) {
        undescribedMcpProcedures.add(procName);
        out.push(
          validateDiagnostic({
            code: "MCP_TOOL_DESCRIPTION_MISSING",
            severity: "warning",
            path: manifestPath("Procedure", procName, "/spec/description", filePaths),
            value: null,
            expected: "a description an agent can choose the tool by",
            message:
              `Procedure '${procName}' is exposed as an MCP tool on the ${t.spec.source.surface} ` +
              `surface by Trigger '${t.metadata.name}' but has no spec.description; ` +
              `tools/list will show a generated placeholder.`,
          }),
        );
      }
    }
  }
  return out;
}

/**
 * One root cause per GET View Trigger, in ADR-0047's order: target, path grammar (invalid, then reserved), parameters,
 * collision. A path that fails an earlier check is not claimed for collision detection.
 */
function checkViewTrigger(
  t: TriggerManifest,
  viewName: string,
  viewsByName: ReadonlyMap<string, ViewManifest>,
  httpRoutes: Map<string, string>,
  filePaths?: ManifestFilePaths,
): Diagnostic | undefined {
  const name = t.metadata.name;
  const at = (pointer: string) => manifestPath("Trigger", name, pointer, filePaths);
  const view = viewsByName.get(viewName);
  if (!view) {
    return validateDiagnostic({
      code: "TRIGGER_TARGET_VIEW_UNKNOWN",
      severity: "error",
      path: at("/spec/target/view"),
      value: viewName,
      expected: "name of a declared View",
      candidates: [...viewsByName.keys()],
      suggestion: bestMatch(viewName, [...viewsByName.keys()]),
      message: `Trigger '${name}' targets unknown View '${viewName}'.`,
    });
  }
  if (view.spec.surface !== "public") {
    return validateDiagnostic({
      code: "TRIGGER_TARGET_VIEW_SURFACE",
      severity: "error",
      path: at("/spec/target/view"),
      value: view.spec.surface,
      expected: "a View with surface 'public'",
      message: `Trigger '${name}' targets View '${viewName}' with surface '${view.spec.surface}'; a GET Trigger exposes a public View only.`,
    });
  }
  if (isDbTriggerSpec(t.spec) || t.spec.source.kind !== "http") return undefined; // Parse refuses this; narrowed for the type.
  const httpPath = t.spec.source.path;
  const pathProblem = httpPathProblem(t, httpPath, filePaths);
  if (pathProblem) return pathProblem;
  // split("/") of a path starting with "/api/" is ["", "api", ...segments].
  const segments = httpPath.split("/").slice(2);
  if (segments.some(segment => segment === "" || segment === "." || segment === ".." || segment.includes("%"))) {
    return validateDiagnostic({
      code: "TRIGGER_PATH_INVALID",
      severity: "error",
      path: at("/spec/source/path"),
      value: httpPath,
      expected: "non-empty segments that are not '.' or '..' and contain no '%', with no trailing '/'",
      message: `GET Trigger '${name}' path '${httpPath}' must not contain empty, '.', '..' or percent-encoded segments or end with '/'.`,
    });
  }
  const first = segments[0]!;
  if (first === "views" || first === "auth" || first.startsWith("{")) {
    const generated = viewsByName.get(segments[1] ?? "");
    const collides =
      first === "views" && segments.length === 2 && generated?.spec.surface === "public"
        ? `; it collides with GET /api/views/${segments[1]}`
        : "";
    return validateDiagnostic({
      code: "TRIGGER_PATH_RESERVED",
      severity: "error",
      path: at("/spec/source/path"),
      value: httpPath,
      expected: "a first segment after '/api/' that is a literal other than 'views' or 'auth'",
      message:
        `GET Trigger '${name}' path '${httpPath}' must start with a literal segment other than 'views' or 'auth' ` +
        `after '/api/'; Core reserves those for generated routes${collides}.`,
    });
  }
  const properties = view.spec.input?.properties ?? {};
  const seen = new Set<string>();
  for (const segment of segments) {
    if (!segment.startsWith("{")) continue;
    const param = segment.slice(1, -1);
    const reason = seen.has(param)
      ? "appears more than once"
      : !Object.hasOwn(properties, param)
        ? `is not a property of View '${viewName}' input`
        : !hasType(properties[param], PATH_PARAM_TYPES)
          ? `is not a ${PATH_PARAM_TYPES.join(", ")} input of View '${viewName}'`
          : undefined;
    seen.add(param);
    if (reason) {
      return validateDiagnostic({
        code: "TRIGGER_PATH_PARAM_INVALID",
        severity: "error",
        path: at("/spec/source/path"),
        value: param,
        expected: `a scalar top-level input property of View '${viewName}', used once`,
        candidates: Object.keys(properties),
        message: `GET Trigger '${name}' path parameter '{${param}}' ${reason}.`,
      });
    }
  }
  const collision = claimRoute(t, "GET", httpPath, httpRoutes, filePaths);
  if (!collision) httpRoutes.set(routeKey("GET", httpPath), name);
  return collision;
}

/** The http grammar every Trigger shares: the `/api/` prefix, and literal or whole-`{name}` segments. */
function httpPathProblem(t: TriggerManifest, httpPath: string, filePaths?: ManifestFilePaths): Diagnostic | undefined {
  // describe writes `{name}` as `:name`, so a literal `:name` segment or a brace outside a whole `{name}` segment
  // would read as another route; refused so describe templates name exactly one route.
  const ambiguous = httpPath
    .split("/")
    .find(segment => !/^\{[^{}/]+\}$/.test(segment) && (segment.startsWith(":") || /[{}]/.test(segment)));
  if (ambiguous !== undefined) {
    return validateDiagnostic({
      code: "TRIGGER_PATH_INVALID",
      severity: "error",
      path: manifestPath("Trigger", t.metadata.name, "/spec/source/path", filePaths),
      value: httpPath,
      expected: "literal segments not starting with ':', and parameters as whole '{name}' segments",
      message:
        `Trigger '${t.metadata.name}' has path segment '${ambiguous}' — describe writes a '{name}' parameter ` +
        `as ':name', so this segment would be read as another route. Use '{name}' for a parameter.`,
    });
  }
  if (!httpPath.startsWith("/api/")) {
    return validateDiagnostic({
      code: "TRIGGER_PATH_INVALID",
      severity: "error",
      path: manifestPath("Trigger", t.metadata.name, "/spec/source/path", filePaths),
      value: httpPath,
      expected: "path starting with '/api/'",
      message:
        `Trigger '${t.metadata.name}' has path '${httpPath}' — http Trigger ` +
        `paths MUST start with '/api/' so adapters can route public ` +
        `pages and Procedure endpoints without ambiguity.`,
    });
  }
  return undefined;
}

/** Parameter names do not change which requests match: `/api/{a}/x` and `/api/{b}/x` are one route, and the second is unreachable. */
function routeKey(method: string, httpPath: string): string {
  return `${method} ${httpPath.replace(/\{[^}]+\}/g, "{}")}`;
}

function claimRoute(
  t: TriggerManifest,
  method: string,
  httpPath: string,
  httpRoutes: ReadonlyMap<string, string>,
  filePaths?: ManifestFilePaths,
): Diagnostic | undefined {
  const prior = httpRoutes.get(routeKey(method, httpPath));
  if (!prior) return undefined;
  return validateDiagnostic({
    code: "TRIGGER_PATH_COLLISION",
    severity: "error",
    path: manifestPath("Trigger", t.metadata.name, "/spec/source", filePaths),
    value: `${method} ${httpPath}`,
    expected: `unique (method, path) across all http Triggers, parameter names aside (also declared by '${prior}')`,
    message: `Trigger '${t.metadata.name}' shares route ${method} ${httpPath} with Trigger '${prior}'; only one of them could ever match.`,
  });
}

/**
 * MCP tools come only from Views and Procedures (ADR-0032): a View's tool and a Procedure's tool share one namespace, named by the
 * manifest name with kebab folded to snake. Internal Views are never tools.
 */
export function checkMcpToolNameCollisions(
  views: readonly ViewManifest[],
  procedures: readonly ProcedureManifest[],
  triggers: readonly TriggerManifest[],
  filePaths?: ManifestFilePaths,
): Diagnostic[] {
  const seen = new Map<string, string>();
  const out: Diagnostic[] = [];
  const exposed = new Set(
    triggers.flatMap(t =>
      !isDbTriggerSpec(t.spec) && "procedure" in t.spec.target && t.spec.source.kind === "mcp"
        ? [t.spec.target.procedure]
        : [],
    ),
  );
  const claim = (kind: "View" | "Procedure", name: string) => {
    const segment = mcpToolNameSegment(name);
    if ((kind === "View" || exposed.has(name)) && (segment.length > 128 || !/^[A-Za-z0-9_.-]+$/.test(segment))) {
      out.push(
        validateDiagnostic({
          code: "MCP_TOOL_NAME_COLLISION",
          severity: "error",
          path: manifestPath(kind, name, "/metadata/name", filePaths),
          value: segment,
          expected: "an MCP tool name of at most 128 characters from [A-Za-z0-9_.-]",
          message: `${kind} '${name}' cannot be an MCP tool name: it must be at most 128 characters from [A-Za-z0-9_.-].`,
        }),
      );
      return;
    }
    const prior = seen.get(segment);
    if (prior && prior !== `${kind} ${name}`) {
      out.push(
        validateDiagnostic({
          code: "MCP_TOOL_NAME_COLLISION",
          severity: "error",
          path: manifestPath(kind, name, "/metadata/name", filePaths),
          value: segment,
          expected: `${kind} name unique after kebab→snake mangling (collides with ${prior})`,
          message: `${kind} '${name}' mangles to MCP tool name '${segment}', which already comes from ${prior}.`,
        }),
      );
    } else if (!prior) seen.set(segment, `${kind} ${name}`);
  };
  for (const view of views) if (view.spec.surface !== "internal") claim("View", view.metadata.name);
  for (const procedure of procedures) claim("Procedure", procedure.metadata.name);
  const mcpTriggers = new Map<string, string>();
  for (const trigger of triggers) {
    if (isDbTriggerSpec(trigger.spec)) continue;
    const source = trigger.spec.source;
    if (source.kind !== "mcp" || !("procedure" in trigger.spec.target)) continue;
    const tool = mcpToolNameSegment(trigger.spec.target.procedure);
    const key = `${source.surface}\0${tool}`;
    const prior = mcpTriggers.get(key);
    if (prior) {
      out.push(
        validateDiagnostic({
          code: "MCP_TOOL_NAME_COLLISION",
          severity: "error",
          path: manifestPath("Trigger", trigger.metadata.name, "/spec/source", filePaths),
          value: tool,
          expected: `one MCP Trigger per surface and tool name (already bound by '${prior}')`,
          message: `Trigger '${trigger.metadata.name}' and Trigger '${prior}' both bind '${tool}' on the ${source.surface} MCP surface; invocation would lose Trigger identity.`,
        }),
      );
    } else {
      mcpTriggers.set(key, trigger.metadata.name);
    }
  }
  return out;
}

function hasType(schema: JsonSchema | undefined, types: readonly string[]): boolean {
  const declared = schema?.type;
  const list = Array.isArray(declared) ? declared : declared === undefined ? [] : [declared];
  return (
    list.length > 0 &&
    list.every(type => types.includes(type) || type === "null") &&
    list.some(type => types.includes(type))
  );
}

/**
 * Graph validation for database-event Triggers (ADR-0048 §5), in deterministic root-cause order:
 * source -> target -> required/target columns -> scope compatibility -> single-hop.
 * SQL expression / AST projection / DDL collision checks run in `compilePlan`.
 */
export function checkDbTriggerRefs(
  triggers: ReadonlyArray<TriggerManifest>,
  schemasByName: ReadonlyMap<string, SchemaManifest>,
  filePaths?: ManifestFilePaths,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const dbTriggers = triggers.filter((t): t is TriggerManifest & { readonly spec: DbTriggerManifestSpec } =>
    isDbTriggerSpec(t.spec),
  );
  if (!dbTriggers.length) return out;

  // Map lower-case schema name -> SchemaManifest for lookup alongside exact authored names.
  const schemaNames = [...schemasByName.keys()];
  const dbSourceSchemas = new Set<string>();
  for (const t of dbTriggers) {
    if (schemasByName.has(t.spec.on.schema)) {
      dbSourceSchemas.add(t.spec.on.schema.toLowerCase());
    }
  }

  for (const t of dbTriggers) {
    const name = t.metadata.name;
    const spec = t.spec;
    const at = (pointer: string) => manifestPath("Trigger", name, pointer, filePaths);

    // 1. Source Schema & on.of columns
    const source = schemasByName.get(spec.on.schema);
    if (!source) {
      out.push(
        validateDiagnostic({
          code: "TRIGGER_DB_SOURCE_UNKNOWN",
          severity: "error",
          path: at("/spec/on/schema"),
          value: spec.on.schema,
          expected: "name of a declared Schema",
          candidates: schemaNames,
          suggestion: bestMatch(spec.on.schema, schemaNames),
          message: `Trigger '${name}' listens on unknown Schema '${spec.on.schema}'.`,
        }),
      );
      continue;
    }
    const sourceFields = fieldTypes(source.spec.schema);
    const parsedSourceScope = source.spec.scope ? parseRowTemplate(source.spec.scope) : undefined;
    const sourceScope = typeof parsedSourceScope === "string" ? undefined : parsedSourceScope;
    const sourceCols = storageColumns({
      fields: sourceFields,
      scope: sourceScope?.owner?.toLowerCase(),
      publishing: source.spec.lifecycle === "publishing",
    });
    if (spec.on.of) {
      let badCol: string | undefined;
      for (const col of spec.on.of) {
        const lower = col.toLowerCase();
        if (lower === "_rid" || (!sourceCols.has(lower) && sourceFields[lower] !== "geo")) {
          badCol = col;
          break;
        }
      }
      if (badCol) {
        out.push(
          validateDiagnostic({
            code: "TRIGGER_DB_SOURCE_UNKNOWN",
            severity: "error",
            path: at("/spec/on/of"),
            value: badCol,
            expected: `a column of Schema '${source.metadata.name}'`,
            candidates: Object.keys(source.spec.schema.properties ?? {}),
            message: `Trigger '${name}' on.of names '${badCol}', which is not a column of Schema '${source.metadata.name}'.`,
          }),
        );
        continue;
      }
    }

    // 2. Target Schema existence, non-self, operational lifecycle
    const target = schemasByName.get(spec.insert.schema);
    if (!target) {
      out.push(
        validateDiagnostic({
          code: "TRIGGER_DB_TARGET_INVALID",
          severity: "error",
          path: at("/spec/insert/schema"),
          value: spec.insert.schema,
          expected: "name of a declared operational Schema",
          candidates: schemaNames,
          suggestion: bestMatch(spec.insert.schema, schemaNames),
          message: `Trigger '${name}' inserts into unknown Schema '${spec.insert.schema}'.`,
        }),
      );
      continue;
    }
    if (target.metadata.name.toLowerCase() === source.metadata.name.toLowerCase()) {
      out.push(
        validateDiagnostic({
          code: "TRIGGER_DB_TARGET_INVALID",
          severity: "error",
          path: at("/spec/insert/schema"),
          value: spec.insert.schema,
          expected: `an operational Schema distinct from '${source.metadata.name}'`,
          message: `Trigger '${name}' cannot insert into its own source Schema '${source.metadata.name}'.`,
        }),
      );
      continue;
    }
    if (target.spec.lifecycle === "publishing") {
      out.push(
        validateDiagnostic({
          code: "TRIGGER_DB_TARGET_INVALID",
          severity: "error",
          path: at("/spec/insert/schema"),
          value: spec.insert.schema,
          expected: "a Schema with lifecycle: operational",
          message: `Trigger '${name}' cannot insert into publishing Schema '${target.metadata.name}'; database-event Triggers target operational Schemas only.`,
        }),
      );
      continue;
    }

    // 3. Target value keys & required properties
    const targetFields = fieldTypes(target.spec.schema);
    const targetProps = target.spec.schema.properties ?? {};
    const suppliedLower = new Map<string, string>();
    let valueKeyError = false;
    for (const rawKey of Object.keys(spec.insert.values)) {
      const lower = rawKey.toLowerCase();
      if (RESERVED_DB_TRIGGER_TARGET_COLUMNS.has(lower) || !Object.hasOwn(targetFields, lower)) {
        out.push(
          validateDiagnostic({
            code: "TRIGGER_DB_VALUE_INVALID",
            severity: "error",
            path: at(`/spec/insert/values/${escapeJsonPointerSegment(rawKey)}`),
            value: rawKey,
            expected: `a declared scalar property of Schema '${target.metadata.name}'`,
            candidates: Object.keys(targetProps),
            message: `Trigger '${name}' insert.values names '${rawKey}', which is not a writable scalar property of Schema '${target.metadata.name}'.`,
          }),
        );
        valueKeyError = true;
        break;
      }
      if (targetFields[lower] === "geo") {
        out.push(
          validateDiagnostic({
            code: "TRIGGER_DB_VALUE_INVALID",
            severity: "error",
            path: at(`/spec/insert/values/${escapeJsonPointerSegment(rawKey)}`),
            value: rawKey,
            expected: "a scalar property (geo properties are not supported in insert.values)",
            message: `Trigger '${name}' insert.values cannot assign geo property '${rawKey}' directly.`,
          }),
        );
        valueKeyError = true;
        break;
      }
      suppliedLower.set(lower, rawKey);
    }
    if (valueKeyError) continue;

    const missingRequired = (target.spec.schema.required ?? []).find(req => !suppliedLower.has(req.toLowerCase()));
    if (missingRequired) {
      out.push(
        validateDiagnostic({
          code: "TRIGGER_DB_TARGET_INVALID",
          severity: "error",
          path: at("/spec/insert/values"),
          value: missingRequired,
          expected: `every required property of Schema '${target.metadata.name}'`,
          message: `Trigger '${name}' insert.values omits required property '${missingRequired}' of target Schema '${target.metadata.name}'.`,
        }),
      );
      continue;
    }

    // 4. Schema-level scope compatibility (exact AST projection checked in compilePlan)
    const parsedTargetScope = target.spec.scope ? parseRowTemplate(target.spec.scope) : undefined;
    const targetScope = typeof parsedTargetScope === "string" ? undefined : parsedTargetScope;
    if (targetScope) {
      const targetOwner = targetScope.owner?.toLowerCase();
      const targetFieldsSet = new Set(targetScope.terms.map(term => term.field));
      const sourceOwner = sourceScope?.owner?.toLowerCase();
      const sourceFieldsSet = new Set((sourceScope?.terms ?? []).map(term => term.field));

      const sameOwner = Boolean(targetOwner) === Boolean(sourceOwner);
      const sameUserFields =
        targetFieldsSet.size === sourceFieldsSet.size && [...targetFieldsSet].every(f => sourceFieldsSet.has(f));

      if (!sourceScope || !sameOwner || !sameUserFields) {
        out.push(
          validateDiagnostic({
            code: "TRIGGER_DB_SCOPE_MISMATCH",
            severity: "error",
            path: at("/spec/insert/schema"),
            value: target.metadata.name,
            expected: `an unscoped target Schema or a target Schema with the same scope as '${source.metadata.name}'`,
            message: `Trigger '${name}' writes into scoped Schema '${target.metadata.name}', whose scope does not match source Schema '${source.metadata.name}'.`,
          }),
        );
        continue;
      }
      if (
        spec.on.events.includes("delete") &&
        (spec.on.events.includes("insert") || spec.on.events.includes("update"))
      ) {
        out.push(
          validateDiagnostic({
            code: "TRIGGER_DB_SCOPE_MISMATCH",
            severity: "error",
            path: at("/spec/on/events"),
            value: spec.on.events,
            expected: "either [delete] alone or insert/update without delete when targeting a scoped Schema",
            message: `Trigger '${name}' writes into scoped Schema '${target.metadata.name}' and cannot mix 'delete' with 'insert' or 'update' (split into separate Triggers so the scope column projects directly from OLD or NEW).`,
          }),
        );
        continue;
      }
      const requiredScopeCols = [
        ...(targetOwner ? [targetOwner] : []),
        ...targetScope.terms.map(term => term.column.toLowerCase()),
      ];
      const missingScope = requiredScopeCols.find(col => !suppliedLower.has(col));
      if (missingScope) {
        out.push(
          validateDiagnostic({
            code: "TRIGGER_DB_SCOPE_MISMATCH",
            severity: "error",
            path: at("/spec/insert/values"),
            value: missingScope,
            expected: `direct projection of source scope column into '${missingScope}'`,
            message: `Trigger '${name}' writes into scoped Schema '${target.metadata.name}' but omits scope column '${missingScope}' from insert.values.`,
          }),
        );
        continue;
      }
    }

    // 5. Single-hop rule (depth 1): target cannot itself be the source of another DB Trigger
    if (dbSourceSchemas.has(target.metadata.name.toLowerCase())) {
      out.push(
        validateDiagnostic({
          code: "TRIGGER_DB_MULTI_HOP",
          severity: "error",
          path: at("/spec/insert/schema"),
          value: target.metadata.name,
          expected: "an operational Schema that is not on.schema of another database-event Trigger",
          message: `Trigger '${name}' inserts into Schema '${target.metadata.name}', which is itself the source of another database-event Trigger; multi-hop DB trigger chains are refused in v1.`,
        }),
      );
      continue;
    }
  }
  return out;
}

const TTL_SWEEP_SUFFIX = ".sweepExpired";

/** Resolve `<schema>.sweepExpired` to its Schema when that Schema declares `spec.ttl`. */
export function resolveTtlSweepSchema(
  procName: string,
  schemasByName: ReadonlyMap<string, SchemaManifest>,
): SchemaManifest | undefined {
  if (!procName.endsWith(TTL_SWEEP_SUFFIX)) return undefined;
  const schemaName = procName.slice(0, -TTL_SWEEP_SUFFIX.length);
  const schema = schemasByName.get(schemaName);
  return schema?.spec.ttl !== undefined ? schema : undefined;
}

/**
 * Graph validation for scheduled Triggers (ADR-0049):
 * target Procedure (or TTL `<schema>.sweepExpired`) existence, empty `requires.auth.all`, and static `target.input`.
 */
export function checkScheduleTriggerRefs(
  triggers: ReadonlyArray<TriggerManifest>,
  proceduresByName: ReadonlyMap<string, ProcedureManifest>,
  schemasByName: ReadonlyMap<string, SchemaManifest>,
  filePaths?: ManifestFilePaths,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const schedules = triggers.filter((t): t is TriggerManifest & { readonly spec: ScheduleTriggerManifestSpec } =>
    isScheduleTriggerSpec(t.spec),
  );
  if (!schedules.length) return out;

  const ttlSweepNames = [...schemasByName.values()]
    .filter(s => s.spec.ttl !== undefined)
    .map(s => `${s.metadata.name}${TTL_SWEEP_SUFFIX}`);
  const allCandidates = [...proceduresByName.keys(), ...ttlSweepNames];

  for (const t of schedules) {
    const name = t.metadata.name;
    const spec = t.spec;
    const procName = spec.target.procedure;
    const at = (pointer: string) => manifestPath("Trigger", name, pointer, filePaths);
    const ttlSchema = resolveTtlSweepSchema(procName, schemasByName);
    if (ttlSchema) {
      if (proceduresByName.has(procName)) {
        out.push(
          validateDiagnostic({
            code: "INVALID_MANIFEST_ENVELOPE",
            severity: "error",
            path: at("/spec/target/procedure"),
            value: procName,
            expected: "either a generated TTL sweep or a non-colliding Procedure name",
            message:
              `Schedule Trigger '${name}' targets '${procName}', which collides between generated TTL maintenance ` +
              `for Schema '${ttlSchema.metadata.name}' and declared Procedure '${procName}'. Rename the declared Procedure.`,
          }),
        );
        continue;
      }
      const err = validateSweepScheduleInput(spec.target.input ?? {});
      if (err) {
        out.push(
          validateDiagnostic({
            code: "TRIGGER_SCHEDULE_INPUT_INVALID",
            severity: "error",
            path: at(spec.target.input === undefined ? "/spec/target" : err.pointer),
            value: spec.target.input ?? {},
            expected: "optional { limit?: integer 1..500 }",
            message: `Schedule Trigger '${name}' targeting '${procName}': ${err.message}`,
          }),
        );
      }
      continue;
    }

    const procedure = proceduresByName.get(procName);
    if (!procedure) {
      const maybeSchemaName = procName.endsWith(TTL_SWEEP_SUFFIX)
        ? procName.slice(0, -TTL_SWEEP_SUFFIX.length)
        : undefined;
      const schemaWithoutTtl = maybeSchemaName ? schemasByName.get(maybeSchemaName) : undefined;
      out.push(
        validateDiagnostic({
          code: "TRIGGER_TARGET_PROCEDURE_UNKNOWN",
          severity: "error",
          path: at("/spec/target/procedure"),
          value: procName,
          expected: "name of a declared Procedure or '<schema>.sweepExpired' for a Schema with spec.ttl",
          candidates: allCandidates,
          suggestion: bestMatch(procName, allCandidates),
          message: schemaWithoutTtl
            ? `Schedule Trigger '${name}' targets '${procName}', but Schema '${schemaWithoutTtl.metadata.name}' does not declare spec.ttl.`
            : `Schedule Trigger '${name}' targets unknown Procedure '${procName}'.`,
        }),
      );
      continue;
    }

    const authAll = procedure.spec.requires?.auth?.all ?? [];
    if (authAll.length > 0) {
      const predicates = authAll.map(p => (typeof p === "string" ? p : JSON.stringify(p))).join(", ");
      out.push(
        validateDiagnostic({
          code: "TRIGGER_SCHEDULE_REQUIRES_AUTH",
          severity: "error",
          path: at("/spec/target/procedure"),
          value: authAll,
          expected: "a Procedure whose requires.auth.all is empty (compatible with a system caller)",
          message:
            `Schedule Trigger '${name}' targets Procedure '${procName}', which declares requires.auth.all [${predicates}]; ` +
            "a scheduled Trigger runs as a system caller and cannot satisfy user, admin, or bearer auth predicates.",
        }),
      );
      continue;
    }

    const err = validateProcedureScheduleInput(procedure.spec.input, spec.target.input ?? {});
    if (err) {
      out.push(
        validateDiagnostic({
          code: "TRIGGER_SCHEDULE_INPUT_INVALID",
          severity: "error",
          path: at(spec.target.input === undefined ? "/spec/target" : err.pointer),
          value: spec.target.input ?? {},
          expected: `static JSON input satisfying Procedure '${procName}' spec.input`,
          message: `Schedule Trigger '${name}' targeting Procedure '${procName}': ${err.message}`,
        }),
      );
    }
  }
  return out;
}
