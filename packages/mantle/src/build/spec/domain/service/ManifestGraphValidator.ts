import { validateDiagnostic, type Diagnostic } from "../../kernel/diagnostic.js";
import {
  MANTLE_REF_KEYWORD,
  RESERVED_PROCEDURE_INPUT_NAMES,
  resolveMantleRef,
  type JsonSchema,
  type Manifest,
  type ProcedureManifest,
  type SchemaManifest,
  type TriggerManifest,
  type UserFieldManifest,
  type ViewManifest,
} from "../model/ManifestGrammar.js";
import { checkTranslatesReferences } from "./CrossSchemaChecker.js";
import { readerNameProblems } from "./ReaderNames.js";
import { partitionManifests } from "./ManifestPartition.js";
import { bestMatch, manifestPath, type ManifestFilePaths } from "./ManifestPathDiagnoser.js";
import { checkSchemaNavTargets } from "./SchemaAdminUiChecker.js";
import { checkSchemaIndexes } from "./SchemaIndexChecker.js";
import { fieldTypes } from "./SqlTypes.js";
import { parseRowTemplate } from "../model/UserFields.js";
import {
  checkDbTriggerRefs,
  checkMcpToolNameCollisions,
  checkProcedureTarget,
  checkScheduleTriggerRefs,
  checkSqlHandler,
  checkTriggerRefs,
} from "./TriggerGraphChecks.js";

/**
 * Package-private implementation of the pure graph rules. The public sealed
 * entry is `linkManifestSet`; the compatibility validator delegates there.
 */
export function validateManifestGraph(
  manifests: readonly Manifest[],
  filePaths?: ManifestFilePaths,
): {
  readonly diagnostics: readonly Diagnostic[];
  readonly schemas: readonly SchemaManifest[];
  readonly views: readonly ViewManifest[];
  readonly procedures: readonly ProcedureManifest[];
  readonly triggers: readonly TriggerManifest[];
  readonly userFields: readonly UserFieldManifest[];
} {
  const diags: Diagnostic[] = [];
  const partitioned = partitionManifests(manifests);
  const schemasByName = byName(partitioned.schemas);
  const proceduresByName = byName(partitioned.procedures);

  diags.push(...checkDuplicates("Schema", partitioned.schemas, filePaths));
  diags.push(...checkDuplicates("View", partitioned.views, filePaths));
  diags.push(...checkDuplicates("Procedure", partitioned.procedures, filePaths));
  diags.push(...checkDuplicates("Trigger", partitioned.triggers, filePaths));
  diags.push(...checkDuplicates("UserField", partitioned.userFields, filePaths));
  diags.push(...checkSchemaReservedWireNames(partitioned.schemas, filePaths));
  diags.push(...checkCaseCollisions(partitioned.schemas, [...partitioned.views, ...partitioned.procedures], filePaths));
  diags.push(...checkReaderNames(partitioned.schemas, filePaths));

  diags.push(...checkTranslatesReferences(partitioned.schemas, filePaths));
  diags.push(...checkSchemaNavTargetsGraph(partitioned.schemas, schemasByName, filePaths));

  for (const s of partitioned.schemas) {
    diags.push(...checkMantleRefs("Schema", s.metadata.name, "/spec/schema", s.spec.schema, schemasByName, filePaths));
  }
  diags.push(...checkErasureReferences(partitioned.schemas, filePaths));
  for (const p of partitioned.procedures) {
    diags.push(...checkSqlHandler(p, filePaths));
    diags.push(...checkCollectionActionRef(p, schemasByName, filePaths));
    diags.push(...checkMantleRefs("Procedure", p.metadata.name, "/spec/input", p.spec.input, schemasByName, filePaths));
    diags.push(...checkProcedureTarget(p, schemasByName, filePaths));
  }

  diags.push(...checkTriggerRefs(partitioned.triggers, proceduresByName, byName(partitioned.views), filePaths));
  diags.push(...checkDbTriggerRefs(partitioned.triggers, schemasByName, filePaths));
  diags.push(...checkScheduleTriggerRefs(partitioned.triggers, proceduresByName, schemasByName, filePaths));
  diags.push(...checkMcpToolNameCollisions(partitioned.views, partitioned.procedures, partitioned.triggers, filePaths));

  return { diagnostics: diags, ...partitioned };
}

