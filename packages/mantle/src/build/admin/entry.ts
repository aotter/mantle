import { enumOptions, type JsonSchema } from "../spec/domain/model/ManifestGrammar.js";
import type { PlanSchema } from "../spec/domain/model/RuntimePlan.js";
import { mcpToolNameSegment } from "../spec/domain/service/McpToolNaming.js";

/** Core's titled string choices are enum checks; constrained or general oneOf remains refused. */
export function adminProperty(property: JsonSchema): JsonSchema {
  const choices = enumOptions(property);
  if (
    !property.oneOf ||
    property.enum ||
    !choices ||
    !property.oneOf.every(branch =>
      Object.entries(branch).every(
        ([key, value]) => key === "const" || key === "title" || (key === "type" && value === "string"),
      ),
    ) ||
    new Set(choices.map(c => c.value)).size !== choices.length
  )
    return property;
  const { oneOf, ...base } = property;
  return { ...base, enum: choices.map(c => c.value) };
}
export function entryChecks(s: PlanSchema, full: boolean): JsonSchema {
  const properties = Object.fromEntries(
    Object.entries(s.schema.properties ?? {})
      .filter(([name]) => name.toLowerCase() !== s.scope && s.fields[name.toLowerCase()] !== "geo")
      .map(([name, property]) => [name, adminProperty(property)]),
  );
  return {
    ...s.schema,
    properties,
    required: full
      ? (s.schema.required ?? []).filter(
          name => Object.hasOwn(properties, name) && !(s.userScopes ?? []).some(u => u.column === name.toLowerCase()),
        )
      : [],
    additionalProperties: false,
  };
}

/** Shared by Admin MCP and access target descriptions. */
export function singletonTools(s: PlanSchema) {
  if (!s.singleton) return [];
  const writable = !s.schema.readOnly && !Object.values(s.fields).includes("geo");
  // A `$ref` resolves from the input's root, so shared definitions move there.
  const { $defs, ...data } = entryChecks(s, false);
  return (writable ? [true, false] : [true]).map(read => {
    const name = mcpToolNameSegment(`${read ? "get" : "update"}_${s.name}`);
    const input: JsonSchema = read
      ? { type: "object", additionalProperties: false }
      : {
          type: "object",
          additionalProperties: false,
          required: ["expectedVersion", "data"],
          properties: { expectedVersion: { type: ["integer", "null"], minimum: 1 }, data },
          ...($defs ? { $defs } : {}),
        };
    const description = read
      ? `Read ${s.name}. The entry is null until first save.`
      : `Save ${s.name}. Use expectedVersion null only for the first save, otherwise pass the version from get_${mcpToolNameSegment(s.name)}. On conflict reload before editing.`;
    return { read, name, input, description, annotations: { readOnlyHint: read, destructiveHint: false } };
  });
}
