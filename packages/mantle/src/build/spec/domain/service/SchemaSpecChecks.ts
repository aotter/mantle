/** Schema.spec: its JSON Schema subset, local refs, indexes, search and Admin UI. */
import {
  ERASURE_ACTIONS,
  INPUT_RULE_KEYWORDS,
  JSON_SCHEMA_KEYWORDS,
  LOCK_VERBS,
  MANTLE_BIND_KEYWORD,
  RESERVED_ENTRY_COLUMNS,
  RESERVED_PROCEDURE_INPUT_NAMES,
  resolveMantleRef,
  type JsonSchema,
  type LifecycleMode,
  type SchemaManifest,
} from "../model/ManifestGrammar.js";
import {
  ManifestParseError,
  V01_LIFECYCLE_MODES,
  escapeJsonPointerSegment,
  rejectUnknownKeys,
  validateLocalizedText,
} from "./ManifestFieldChecks.js";
import { checkSchemaAdminUi } from "./SchemaAdminUiChecker.js";
import { checkSchemaIndexes, schemaIndexDiagnosticCode } from "./SchemaIndexChecker.js";
import { checkSchemaSearchableFields } from "./SchemaSearchChecker.js";
import { MAX_TTL_SECONDS, isTtlSeconds } from "./SqlTypes.js";
import { parseRestrict, parseRowTemplate } from "../model/UserFields.js";
import { TRANSITION_CHECK_NAME_RE } from "./DbTriggerChecks.js";