function checkSchemaNavTargetsGraph(
  schemas: readonly SchemaManifest[],
  schemasByName: ReadonlyMap<string, SchemaManifest>,
  filePaths?: ManifestFilePaths,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const schema of schemas) {
    const problem = checkSchemaNavTargets(schema, schemasByName);
    if (!problem) continue;
    out.push(
      validateDiagnostic({
        code: "SCHEMA_UI_INVALID",
        severity: "error",
        path: manifestPath("Schema", schema.metadata.name, problem.pointer, filePaths),
        value: problem.value,
        expected: problem.expected,
        message: problem.message,
      }),
    );
  }
  return out;
}

function checkCollectionActionRef(
  procedure: ProcedureManifest,
  schemasByName: ReadonlyMap<string, SchemaManifest>,
  filePaths?: ManifestFilePaths,
): Diagnostic[] {
  const target = procedure.spec.uiSchema?.["collectionAction"];
  if (typeof target !== "string" || schemasByName.has(target)) return [];
  return [
    validateDiagnostic({
      code: "SCHEMA_UI_INVALID",
      severity: "error",
      path: manifestPath("Procedure", procedure.metadata.name, "/spec/uiSchema/collectionAction", filePaths),
      value: target,
      expected: "the metadata.name of an existing Schema",
      message: `Procedure '${procedure.metadata.name}' collection action references unknown Schema '${target}'.`,
    }),
  ];
}

/**
 * `x-mantle-ref` on top-level properties. The string form is unchanged; the
 * object form must name an existing Schema and a field that identifies one
 * entry: `id` or a single-field unique index (ADR-0029).
 */
function checkMantleRefs(
  kind: "Schema" | "Procedure",
  name: string,
  pointer: string,
  schema: JsonSchema,
  schemasByName: ReadonlyMap<string, SchemaManifest>,
  filePaths?: ManifestFilePaths,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const [field, property] of Object.entries(schema.properties ?? {})) {
    const raw = property?.[MANTLE_REF_KEYWORD];
    if (raw === undefined || typeof raw === "string") continue;
    const path = manifestPath(
      kind,
      name,
      `${pointer}/properties/${pointerSegment(field)}/${MANTLE_REF_KEYWORD}`,
      filePaths,
    );
    const ref = resolveMantleRef(property);
    const keys = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? Object.keys(raw) : [];
    if (!ref || keys.some(key => key !== "schema" && key !== "field")) {
      out.push(
        validateDiagnostic({
          code: "MANTLE_REF_INVALID",
          severity: "error",
          path,
          value: raw,
          expected: "a Schema name, or { schema: <Schema name>, field: <id or single-field unique index> }",
          message: `${kind} '${name}' field '${field}' has a malformed x-mantle-ref.`,
        }),
      );
      continue;
    }
    const target = schemasByName.get(ref.schema);
    if (!target) {
      out.push(
        validateDiagnostic({
          code: "MANTLE_REF_INVALID",
          severity: "error",
          path: `${path}/schema`,
          value: ref.schema,
          expected: "the metadata.name of an existing Schema",
          candidates: [...schemasByName.keys()],
          suggestion: bestMatch(ref.schema, [...schemasByName.keys()]),
          message: `${kind} '${name}' field '${field}' references unknown Schema '${ref.schema}'.`,
        }),
      );
      continue;
    }
    const keyFields = entryKeyFields(target);
    if (!keyFields.includes(ref.field)) {
      out.push(
        validateDiagnostic({
          code: "MANTLE_REF_INVALID",
          severity: "error",
          path: `${path}/field`,
          value: ref.field,
          expected: `one of ${keyFields.join(", ")}`,
          candidates: keyFields,
          message: `${kind} '${name}' field '${field}' references '${ref.schema}.${ref.field}', which does not identify one entry; use id or a single-field unique index.`,
        }),
      );
    }
  }
  return out;
}

/**
 * `erasure.follow` and `erasure.ignore` (ADR-0051): each field joins safely to a Schema whose erasure is `delete`: the
 * field it names identifies one entry as stored, and the reference and every partition pair store the same type.
 * Followed references form no cycle.
 */
function checkErasureReferences(schemas: readonly SchemaManifest[], filePaths?: ManifestFilePaths): Diagnostic[] {
  const out: Diagnostic[] = [];
  const fail = (schema: string, pointer: string, message: string) =>
    out.push(
      validateDiagnostic({
        code: "SCHEMA_ERASURE_INVALID",
        severity: "error",
        path: manifestPath("Schema", schema, pointer, filePaths),
        message: `Schema '${schema}' erasure: ${message} (ADR-0051).`,
      }),
    );
  // Tables fold case, so a reference finds its Schema as storage does.
  const byTable = new Map(schemas.map(s => [s.metadata.name.toLowerCase(), s]));
  const template = (s: SchemaManifest) => {
    const parsed = s.spec.scope === undefined ? undefined : parseRowTemplate(s.spec.scope);
    return parsed && typeof parsed === "object" ? parsed : { owner: undefined, terms: [] };
  };
  const followed = new Map<string, [field: string, target: string][]>();
  for (const s of schemas) {
    const { follow = [], ignore = {} } = s.spec.erasure ?? {},
      name = s.metadata.name,
      types = fieldTypes(s.spec.schema),
      scope = template(s);
    const fields = [
      ...follow.map((field, i) => [field, `/spec/erasure/follow/${i}`] as const),
      ...Object.keys(ignore).map(field => [field, `/spec/erasure/ignore/${pointerSegment(field)}`] as const),
    ];
    for (const [field, pointer] of fields) {
      const ref = resolveMantleRef(s.spec.schema.properties?.[field])!,
        target = byTable.get(ref.schema.toLowerCase());
      if (!target) {
        // checkMantleRefs reports the object form; it leaves the string form to this check
        if (typeof s.spec.schema.properties?.[field]?.[MANTLE_REF_KEYWORD] === "string")
          fail(name, pointer, `'${field}' references unknown Schema '${ref.schema}'`);
        continue;
      }
      const parent = template(target),
        // storage keeps an owner column as text whatever its declared format
        stored = (owner: string | undefined, of: Record<string, string>) => (column: string) =>
          owner?.toLowerCase() === column.toLowerCase() ? "text" : (of[column.toLowerCase()] ?? "text"),
        ownType = stored(scope.owner, types),
        targetType = stored(parent.owner, fieldTypes(target.spec.schema)),
        own = ownType(field),
        type = ref.field === "id" ? "text" : targetType(ref.field);
      // Storage prefixes a scoped Schema's unique indexes with its scope columns it does not already hold: such a key is
      // unique per owner or partition, unless the referencing Schema pairs each partition column.
      const key = ref.field.toLowerCase(),
        perOwner = ref.field !== "id" && parent.owner && parent.owner.toLowerCase() !== key,
        unpaired =
          ref.field === "id"
            ? undefined
            : parent.terms.find(u => u.column.toLowerCase() !== key && !scope.terms.some(v => v.field === u.field));
      const pairs = parent.terms.flatMap(u =>
        scope.terms.filter(v => v.field === u.field).map(v => [u.column, v.column] as const),
      );
      const mismatch = pairs.find(([p, c]) => targetType(p) !== ownType(c) || ownType(c) === "geo");
      // checkMantleRefs reports a field that is no entry key at all
      if (ref.field !== "id" && !entryKeyFields(target).includes(ref.field)) continue;
      if (perOwner)
        fail(
          name,
          pointer,
          `'${field}' references '${ref.schema}.${ref.field}', which is unique per owner only; reference id`,
        );
      else if (unpaired)
        fail(
          name,
          pointer,
          `'${field}' references '${ref.schema}.${ref.field}', which is unique per auth.user('${unpaired.field}') only; scope '${name}' by that field or reference id`,
        );
      else if (own === "geo" || type === "geo")
        fail(name, pointer, `'${field}' is a geo field, which has no single column to join on`);
      else if (own !== type)
        fail(name, pointer, `'${field}' stores ${own}, but '${ref.schema}.${ref.field}' is ${type}`);
      else if (mismatch)
        fail(
          name,
          pointer,
          `partition column '${mismatch[1]}' does not store the same type as '${ref.schema}.${mismatch[0]}'`,
        );
      else if (target.spec.erasure?.action !== "delete")
        fail(name, pointer, `'${field}' references '${ref.schema}', whose erasure is not delete`);
      else if (follow.includes(field))
        followed.set(name, [...(followed.get(name) ?? []), [field, target.metadata.name]]);
    }
  }
  // Only followed references count: a cycle would delete rows by following itself.
  const done = new Set<string>();
  const visit = (name: string, stack: string[], steps: string[]): void => {
    if (done.has(name)) return;
    const at = stack.indexOf(name);
    if (at >= 0) {
      fail(name, "/spec/erasure/follow", `follow forms a cycle: ${[...steps.slice(at), name].join(" -> ")}`);
      return;
    }
    for (const [field, target] of followed.get(name) ?? [])
      visit(target, [...stack, name], [...steps, `${name}.${field}`]);
    done.add(name);
  };
  for (const name of followed.keys()) visit(name, [], []);
  return out;
}