export function validateSchemaSpec(
  m: SchemaManifest,
  idx: number,
  defaultLifecycle: LifecycleMode = "publishing",
): SchemaManifest {
  const s = m.spec as unknown as Record<string, unknown>;
  rejectUnknownKeys(
    s,
    [
      "title",
      "description",
      "schema",
      "uiSchema",
      "checks",
      "singleton",
      "uniqueIndexes",
      "indexes",
      "searchableFields",
      "localized",
      "translates",
      "lifecycle",
      "publishing",
      "ttl",
      "scope",
      "lock",
      "transitionChecks",
      "erasure",
    ],
    idx,
    "/spec",
  );
  if (typeof s["schema"] !== "object" || s["schema"] === null) {
    throw new ManifestParseError("Schema.spec.schema is required", idx, "/spec/schema");
  }
  validateLocalizedText(s["title"], idx, "/spec/title", "Schema.spec.title", true);
  validateLocalizedText(s["description"], idx, "/spec/description", "Schema.spec.description", false);
  if ("singleton" in s && typeof s.singleton !== "boolean")
    throw new ManifestParseError("Schema.spec.singleton must be boolean.", idx, "/spec/singleton");
  if (m.spec.singleton && (m.spec.scope !== undefined || m.spec.translates !== undefined))
    throw new ManifestParseError(
      "A singleton is global. Remove scope or translates. For scoped uniqueness use uniqueIndexes.",
      idx,
      "/spec/singleton",
    );
  const indexProblem = checkSchemaIndexes(m, defaultLifecycle).problems[0];
  if (indexProblem) {
    throw new ManifestParseError(
      indexProblem.message,
      idx,
      indexProblem.pointer,
      schemaIndexDiagnosticCode(indexProblem, true),
    );
  }
  const searchProblem = checkSchemaSearchableFields(m)[0];
  if (searchProblem) {
    throw new ManifestParseError(
      searchProblem.message,
      idx,
      searchProblem.pointer,
      searchProblem.category === "shape"
        ? "INVALID_MANIFEST_ENVELOPE"
        : searchProblem.category === "field-unknown"
          ? "SCHEMA_SEARCH_FIELD_UNKNOWN"
          : "SCHEMA_SEARCH_INVALID",
    );
  }
  const adminUiProblem = checkSchemaAdminUi(m, defaultLifecycle).problem;
  if (adminUiProblem) {
    throw new ManifestParseError(adminUiProblem.message, idx, adminUiProblem.pointer, "SCHEMA_UI_INVALID");
  }
  if ("checks" in s && (!Array.isArray(s["checks"]) || s["checks"].some(c => typeof c !== "string" || !c.trim()))) {
    throw new ManifestParseError("Schema.spec.checks must be a list of SQL boolean expressions", idx, "/spec/checks");
  }
  if (s["lock"] !== undefined) validateLocks(s["lock"], idx);
  if (s["transitionChecks"] !== undefined) {
    if (/[:\r\n]/.test(m.metadata.name)) {
      throw new ManifestParseError(
        `Schema '${m.metadata.name}' cannot declare transitionChecks because its name contains ':' or a line break (reserved by the SQLite check-diagnostic format)`,
        idx,
        "/spec/transitionChecks",
        "SCHEMA_TRANSITION_CHECK_INVALID",
      );
    }
    validateTransitionChecks(s["transitionChecks"], idx);
  }
  if ("localized" in s && typeof s["localized"] !== "boolean") {
    throw new ManifestParseError(
      `Schema.spec.localized must be a boolean; got ${JSON.stringify(s["localized"])}`,
      idx,
      "/spec/localized",
    );
  }
  const schema = s["schema"] as Record<string, unknown>;
  const properties = schema["properties"];
  if (s["ttl"] !== undefined) {
    const ttl = s["ttl"];
    if (!ttl || typeof ttl !== "object" || Array.isArray(ttl)) {
      throw new ManifestParseError("Schema.spec.ttl must be a mapping", idx, "/spec/ttl", "SCHEMA_TTL_INVALID");
    }
    const policy = ttl as Record<string, unknown>;
    rejectUnknownKeys(policy, ["field", "expireAfterSeconds"], idx, "/spec/ttl");
    const field = policy["field"];
    const seconds = policy["expireAfterSeconds"];
    const property =
      typeof field === "string" && properties && typeof properties === "object" && !Array.isArray(properties)
        ? (properties as Record<string, Record<string, unknown>>)[field]
        : undefined;
    const types = property && (typeof property["type"] === "string" ? [property["type"]] : property["type"]);
    if (
      typeof field !== "string" ||
      !field ||
      !property ||
      property["format"] !== "date-time" ||
      !Array.isArray(types) ||
      !types.includes("string") ||
      types.some(type => type !== "string" && type !== "null") ||
      !isTtlSeconds(seconds)
    ) {
      throw new ManifestParseError(
        `Schema.spec.ttl requires a top-level date-time string field and expireAfterSeconds a whole number from 0 to ${MAX_TTL_SECONDS}`,
        idx,
        "/spec/ttl",
        "SCHEMA_TTL_INVALID",
      );
    }
  }
  const propertyNames =
    properties && typeof properties === "object" && !Array.isArray(properties) ? Object.keys(properties) : [];
  if (s["scope"] !== undefined) {
    const template = parseRowTemplate(s["scope"]);
    if (typeof template === "string")
      throw new ManifestParseError(
        `Schema.spec.scope: ${
          // OR would break insert auto-fill, never-SET scoped columns and partitioned uniqueness (ADR-0046, #2105).
          typeof parseRestrict(s["scope"]) === "object"
            ? "scope is AND-only; OR and parentheses are accepted only in a View or Procedure restrict"
            : template
        }`,
        idx,
        "/spec/scope",
      );
    const columns = [...(template.owner ? [template.owner] : []), ...template.terms.map(t => t.column)];
    for (const field of columns) {
      const property =
        properties && typeof properties === "object" && !Array.isArray(properties)
          ? (properties as Record<string, Record<string, unknown>>)[field]
          : undefined;
      const owner = field === template.owner;
      if (
        !property ||
        (owner
          ? property["type"] !== "string"
          : !["string", "integer", "number"].includes(property["type"] as string)) ||
        property["nullable"] === true ||
        property["oneOf"] !== undefined ||
        property["format"] === "geo" ||
        !Array.isArray(schema["required"]) ||
        !schema["required"].includes(field)
      ) {
        throw new ManifestParseError(
          `Schema.spec.scope column '${field}' must be a required, non-nullable ${owner ? "string" : "string or number"} property`,
          idx,
          "/spec/scope",
        );
      }
    }
    if (
      ![...(m.spec.uniqueIndexes ?? []), ...(m.spec.indexes ?? [])].some(index =>
        columns.every((field, i) => index[i] === field),
      )
    ) {
      throw new ManifestParseError(
        `Schema.spec.scope needs an index beginning with its scoped columns [${columns.join(", ")}]`,
        idx,
        "/spec/scope",
      );
    }
    if (!template.terms.length && (m.spec.uniqueIndexes ?? []).some(index => index[0] !== columns[0])) {
      throw new ManifestParseError(
        "Scoped Schema unique indexes must begin with the scope field",
        idx,
        "/spec/uniqueIndexes",
      );
    }
  }
  if (s["erasure"] !== undefined) validateErasure(s, propertyNames, idx);
  if (s["localized"] !== true && propertyNames.includes("locale")) {
    throw new ManifestParseError(
      "Non-localized Schema must not declare the reserved entry field 'locale'; use a domain name such as 'orderLocale', or set localized: true.",
      idx,
      "/spec/schema/properties/locale",
    );
  }
  for (const reserved of RESERVED_ENTRY_COLUMNS) {
    if (!propertyNames.includes(reserved)) continue;
    throw new ManifestParseError(
      `Schema '${m.metadata.name}' must not declare the native entry column '${reserved}' as a data property; use a domain name such as 'submittedAt' or 'orderStatus'. Native columns are readable in Views and indexable through spec.indexes without being declared (handbook: reference/schema.md#reserved-entry-columns).`,
      idx,
      `/spec/schema/properties/${reserved}`,
    );
  }
  for (const reserved of RESERVED_PROCEDURE_INPUT_NAMES) {
    if (!propertyNames.includes(reserved)) continue;
    throw new ManifestParseError(
      `Schema '${m.metadata.name}' must not declare reserved Procedure input name '${reserved}' as a data property (ADR-0022). New reserved names need an ADR.`,
      idx,
      `/spec/schema/properties/${reserved}`,
    );
  }
  const required = schema["required"];
  if (Array.isArray(required)) {
    const unknownIndex = required.findIndex(field => typeof field === "string" && !propertyNames.includes(field));
    if (unknownIndex >= 0) {
      const field = required[unknownIndex];
      throw new ManifestParseError(
        `Schema '${m.metadata.name}' lists '${String(field)}' in required but never declares it under properties — the constraint is silently unenforced.`,
        idx,
        `/spec/schema/required/${unknownIndex}`,
        "REQUIRED_FIELD_UNKNOWN",
        {
          value: field,
          expected: "name of a property declared in spec.schema.properties",
          candidates: propertyNames,
        },
      );
    }
  }
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    for (const [propertyName, property] of Object.entries(properties)) {
      if (!property || typeof property !== "object" || Array.isArray(property)) continue;
      // 0.1.x stamped the field on write; 0.2.0 stamps nothing from it, so accepting it would leave the field caller-supplied
      if (MANTLE_BIND_KEYWORD in property) {
        throw new ManifestParseError(
          `Schema '${m.metadata.name}' property '${propertyName}': x-mantle-bind is removed. Use spec.scope for the caller's own field, or set it in the Procedure's SQL (auth.uid(), now()).`,
          idx,
          `/spec/schema/properties/${propertyName}/${MANTLE_BIND_KEYWORD}`,
        );
      }
    }
  }
  validateJsonSchema(s["schema"], idx, "Schema", m.metadata.name, "/spec/schema");
  if ("lifecycle" in s) {
    const lc = s["lifecycle"];
    if (typeof lc !== "string" || !V01_LIFECYCLE_MODES.has(lc)) {
      throw new ManifestParseError(
        `Schema.spec.lifecycle must be one of ${[...V01_LIFECYCLE_MODES].join(", ")}; got ${JSON.stringify(lc)}`,
        idx,
        "/spec/lifecycle",
      );
    }
  }
  if ("publishing" in s) {
    const p = s["publishing"];
    if (!p || typeof p !== "object" || Array.isArray(p))
      throw new ManifestParseError(
        "Schema.spec.publishing must be a mapping { liveEdits }",
        idx,
        "/spec/publishing",
        "SCHEMA_PUBLISHING_INVALID",
      );
    rejectUnknownKeys(p as Record<string, unknown>, ["liveEdits"], idx, "/spec/publishing");
    if ("liveEdits" in p && typeof (p as Record<string, unknown>)["liveEdits"] !== "boolean")
      throw new ManifestParseError(
        "Schema.spec.publishing.liveEdits must be a boolean",
        idx,
        "/spec/publishing/liveEdits",
        "SCHEMA_PUBLISHING_INVALID",
      );
    if ((s["lifecycle"] ?? defaultLifecycle) !== "publishing")
      throw new ManifestParseError(
        "Schema.spec.publishing applies only to lifecycle: publishing; an operational Schema already edits rows in place",
        idx,
        "/spec/publishing",
        "SCHEMA_PUBLISHING_INVALID",
      );
  }
  if ("translates" in s && s["translates"] != null) {
    const t = s["translates"];
    if (typeof t !== "object" || Array.isArray(t)) {
      throw new ManifestParseError("Schema.spec.translates must be an object { parent, on }", idx, "/spec/translates");
    }
    const tr = t as Record<string, unknown>;
    rejectUnknownKeys(tr, ["parent", "on"], idx, "/spec/translates");
    if (typeof tr["parent"] !== "string" || (tr["parent"] as string).length === 0) {
      throw new ManifestParseError(
        "Schema.spec.translates.parent is required (non-empty Schema name)",
        idx,
        "/spec/translates/parent",
      );
    }
    if (typeof tr["on"] !== "string" || (tr["on"] as string).length === 0) {
      throw new ManifestParseError(
        "Schema.spec.translates.on is required (non-empty field name)",
        idx,
        "/spec/translates/on",
      );
    }
    if (s["localized"] !== true) {
      throw new ManifestParseError(
        "Schema.spec.translates requires Schema.spec.localized: true (a non-localized translation table is meaningless)",
        idx,
        "/spec/translates",
        "TRANSLATES_REQUIRES_LOCALIZED",
      );
    }
    if (!propertyNames.some(name => name !== "locale" && name !== tr["on"])) {
      throw new ManifestParseError(
        "Schema.spec.translates requires at least one locale-specific field besides 'locale' and the join field",
        idx,
        "/spec/schema/properties",
        "TRANSLATES_REQUIRES_CONTENT_FIELD",
      );
    }
    if (!propertyNames.includes(tr["on"] as string)) {
      throw new ManifestParseError(
        `Schema '${m.metadata.name}' translates.on field '${String(tr["on"])}' is not declared on this Schema's own properties.`,
        idx,
        "/spec/translates/on",
        "TRANSLATES_FIELD_NOT_IN_CHILD",
        {
          value: tr["on"],
          expected: `field declared in Schema '${m.metadata.name}' spec.schema.properties`,
          candidates: propertyNames,
        },
      );
    }
  }
  return m;
}

const UNSUPPORTED_JSON_SCHEMA_KEYWORDS = new Set([
  "allOf",
  "not",
  "$anchor",
  "$dynamicAnchor",
  "$dynamicRef",
  "definitions",
  "patternProperties",
  "prefixItems",
  "contains",
  "dependentSchemas",
  "unevaluatedProperties",
]);

const KNOWN_JSON_SCHEMA_KEYWORDS = new Set<string>([...JSON_SCHEMA_KEYWORDS, "oneOf"]);
const OUTPUT_ANNOTATION_KEYWORDS = new Set<string>(["contentMediaType", "contentEncoding", "$comment"]);

export function validateJsonSchema(
  root: unknown,
  idx: number,
  kind: "Schema" | "View" | "Procedure",
  name: string,
  basePointer: string,
): void {
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    throw new ManifestParseError(`${kind} '${name}' JSON Schema must be an object`, idx, basePointer);
  }
  const rootObject = root as Record<string, unknown>;
  let nodes = 0;
  /** every `$ref`: where it is, what it says, and the schema it resolves to */
  const refs: [string, string, Record<string, unknown>][] = [];
  const visit = (node: unknown, pointer: string, depth: number): void => {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      throw new ManifestParseError(`${kind} '${name}' has a non-object JSON Schema at ${pointer}`, idx, pointer);
    }
    if (depth > 100 || ++nodes > 10_000) {
      throw new ManifestParseError(
        `${kind} '${name}' exceeds the JSON Schema complexity limit`,
        idx,
        pointer,
        "JSON_SCHEMA_LIMIT_EXCEEDED",
      );
    }
    const value = node as Record<string, unknown>;
    for (const keyword of UNSUPPORTED_JSON_SCHEMA_KEYWORDS) {
      if (keyword in value) {
        throw new ManifestParseError(
          `${kind} '${name}' uses unsupported JSON Schema keyword '${keyword}'`,
          idx,
          `${pointer}/${escapeJsonPointerSegment(keyword)}`,
          "JSON_SCHEMA_UNSUPPORTED",
        );
      }
    }
    // Generated input validation checks these rules (their shapes are checked at generate); nothing checks them elsewhere.
    if (basePointer !== "/spec/input")
      for (const keyword of INPUT_RULE_KEYWORDS) {
        if (keyword in value) {
          throw new ManifestParseError(
            `${kind} '${name}' uses JSON Schema keyword '${keyword}', which is supported only in View and Procedure input`,
            idx,
            `${pointer}/${escapeJsonPointerSegment(keyword)}`,
            "JSON_SCHEMA_UNSUPPORTED",
          );
        }
      }
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      const keyword = keys[i]!;
      if (KNOWN_JSON_SCHEMA_KEYWORDS.has(keyword)) continue;
      if (basePointer === "/spec/output" && OUTPUT_ANNOTATION_KEYWORDS.has(keyword)) continue;
      const prev = i > 0 ? value[keys[i - 1]!] : undefined;
      const commaHint =
        value[keyword] === null && typeof prev === "string"
          ? " (in YAML flow style, an unquoted comma ends a string value; quote the string)"
          : "";
      throw new ManifestParseError(
        `${kind} '${name}' has unknown JSON Schema keyword '${keyword}' at ${pointer}${commaHint}`,
        idx,
        `${pointer}/${escapeJsonPointerSegment(keyword)}`,
      );
    }
    if ("$ref" in value)
      refs.push([
        `${pointer}/$ref`,
        value["$ref"] as string,
        validateLocalSchemaRef(value["$ref"], rootObject, idx, kind, name, `${pointer}/$ref`),
      ]);
    if (value["enum"] !== undefined && (!Array.isArray(value["enum"]) || value["enum"].length > MAX_JSON_SCHEMA_ENUM)) {
      throw new ManifestParseError(
        `${kind} '${name}' enum must be a list of at most ${MAX_JSON_SCHEMA_ENUM} values`,
        idx,
        `${pointer}/enum`,
        "JSON_SCHEMA_LIMIT_EXCEEDED",
      );
    }
    const maxBytes = value["x-mantle-maxBytes"];
    if (
      maxBytes !== undefined &&
      (!Number.isSafeInteger(maxBytes) || (maxBytes as number) < 1 || ![value["type"]].flat().includes("string"))
    )
      throw new ManifestParseError(
        `${kind} '${name}' x-mantle-maxBytes at ${pointer} must be a positive integer on a string schema (type: string)`,
        idx,
        `${pointer}/x-mantle-maxBytes`,
        "JSON_SCHEMA_UNSUPPORTED",
        { value: maxBytes, expected: "a positive integer, the most UTF-8 bytes the string may encode to" },
      );
    if (value["pattern"] !== undefined) {
      const problem = typeof value["pattern"] === "string" ? unsafePattern(value["pattern"]) : "a pattern is a string";
      if (problem) {
        throw new ManifestParseError(
          `${kind} '${name}' has a regex pattern at ${pointer} that could take exponential time: ${problem}`,
          idx,
          `${pointer}/pattern`,
          "INVALID_PATTERN",
          {
            value: value["pattern"],
            expected: `a regular expression of at most ${MAX_JSON_SCHEMA_PATTERN} characters with no repeated group that itself repeats or alternates`,
          },
        );
      }
      try {
        new RegExp(value["pattern"] as string);
      } catch (error) {
        throw new ManifestParseError(
          `${kind} '${name}' has an uncompilable regex pattern at ${pointer}: ${error instanceof Error ? error.message : String(error)}`,
          idx,
          `${pointer}/pattern`,
          "INVALID_PATTERN",
          {
            value: value["pattern"],
            expected: "a valid JavaScript regular expression",
          },
        );
      }
      // Adjacent variable quantifiers (`a*a*a*`), the unanchored retry at every start offset and chained alternations backtrack
      const { exponent, branches } = patternCost(value["pattern"] as string);
      // A string of n UTF-8 bytes has at most n UTF-16 code units, so x-mantle-maxBytes bounds it as maxLength does.
      const bounds = [value["maxLength"], maxBytes].filter(
        (n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0,
      );
      const maxLength = bounds.length ? Math.min(...bounds) : undefined;
      const bounded = maxLength !== undefined;
      if (branches * (exponent === 0 ? 1 : bounded ? maxLength ** exponent : Infinity) > MAX_PATTERN_WORK) {
        const limit = maxPatternLength(exponent, branches);
        const cost = `${branches === 1 ? "" : `${branches} alternative paths × `}maxLength^${exponent}`;
        throw new ManifestParseError(
          `${kind} '${name}' has a regex pattern at ${pointer} that could cost ${cost} backtracking steps on one string (${exponent} = its variable quantifiers *, +, ?, {m,}, {m,n}, plus 1 unless it starts with ^), over the ${MAX_PATTERN_WORK} limit. ${
            limit > 0
              ? `Declare maxLength of at most ${limit}, anchor it with ^, or use fewer variable quantifiers or alternatives.`
              : "Use fewer alternatives, or an enum."
          }`,
          idx,
          `${pointer}/pattern`,
          "INVALID_PATTERN",
          {
            value: value["pattern"],
            expected:
              limit > 0
                ? `a string with maxLength of at most ${limit}`
                : `at most ${MAX_PATTERN_WORK} alternative paths`,
          },
        );
      }
    }
    const properties = value["properties"];
    if (properties !== undefined && (!properties || typeof properties !== "object" || Array.isArray(properties))) {
      throw new ManifestParseError(`${kind} '${name}' properties must be an object`, idx, `${pointer}/properties`);
    }
    if (properties && typeof properties === "object") {
      for (const [property, child] of Object.entries(properties)) {
        visit(child, `${pointer}/properties/${escapeJsonPointerSegment(property)}`, depth + 1);
      }
    }
    if (value["items"] !== undefined) visit(value["items"], `${pointer}/items`, depth + 1);
    const names = value["propertyNames"];
    if (names !== undefined) {
      const at = `${pointer}/propertyNames`;
      const keySchema = names as NonNullable<JsonSchema["propertyNames"]>;
      if (
        !keySchema ||
        typeof keySchema !== "object" ||
        Array.isArray(keySchema) ||
        Object.keys(keySchema).some(key => !["pattern", "maxLength", "not"].includes(key)) ||
        (keySchema.pattern === undefined && keySchema.not === undefined)
      )
        throw new ManifestParseError(
          `${kind} '${name}' propertyNames requires pattern or not.enum, with optional maxLength`,
          idx,
          at,
          "JSON_SCHEMA_UNSUPPORTED",
        );
      const { not, ...pattern } = keySchema;
      if (
        not !== undefined &&
        (!not ||
          typeof not !== "object" ||
          Array.isArray(not) ||
          Object.keys(not).join() !== "enum" ||
          !Array.isArray(not.enum) ||
          not.enum.length === 0 ||
          not.enum.some(key => typeof key !== "string"))
      )
        throw new ManifestParseError(
          `${kind} '${name}' propertyNames.not supports a non-empty string enum`,
          idx,
          `${at}/not`,
          "JSON_SCHEMA_UNSUPPORTED",
        );
      if (not) visit(not, `${at}/not`, depth + 1);
      visit(pattern, at, depth + 1);
    }
    if (typeof value["additionalProperties"] === "object" && value["additionalProperties"] !== null) {
      visit(value["additionalProperties"], `${pointer}/additionalProperties`, depth + 1);
    } else if (value["additionalProperties"] !== undefined && typeof value["additionalProperties"] !== "boolean") {
      throw new ManifestParseError(
        `${kind} '${name}' additionalProperties must be a boolean or schema`,
        idx,
        `${pointer}/additionalProperties`,
      );
    }
    const defs = value["$defs"];
    if (defs !== undefined) {
      if (!defs || typeof defs !== "object" || Array.isArray(defs)) {
        throw new ManifestParseError(`${kind} '${name}' $defs must be an object`, idx, `${pointer}/$defs`);
      }
      for (const [definition, child] of Object.entries(defs)) {
        visit(child, `${pointer}/$defs/${escapeJsonPointerSegment(definition)}`, depth + 1);
      }
    }
    const oneOf = value["oneOf"];
    if (oneOf !== undefined) {
      if (!Array.isArray(oneOf) || oneOf.length === 0) {
        throw new ManifestParseError(`${kind} '${name}' oneOf must be a non-empty array`, idx, `${pointer}/oneOf`);
      }
      oneOf.forEach((child, index) => visit(child, `${pointer}/oneOf/${index}`, depth + 1));
    }
    const anyOf = value["anyOf"];
    if (Array.isArray(anyOf)) {
      anyOf.forEach((child, index) => {
        if (child && typeof child === "object" && !Array.isArray(child))
          visit(child, `${pointer}/anyOf/${index}`, depth + 1);
      });
    }
    for (const branch of ["if", "then", "else"] as const) {
      const sub = value[branch];
      if (sub && typeof sub === "object" && !Array.isArray(sub)) visit(sub, `${pointer}/${branch}`, depth + 1);
    }
  };
  visit(root, basePointer, 0);
  // A `$ref` that reaches itself through `$ref` and `oneOf` alone never reaches a value: the validator would recurse until the
  // stack overflows on every call. A cycle through `properties`, `items` or `additionalProperties` reads one level of the value
  // each turn, so it ends with the value.
  const target = new Map(refs.map(([, ref, node]) => [ref, node]));
  const next = (node: unknown): unknown[] =>
    !node || typeof node !== "object"
      ? []
      : [
          ...("$ref" in node ? [(node as Record<string, unknown>)["$ref"]] : []),
          ...(Array.isArray((node as Record<string, unknown>)["oneOf"])
            ? ((node as Record<string, unknown>)["oneOf"] as unknown[]).flatMap(next)
            : []),
        ];
  const done = new Set<unknown>();
  const onPath = new Set<unknown>();
  let at = basePointer;
  const cycle = (ref: unknown): boolean => {
    if (onPath.has(ref)) return true;
    if (done.has(ref)) return false;
    onPath.add(ref);
    // a target outside the schemas visited above (a `$ref` into an `enum` value) is resolved by the same rule
    const node =
      typeof ref === "string" && target.has(ref)
        ? target.get(ref)
        : validateLocalSchemaRef(ref, rootObject, idx, kind, name, at);
    const found = next(node).some(cycle);
    onPath.delete(ref);
    done.add(ref);
    return found;
  };
  for (const [pointer, ref] of refs) {
    at = pointer;
    if (cycle(ref)) {
      throw new ManifestParseError(
        `${kind} '${name}' $ref '${ref}' refers back to itself without reading any part of the value`,
        idx,
        pointer,
        "JSON_SCHEMA_REF_INVALID",
        { value: ref, expected: "a $ref cycle only through properties, items or additionalProperties" },
      );
    }
  }
}