/** Fields whose value identifies exactly one entry of a Schema. */
function entryKeyFields(schema: SchemaManifest): string[] {
  const unique = checkSchemaIndexes(schema)
    .declarations.filter(declaration => declaration.unique && declaration.fields.length === 1)
    .map(declaration => declaration.fields[0]!.name);
  return ["id", ...new Set(unique)];
}

function pointerSegment(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function byName<M extends { metadata: { name: string } }>(arr: ReadonlyArray<M>): Map<string, M> {
  const m = new Map<string, M>();
  for (const x of arr) m.set(x.metadata.name, x);
  return m;
}

function checkSchemaReservedWireNames(schemas: readonly SchemaManifest[], filePaths?: ManifestFilePaths): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const schema of schemas) {
    const properties = schema.spec.schema.properties ?? {};
    for (const reserved of RESERVED_PROCEDURE_INPUT_NAMES) {
      if (!(reserved in properties) || properties[reserved] === undefined) continue;
      out.push(
        validateDiagnostic({
          code: "INVALID_MANIFEST_ENVELOPE",
          severity: "error",
          path: manifestPath("Schema", schema.metadata.name, `/spec/schema/properties/${reserved}`, filePaths),
          value: reserved,
          expected: `Schema data properties that do not collide with reserved Procedure input names (${RESERVED_PROCEDURE_INPUT_NAMES.join(", ")}). New reserved names need an ADR.`,
          message: `Schema '${schema.metadata.name}' must not declare reserved Procedure input name '${reserved}' as a data property (ADR-0022). New reserved names need an ADR.`,
        }),
      );
    }
  }
  return out;
}

/**
 * SQL resolves identifiers case-insensitively (ADR-0034 decision 2) and the plan keys Schemas, fields and inputs by their lower-case
 * name, so two names that differ only by case would silently become one table, one column or one input.
 */