/** The most values one `enum` lists. */
export const MAX_JSON_SCHEMA_ENUM = 1_000;
/** The longest `pattern`. */
export const MAX_JSON_SCHEMA_PATTERN = 1_000;

/**
 * Why a JSON Schema `pattern` could backtrack exponentially (or undefined): a JavaScript regex backtracks, and a caller's string
 * runs it on every call. Refused, conservatively: a group repeated more than once whose body itself repeats a variable number of
 * times (`(a+)+`, `(a*b?)*`, `((ab)+c)+`) or alternates (`(a|ab)+`), and a backreference. Character classes and escapes are atoms.
 */
export function unsafePattern(pattern: string): string | undefined {
  return scanPattern(pattern).problem;
}

/**
 * The backtracking a `pattern` can cost on one string of length n, as `branches × n^exponent`. `exponent` counts the quantifiers
 * that repeat a variable number of times — `*`, `+`, `?`, `{m,}` and `{m,n}` with m ≠ n — outside character classes and escapes (a
 * regex can split a string between k of them about n^k ways: `^a*a*a*$`), plus one when the pattern does not start with `^`, since
 * an unanchored pattern is retried at every start offset. `branches` multiplies the alternatives of every alternation (`(a|b)(c|d)`
 * tries up to 4 paths). A guard against accidental catastrophic backtracking, not a proof of bounded work: fixed counts,
 * lookarounds and many patterned strings in one value cost more than the estimate. Untrusted plans need a per-request CPU limit.
 */