function checkCaseCollisions(
  schemas: readonly SchemaManifest[],
  programs: readonly (ViewManifest | ProcedureManifest)[],
  filePaths?: ManifestFilePaths,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const collide = (names: readonly string[], report: (name: string, other: string) => void) => {
    const first = new Map<string, string>();
    for (const n of names) {
      const seen = first.get(n.toLowerCase());
      if (seen === undefined) first.set(n.toLowerCase(), n);
      else if (seen !== n) report(n, seen); // an exact repeat is DUPLICATE_NAME
    }
  };
  collide(
    schemas.map(s => s.metadata.name),
    (name, other) =>
      out.push(
        validateDiagnostic({
          code: "SCHEMA_NAME_CASE_COLLISION",
          severity: "error",
          path: manifestPath("Schema", name, "/metadata/name", filePaths),
          value: name,
          message: `Schema '${name}' and Schema '${other}' differ only by case; SQL names them the same table. Rename one.`,
        }),
      ),
  );
  for (const s of schemas)
    collide(Object.keys(s.spec.schema.properties ?? {}), (name, other) =>
      out.push(
        validateDiagnostic({
          code: "FIELD_NAME_CASE_COLLISION",
          severity: "error",
          path: manifestPath("Schema", s.metadata.name, `/spec/schema/properties/${pointerSegment(name)}`, filePaths),
          value: name,
          message: `Schema '${s.metadata.name}' declares '${name}' and '${other}', which differ only by case; SQL names them the same column. Rename one.`,
        }),
      ),
    );
  // `input.itemId` and `input.ItemId` are one name in SQL, so a statement could not tell the two inputs apart; a `ref` handler reads
  // the JS object, where they are two keys
  for (const m of programs.filter(p => p.kind === "View" || "sql" in p.spec.handler))
    collide(Object.keys(m.spec.input?.properties ?? {}), (name, other) =>
      out.push(
        validateDiagnostic({
          code: "FIELD_NAME_CASE_COLLISION",
          severity: "error",
          path: manifestPath(m.kind, m.metadata.name, `/spec/input/properties/${pointerSegment(name)}`, filePaths),
          value: name,
          message: `${m.kind} '${m.metadata.name}' declares the inputs '${name}' and '${other}', which differ only by case; SQL names them the same input. Rename one.`,
        }),
      ),
    );
  return out;
}

/** `store.db.<name>` is one reader per Schema (ADR-0043 decision 2): two Schemas that project to one name, or a reserved name, are refused. */
function checkReaderNames(schemas: readonly SchemaManifest[], filePaths?: ManifestFilePaths): Diagnostic[] {
  return readerNameProblems(schemas.map(s => s.metadata.name)).map(p =>
    validateDiagnostic({
      code: "SCHEMA_READER_NAME_COLLISION",
      severity: "error",
      path: manifestPath("Schema", p.name, "/metadata/name", filePaths),
      value: p.name,
      message: p.message,
    }),
  );
}

function checkDuplicates<M extends { kind: string; metadata: { name: string } }>(
  kind: string,
  arr: ReadonlyArray<M>,
  filePaths?: ManifestFilePaths,
): Diagnostic[] {
  // Two-pass: count duplicates, then emit one diagnostic per
  // occurrence (including the first). `manifestPath`'s `occurrence`
  // arg pulls the correct file location per copy so each diagnostic
  // points at its own source position — not at whichever copy the
  // loader saw last.
  const counts = new Map<string, number>();
  for (const m of arr) {
    counts.set(m.metadata.name, (counts.get(m.metadata.name) ?? 0) + 1);
  }
  const seenIndex = new Map<string, number>();
  const out: Diagnostic[] = [];
  for (const m of arr) {
    const total = counts.get(m.metadata.name) ?? 0;
    if (total < 2) continue;
    const ordinal = (seenIndex.get(m.metadata.name) ?? 0) + 1;
    seenIndex.set(m.metadata.name, ordinal);
    out.push(
      validateDiagnostic({
        code: "DUPLICATE_NAME",
        severity: "error",
        path: manifestPath(kind, m.metadata.name, "/metadata/name", filePaths, ordinal),
        value: m.metadata.name,
        expected: `metadata.name unique within kind ${kind}`,
        message: `${kind} manifest '${m.metadata.name}' is duplicated (occurrence ${ordinal} of ${total}).`,
      }),
    );
  }
  return out;
}