export function patternCost(pattern: string): { exponent: number; branches: number } {
  const { variable, branches, anchored } = scanPattern(pattern);
  return { exponent: variable + (anchored ? 0 : 1), branches };
}

/** The most backtracking steps a `pattern` may cost on one string: `branches × maxLength^exponent` (`patternCost`). */
export const MAX_PATTERN_WORK = 10_000_000;

/** The longest maxLength a pattern of this cost may declare: the largest n with branches × n^exponent ≤ MAX_PATTERN_WORK (0 if none). */
export function maxPatternLength(exponent: number, branches = 1): number {
  const work = MAX_PATTERN_WORK / branches;
  if (work < 1) return 0;
  if (exponent === 0) return Infinity;
  let n = Math.floor(work ** (1 / exponent));
  while ((n + 1) ** exponent <= work) n++;
  while (n > 0 && n ** exponent > work) n--;
  return n;
}

function scanPattern(pattern: string): { problem?: string; variable: number; branches: number; anchored: boolean } {
  let variable = 0;
  let branches = 1;
  const anchored = pattern.startsWith("^");
  if (pattern.length > MAX_JSON_SCHEMA_PATTERN)
    return { problem: `longer than ${MAX_JSON_SCHEMA_PATTERN} characters`, variable, branches, anchored };
  type Frame = { quantified: boolean; alternates: boolean; branches: number };
  const stack: Frame[] = [{ quantified: false, alternates: false, branches: 1 }];
  let group: Frame | undefined; // the group just closed, when it is the atom a quantifier would apply to
  let atom = false; // there is an atom a quantifier would apply to
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    const top = stack.at(-1)!;
    // a quantifier: `*`, `+`, `?`, `{n}`, `{n,}`, `{n,m}` (a `{` of another shape is a literal)
    const brace = c === "{" ? /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i)) : null;
    if (atom && (c === "*" || c === "+" || c === "?" || brace)) {
      const min = brace ? +brace[1]! : c === "+" ? 1 : 0;
      const max = brace ? (brace[2] === undefined ? min : brace[3] ? +brace[3] : Infinity) : c === "?" ? 1 : Infinity;
      if (brace) i += brace[0].length - 1;
      if (pattern[i + 1] === "?") i++; // lazy
      if (group && max > 1 && group.quantified)
        return { problem: "a repeated group whose body repeats (nested quantifiers)", variable, branches, anchored };
      if (group && max > 1 && group.alternates)
        return { problem: "a repeated group whose body alternates", variable, branches, anchored };
      if (max !== min) {
        top.quantified = true;
        variable++;
      }
      group = undefined;
      atom = false;
      continue;
    }
    group = undefined;
    atom = true;
    if (c === "\\") {
      const e = pattern[i + 1];
      if (e !== undefined && (/[1-9]/.test(e) || e === "k"))
        return { problem: "a backreference", variable, branches, anchored };
      i++;
    } else if (c === "[") {
      let j = i + 1;
      if (pattern[j] === "^") j++; // without the u or v flag a class ends at its first `]`: `[]` and `[^]` are whole classes
      while (j < pattern.length && pattern[j] !== "]") j += pattern[j] === "\\" ? 2 : 1;
      i = j;
    } else if (c === "(") {
      stack.push({ quantified: false, alternates: false, branches: 1 });
      atom = false;
      if (pattern[i + 1] === "?") {
        const head = /^\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>)/.exec(pattern.slice(i + 1));
        if (head) i += head[0].length;
      }
    } else if (c === ")" && stack.length > 1) {
      const closed = stack.pop()!;
      const parent = stack.at(-1)!;
      parent.quantified ||= closed.quantified;
      parent.alternates ||= closed.alternates;
      branches *= closed.branches;
      group = closed;
    } else if (c === "|") {
      top.alternates = true;
      top.branches++;
      atom = false;
    } else if (c === "^" || c === "$") {
      atom = false;
    }
  }
  // a top-level alternative after `|` is not anchored by the leading `^`
  return { variable, branches: branches * stack[0]!.branches, anchored: anchored && stack[0]!.branches === 1 };
}

function validateLocalSchemaRef(
  ref: unknown,
  root: Record<string, unknown>,
  idx: number,
  kind: "Schema" | "View" | "Procedure",
  name: string,
  pointer: string,
): Record<string, unknown> {
  if (typeof ref !== "string" || !ref.startsWith("#/$defs/")) {
    throw new ManifestParseError(
      `${kind} '${name}' $ref must be a same-document pointer beginning '#/$defs/'`,
      idx,
      pointer,
      "JSON_SCHEMA_REF_INVALID",
      { value: ref, expected: "#/$defs/<definition>" },
    );
  }
  let tokens: string[] | undefined;
  try {
    tokens = decodeURIComponent(ref.slice(2)).split("/");
  } catch {
    tokens = undefined;
  }
  let current: unknown = tokens ? root : undefined;
  for (const token of tokens ?? []) {
    if (/~(?:[^01]|$)/.test(token)) current = undefined;
    else if (current && typeof current === "object") {
      const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
      current = Object.prototype.hasOwnProperty.call(current, key)
        ? (current as Record<string, unknown>)[key]
        : undefined;
    } else current = undefined;
  }
  if (!current || typeof current !== "object" || Array.isArray(current)) {
    throw new ManifestParseError(
      `${kind} '${name}' cannot resolve local $ref '${ref}'`,
      idx,
      pointer,
      "JSON_SCHEMA_REF_INVALID",
      { value: ref, expected: "a JSON Schema object in this document" },
    );
  }
  return current as Record<string, unknown>;
}

/** `Schema.spec.lock` shape (#1822); its `when` SQL is checked when the plan compiles. */
function validateLocks(value: unknown, idx: number): void {
  const fail = (message: string, pointer = "/spec/lock") => {
    throw new ManifestParseError(`Schema.spec.lock${message}`, idx, pointer, "SCHEMA_LOCK_INVALID");
  };
  if (!Array.isArray(value) || !value.length) fail(" must be a non-empty list of { name, on, when, message }");
  const names = new Set<string>();
  (value as unknown[]).forEach((entry, i) => {
    const at = `/spec/lock/${i}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return fail(`[${i}] must be a mapping { name, on, when, message }`, at);
    const lock = entry as Record<string, unknown>;
    rejectUnknownKeys(lock, ["name", "on", "when", "message"], idx, at);
    const name = lock["name"],
      on = lock["on"];
    if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name))
      fail(`[${i}].name must be an identifier`, `${at}/name`);
    if (names.has(String(name).toLowerCase())) fail(`[${i}].name '${name}' is declared twice`, `${at}/name`);
    names.add(String(name).toLowerCase());
    if (
      !Array.isArray(on) ||
      !on.length ||
      on.some(v => !(LOCK_VERBS as readonly unknown[]).includes(v)) ||
      new Set(on).size !== on.length
    )
      fail(`[${i}].on must be a non-empty list of distinct verbs from ${LOCK_VERBS.join(", ")}`, `${at}/on`);
    for (const key of ["when", "message"])
      if (typeof lock[key] !== "string" || !(lock[key] as string).trim())
        fail(`[${i}].${key} must be a non-empty string`, `${at}/${key}`);
  });
}

/** `Schema.spec.transitionChecks` shape (ADR-0048); its `when` SQL is compiled and checked in compilePlan. */
function validateTransitionChecks(value: unknown, idx: number): void {
  const fail = (message: string, pointer = "/spec/transitionChecks") => {
    throw new ManifestParseError(
      `Schema.spec.transitionChecks${message}`,
      idx,
      pointer,
      "SCHEMA_TRANSITION_CHECK_INVALID",
    );
  };
  if (!Array.isArray(value) || !value.length) fail(" must be a non-empty list of { name, when, message }");
  const names = new Set<string>();
  (value as unknown[]).forEach((entry, i) => {
    const at = `/spec/transitionChecks/${i}`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return fail(`[${i}] must be a mapping { name, when, message }`, at);
    const check = entry as Record<string, unknown>;
    for (const key of Object.keys(check)) {
      if (key !== "name" && key !== "when" && key !== "message") {
        fail(
          `[${i}] has unknown key '${key}' (allowed: name, when, message)`,
          `${at}/${escapeJsonPointerSegment(key)}`,
        );
      }
    }
    const name = check["name"];
    if (typeof name !== "string" || !TRANSITION_CHECK_NAME_RE.test(name)) {
      fail(`[${i}].name must match ${TRANSITION_CHECK_NAME_RE}`, `${at}/name`);
    }
    if (/^_mantle/i.test(name as string)) {
      fail(`[${i}].name '${name}' must not start with '_mantle' (reserved for internal checks)`, `${at}/name`);
    }
    const folded = (name as string).toLowerCase();
    if (names.has(folded)) fail(`[${i}].name '${name}' is declared twice`, `${at}/name`);
    names.add(folded);
    for (const key of ["when", "message"]) {
      if (typeof check[key] !== "string" || !(check[key] as string).trim()) {
        fail(`[${i}].${key} must be a non-empty string`, `${at}/${key}`);
      }
    }
  });
}

/**
 * `spec.erasure` (ADR-0051): an action, `anonymize` only on detach and only nullable fields, a reason only on retain,
 * `follow` and `ignore` only on delete or detach and only over `x-mantle-ref` fields. What they point at is checked with
 * the graph.
 */
function validateErasure(s: Record<string, unknown>, propertyNames: readonly string[], idx: number): void {
  const fail = (message: string, pointer = "/spec/erasure"): never => {
    throw new ManifestParseError(`Schema.spec.erasure: ${message}`, idx, pointer, "SCHEMA_ERASURE_INVALID");
  };
  const erasure = s["erasure"];
  if (!erasure || typeof erasure !== "object" || Array.isArray(erasure)) fail("must be a mapping with an action");
  const e = erasure as Record<string, unknown>;
  rejectUnknownKeys(e, ["action", "anonymize", "reason", "follow", "ignore"], idx, "/spec/erasure");
  const action = e["action"];
  if (!ERASURE_ACTIONS.includes(action as never)) fail(`action must be one of ${ERASURE_ACTIONS.join(", ")}`);
  if (action === "retain" ? typeof e["reason"] !== "string" || !e["reason"].trim() : e["reason"] !== undefined)
    fail("retain needs a reason, and only retain takes one", "/spec/erasure/reason");
  const template = s["scope"] === undefined ? undefined : parseRowTemplate(s["scope"]);
  const owner = template && typeof template === "object" ? template.owner : undefined;
  if (action === "detach" && owner)
    fail(
      `detach cannot clear the owner column '${owner}', which is NOT NULL; use delete or retain`,
      "/spec/erasure/action",
    );
  const schema = s["schema"] as { required?: unknown; properties?: Record<string, Record<string, unknown>> };
  const required = Array.isArray(schema.required) ? schema.required : [];
  // Columns resolve case-insensitively, so compare folded names.
  const scoped = template && typeof template === "object" ? template.terms.map(t => t.column.toLowerCase()) : [];
  const nullable = (field: string, at: string) => {
    if (required.includes(field) || scoped.includes(field.toLowerCase()))
      fail(`'${field}' is required, so it cannot be set to NULL`, at);
  };
  const fields = e["anonymize"];
  if (fields !== undefined) {
    if (action !== "detach") fail("only detach takes anonymize", "/spec/erasure/anonymize");
    if (!Array.isArray(fields) || !fields.length || new Set(fields).size !== fields.length)
      fail("anonymize must be a non-empty list of distinct field names", "/spec/erasure/anonymize");
    (fields as unknown[]).forEach((field, i) => {
      const at = `/spec/erasure/anonymize/${i}`;
      if (typeof field !== "string" || !propertyNames.includes(field))
        fail(`'${String(field)}' is not a declared field`, at);
      nullable(field as string, at);
    });
  }
  const { follow, ignore } = e;
  if ((follow !== undefined || ignore !== undefined) && action === "retain")
    fail("retain keeps every row, so its reason covers its references: it takes neither follow nor ignore");
  const reference = (field: unknown, at: string) => {
    if (typeof field !== "string" || !propertyNames.includes(field))
      fail(`'${String(field)}' is not a declared field`, at);
    if (!resolveMantleRef(schema.properties?.[field as string])) fail(`'${field}' has no x-mantle-ref`, at);
  };
  if (follow !== undefined) {
    // An owner-scoped Schema deletes only its owner's rows; following a reference could delete another owner's.
    if (owner) fail(`follow is refused on a Schema scoped by owner '${owner}'`, "/spec/erasure/follow");
    if (!Array.isArray(follow) || !follow.length || new Set(follow).size !== follow.length)
      fail("follow must be a non-empty list of distinct field names", "/spec/erasure/follow");
    (follow as unknown[]).forEach((field, i) => {
      const at = `/spec/erasure/follow/${i}`;
      reference(field, at);
      if (action === "detach") {
        nullable(field as string, at);
        if (Array.isArray(fields) && fields.includes(field))
          fail(`'${field}' is in anonymize too; a followed field is cleared when it matches`, at);
      }
    });
  }
  if (ignore !== undefined) {
    if (!ignore || typeof ignore !== "object" || Array.isArray(ignore) || !Object.keys(ignore).length)
      fail("ignore must be a non-empty mapping of field name to reason", "/spec/erasure/ignore");
    for (const [field, reason] of Object.entries(ignore as Record<string, unknown>)) {
      const at = `/spec/erasure/ignore/${escapeJsonPointerSegment(field)}`;
      reference(field, at);
      if (typeof reason !== "string" || !reason.trim()) fail(`'${field}' needs a reason`, at);
      if (Array.isArray(follow) && follow.includes(field)) fail(`'${field}' is in both follow and ignore`, at);
    }
  }
}
