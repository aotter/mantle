/**
 * Compile-time validation of static `Trigger.spec.target.input` for scheduled Triggers (ADR-0049).
 * Mirrors `usecase/validation.ts` semantics 1:1 (verified by parity tests).
 */
import { encodeDate, encodeTimestamptz } from "../../../../kernel/scalars.js";
import { JSON_SCHEMA_KEYWORDS, type JsonSchema } from "../model/ManifestGrammar.js";
import { escapeJsonPointerSegment } from "./ManifestFieldChecks.js";
import { lookupLocalRef } from "./RootRefChain.js";

const SUPPORTED_KEYWORDS = new Set<string>(JSON_SCHEMA_KEYWORDS);
const VALID_TYPES = new Set(["null", "array", "object", "integer", "number", "string", "boolean"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/u;
const BAD_TEXT_RE = /\0|\p{Cs}/u;
const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>,
    right = b as Record<string, unknown>,
    keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]))
  );
}

const isFiniteJson = (value: unknown): boolean =>
  typeof value === "number"
    ? Number.isFinite(value)
    : !!value && typeof value === "object"
      ? Object.values(value).every(isFiniteJson)
      : true;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const hasExactKeys = (value: unknown, keys: string): boolean =>
  isPlainObject(value) && Object.keys(value).sort().join(" ") === keys;

export interface ScheduleInputError {
  readonly pointer: string;
  readonly message: string;
}

const matchesType = (value: unknown, type: string): boolean => {
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    default:
      return false;
  }
};

/** Validate static input for TTL `<schema>.sweepExpired`: strictly `{ limit?: integer 1..500 }` only. */
export function validateSweepScheduleInput(raw: Readonly<Record<string, unknown>>): ScheduleInputError | undefined {
  for (const key of Object.keys(raw)) {
    const ptr = `/spec/target/input/${escapeJsonPointerSegment(key)}`;
    if (key === "cursor") {
      return {
        pointer: ptr,
        message:
          "Scheduled TTL sweep cannot set a static 'cursor'; each tick sweeps one bounded batch from the beginning.",
      };
    }
    if (key === "delete") {
      return {
        pointer: ptr,
        message: "Scheduled TTL sweep cannot set static 'delete'; scheduled sweeps always delete expired rows.",
      };
    }
    if (key !== "limit") {
      return {
        pointer: ptr,
        message: `Scheduled TTL sweep input only permits 'limit' (integer 1..500); unknown field '${key}'.`,
      };
    }
  }
  if (Object.hasOwn(raw, "limit")) {
    const limit = raw["limit"];
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      return {
        pointer: "/spec/target/input/limit",
        message: "Scheduled TTL sweep 'limit' must be an integer between 1 and 500.",
      };
    }
  }
  return undefined;
}

/** Validate schema-level keyword invariants mirroring `usecase/validation.ts` so malformed schemas never throw or slip into describe. */
function checkSchemaShape(node: JsonSchema, pointer: string): ScheduleInputError | undefined {
  for (const key of Object.keys(node)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      return { pointer, message: `Generated input validation does not support '${key}'.` };
    }
  }
  const types = [node.type].flat().filter((t): t is string => t !== undefined);
  for (const t of types) {
    if (typeof t !== "string" || !VALID_TYPES.has(t)) {
      return { pointer, message: `Unsupported input type '${String(t)}'.` };
    }
  }
  if (node.enum !== undefined && (!Array.isArray(node.enum) || !isFiniteJson(node.enum))) {
    return { pointer, message: "Input enum numbers must be finite; JSON has no Infinity or NaN." };
  }
  if (node.const !== undefined && !isFiniteJson(node.const)) {
    return { pointer, message: "Input const numbers must be finite; JSON has no Infinity or NaN." };
  }
  for (const key of ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"] as const) {
    if (
      node[key] !== undefined &&
      (typeof node[key] !== "number" || !Number.isSafeInteger(node[key]) || node[key]! < 0)
    ) {
      return { pointer, message: `${key} must be a non-negative safe integer.` };
    }
  }
  const maxBytes = node["x-mantle-maxBytes"];
  if (maxBytes !== undefined && (typeof maxBytes !== "number" || !Number.isSafeInteger(maxBytes) || maxBytes < 1)) {
    return { pointer, message: "x-mantle-maxBytes must be a positive safe integer." };
  }
  for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const) {
    if (node[key] !== undefined && (typeof node[key] !== "number" || !Number.isFinite(node[key]))) {
      return { pointer, message: `${key} must be a finite number.` };
    }
  }
  if (
    node.multipleOf !== undefined &&
    (typeof node.multipleOf !== "number" || !Number.isFinite(node.multipleOf) || node.multipleOf <= 0)
  ) {
    return { pointer, message: "multipleOf must be a positive finite number." };
  }
  if (node.pattern !== undefined) {
    if (typeof node.pattern !== "string")
      return { pointer, message: "Input pattern is not a valid regular expression." };
    try {
      new RegExp(node.pattern);
    } catch {
      return { pointer, message: "Input pattern is not a valid regular expression." };
    }
  }
  if (node.format !== undefined && !["email", "uri", "date", "date-time"].includes(String(node.format))) {
    return { pointer, message: `Generated input validation does not support format '${String(node.format)}'.` };
  }
  if (
    node.required !== undefined &&
    (!Array.isArray(node.required) || !node.required.every(k => typeof k === "string"))
  ) {
    return { pointer, message: "required must be an array of property names." };
  }
  if (node.properties !== undefined && !isPlainObject(node.properties)) {
    return { pointer, message: "properties must be a JSON Schema object." };
  }
  const declared = (names: unknown): names is string[] =>
    Array.isArray(names) &&
    names.length > 0 &&
    names.every(name => typeof name === "string" && Object.hasOwn(node.properties ?? {}, name));
  if (node.dependentRequired !== undefined) {
    if (
      !isPlainObject(node.dependentRequired) ||
      !declared(Object.keys(node.dependentRequired)) ||
      !Object.values(node.dependentRequired).every(declared)
    ) {
      return { pointer, message: "dependentRequired maps declared properties to lists of declared properties." };
    }
  }
  if (node.anyOf !== undefined) {
    if (
      !Array.isArray(node.anyOf) ||
      !node.anyOf.length ||
      !node.anyOf.every(branch => hasExactKeys(branch, "required") && declared((branch as JsonSchema).required))
    ) {
      return {
        pointer,
        message: "anyOf is supported only as branches of exactly { required: [declared properties] }.",
      };
    }
  }
  if (node.if !== undefined || node.then !== undefined || node.else !== undefined) {
    const cond = node.if as JsonSchema | undefined;
    const [key] = hasExactKeys(cond, "properties required") ? Object.keys(cond!.properties ?? {}) : [];
    const val = key === undefined ? undefined : cond!.properties?.[key];
    if (
      key === undefined ||
      !hasExactKeys(cond!.properties, key) ||
      !hasExactKeys(val, "const") ||
      !(
        ["string", "boolean"].includes(typeof val!.const) ||
        (typeof val!.const === "number" && Number.isFinite(val!.const)) ||
        val!.const === null
      ) ||
      JSON.stringify(cond!.required) !== JSON.stringify([key]) ||
      !declared([key])
    ) {
      return {
        pointer,
        message:
          "if is supported only as exactly { properties: { <field>: { const: <scalar> } }, required: [<field>] }.",
      };
    }
    if (
      (node.then === undefined && node.else === undefined) ||
      [node.then, node.else].some(
        branch =>
          branch !== undefined && !(hasExactKeys(branch, "required") && declared((branch as JsonSchema).required)),
      )
    ) {
      return {
        pointer,
        message: "then and else are supported only as exactly { required: [declared properties] } after an if.",
      };
    }
  }
  return undefined;
}

/** Walk every reachable node of `root` (matching `usecase/validation.ts`) so malformed optional branches fail at link time. */
function validateSchemaTree(root: JsonSchema): ScheduleInputError | undefined {
  const visited = new Set<JsonSchema>();
  const walk = (node: JsonSchema, pointer: string, depth: number): ScheduleInputError | undefined => {
    if (depth > 100) return { pointer, message: "Input nesting exceeds 100 levels." };
    if (visited.has(node)) return undefined;
    visited.add(node);
    const err = checkSchemaShape(node, pointer);
    if (err) return err;
    if (node.$ref !== undefined) {
      const target = lookupLocalRef(root, node.$ref);
      if (!target) return { pointer, message: "Input ref must be a valid local JSON pointer." };
      const refErr = walk(target, pointer, depth + 1);
      if (refErr) return refErr;
    }
    if (isPlainObject(node.properties)) {
      for (const [key, child] of Object.entries(node.properties)) {
        if (!isPlainObject(child)) {
          return {
            pointer: `${pointer}/${escapeJsonPointerSegment(key)}`,
            message: "Property schema must be an object.",
          };
        }
        const childErr = walk(child as JsonSchema, `${pointer}/${escapeJsonPointerSegment(key)}`, depth + 1);
        if (childErr) return childErr;
      }
    }
    if (node.items !== undefined && !Array.isArray(node.items)) {
      if (!isPlainObject(node.items)) return { pointer, message: "items must be a JSON Schema object." };
      const itemsErr = walk(node.items as JsonSchema, pointer, depth + 1);
      if (itemsErr) return itemsErr;
    }
    if (node.additionalProperties !== undefined && typeof node.additionalProperties !== "boolean") {
      if (!isPlainObject(node.additionalProperties)) {
        return { pointer, message: "additionalProperties must be a boolean or JSON Schema object." };
      }
      const addErr = walk(node.additionalProperties as JsonSchema, pointer, depth + 1);
      if (addErr) return addErr;
    }
    if (node.propertyNames !== undefined) {
      if (!isPlainObject(node.propertyNames)) {
        return { pointer, message: "propertyNames must be a JSON Schema object." };
      }
      const { not, ...keySchema } = node.propertyNames;
      if (
        not !== undefined &&
        (!isPlainObject(not) || !Array.isArray(not.enum) || !not.enum.every(v => typeof v === "string"))
      ) {
        return { pointer, message: "propertyNames.not must be { enum: string[] }." };
      }
      if (Object.keys(keySchema).length) {
        const keyErr = walk(keySchema as JsonSchema, pointer, depth + 1);
        if (keyErr) return keyErr;
      }
    }
    return undefined;
  };
  return walk(root, "/spec/target/input", 0);
}

/** Validate a static schedule input object against a Procedure's `spec.input` JSON Schema. */
export function validateProcedureScheduleInput(
  schema: JsonSchema | undefined,
  raw: Readonly<Record<string, unknown>>,
): ScheduleInputError | undefined {
  const root: JsonSchema = schema ?? { type: "object", additionalProperties: false };
  const treeErr = validateSchemaTree(root);
  if (treeErr) return treeErr;
  const checkNode = (
    node: JsonSchema,
    value: unknown,
    pointer: string,
    depth: number,
  ): ScheduleInputError | undefined => {
    if (depth > 100) return { pointer, message: "Input nesting exceeds 100 levels." };
    if (node.nullable && value === null) return undefined;
    if (node.$ref !== undefined) {
      const target = lookupLocalRef(root, node.$ref);
      if (!target) return { pointer, message: "Input ref must be a valid local JSON pointer." };
      const err = checkNode(target, value, pointer, depth + 1);
      if (err) return err;
    }
    const types = [node.type].flat().filter((t): t is string => !!t);
    if (types.length && !types.some(t => matchesType(value, t))) {
      return { pointer, message: `Expected ${types.join(" or ")}.` };
    }
    if (typeof value === "string") {
      if (node.enum === undefined && node.const === undefined && BAD_TEXT_RE.test(value)) {
        return { pointer, message: "Expected text without NUL or an unpaired surrogate." };
      }
      const len = [...value].length;
      if (node.minLength !== undefined && len < node.minLength) {
        return { pointer, message: "Value violates minLength." };
      }
      if (node.maxLength !== undefined && len > node.maxLength) {
        return { pointer, message: "Value violates maxLength." };
      }
      const maxBytes = node["x-mantle-maxBytes"];
      if (maxBytes !== undefined && utf8Bytes(value) > maxBytes) {
        return { pointer, message: "Value violates x-mantle-maxBytes." };
      }
      if (node.pattern !== undefined && !new RegExp(node.pattern).test(value)) {
        return { pointer, message: "String does not match pattern." };
      }
      if (node.format) {
        if (node.format === "email") {
          if (!EMAIL_RE.test(value)) {
            return {
              pointer,
              message: "Expected an email with one @, non-empty local and domain parts, and no whitespace.",
            };
          }
        } else if (node.format === "uri") {
          let url: URL | undefined;
          try {
            url = new URL(value);
          } catch {}
          if (url?.protocol !== "http:" && url?.protocol !== "https:") {
            return { pointer, message: "Expected an absolute http or https URL." };
          }
        } else if (node.format === "date" || node.format === "date-time") {
          try {
            if (node.format === "date") encodeDate(value);
            else encodeTimestamptz(value);
          } catch {
            return { pointer, message: `Expected a valid ${node.format}.` };
          }
        }
      }
    }
    if (node.enum !== undefined && !node.enum.some(option => jsonEqual(value, option))) {
      return { pointer, message: "Value is not in enum." };
    }
    if (node.const !== undefined && !jsonEqual(value, node.const)) {
      return { pointer, message: "Value violates const." };
    }
    if (typeof value === "number") {
      if (node.minimum !== undefined && value < node.minimum) return { pointer, message: "Value violates minimum." };
      if (node.maximum !== undefined && value > node.maximum) return { pointer, message: "Value violates maximum." };
      if (typeof node.exclusiveMinimum === "number" && value <= node.exclusiveMinimum) {
        return { pointer, message: "Value violates exclusiveMinimum." };
      }
      if (typeof node.exclusiveMaximum === "number" && value >= node.exclusiveMaximum) {
        return { pointer, message: "Value violates exclusiveMaximum." };
      }
      if (
        typeof node.multipleOf === "number" &&
        !(Math.abs(value / node.multipleOf - Math.round(value / node.multipleOf)) < 1e-9)
      ) {
        return { pointer, message: "Number violates multipleOf." };
      }
    }
    if (Array.isArray(value)) {
      if (node.minItems !== undefined && value.length < node.minItems) {
        return { pointer, message: "Value violates minItems." };
      }
      if (node.maxItems !== undefined && value.length > node.maxItems) {
        return { pointer, message: "Value violates maxItems." };
      }
      if (node.items && !Array.isArray(node.items)) {
        for (let i = 0; i < value.length; i++) {
          const err = checkNode(node.items, value[i], `${pointer}/${i}`, depth + 1);
          if (err) return err;
        }
      }
    }
    if (isPlainObject(value)) {
      const keys = Object.keys(value);
      if (node.minProperties !== undefined && keys.length < node.minProperties) {
        return { pointer, message: "Object violates minProperties." };
      }
      if (node.maxProperties !== undefined && keys.length > node.maxProperties) {
        return { pointer, message: "Object violates maxProperties." };
      }
      if (node.propertyNames) {
        const { not, ...keySchema } = node.propertyNames;
        for (const key of keys) {
          const keyPtr = `${pointer}/${escapeJsonPointerSegment(key)}`;
          if (not?.enum?.includes(key)) return { pointer: keyPtr, message: "Property name is forbidden." };
          if (Object.keys(keySchema).length) {
            const err = checkNode(keySchema, key, keyPtr, depth + 1);
            if (err) return err;
          }
        }
      }
      for (const req of node.required ?? []) {
        if (!Object.hasOwn(value, req)) {
          return { pointer: `${pointer}/${escapeJsonPointerSegment(req)}`, message: "Required field is missing." };
        }
      }
      const props = node.properties ?? {};
      for (const [k, childSchema] of Object.entries(props)) {
        if (Object.hasOwn(value, k)) {
          const err = checkNode(childSchema, value[k], `${pointer}/${escapeJsonPointerSegment(k)}`, depth + 1);
          if (err) return err;
        }
      }
      if (node.additionalProperties === false || isPlainObject(node.additionalProperties)) {
        for (const k of keys) {
          if (Object.hasOwn(props, k)) continue;
          const childPtr = `${pointer}/${escapeJsonPointerSegment(k)}`;
          if (node.additionalProperties === false) return { pointer: childPtr, message: "Unknown field." };
          const err = checkNode(node.additionalProperties as JsonSchema, value[k], childPtr, depth + 1);
          if (err) return err;
        }
      }
      if (node.dependentRequired) {
        for (const [key, reqNames] of Object.entries(node.dependentRequired)) {
          if (Object.hasOwn(value, key)) {
            for (const req of reqNames) {
              if (!Object.hasOwn(value, req)) {
                return {
                  pointer: `${pointer}/${escapeJsonPointerSegment(req)}`,
                  message: `'${req}' is required when '${key}' is present.`,
                };
              }
            }
          }
        }
      }
      if (Array.isArray(node.anyOf)) {
        const branches = (node.anyOf as ReadonlyArray<{ required: readonly string[] }>).map(b => b.required);
        if (!branches.some(names => names.every(n => Object.hasOwn(value, n)))) {
          return { pointer, message: "Input does not satisfy anyOf required branches." };
        }
      }
      if (isPlainObject(node.if)) {
        const condProps = node.if["properties"] as Record<string, { const: unknown }>;
        const condKey = Object.keys(condProps)[0]!;
        const condConst = condProps[condKey]!.const;
        const met = Object.hasOwn(value, condKey) && value[condKey] === condConst;
        const activeBranch = (met ? node.then : node.else) as { required?: readonly string[] } | undefined;
        for (const req of activeBranch?.required ?? []) {
          if (!Object.hasOwn(value, req)) {
            return {
              pointer: `${pointer}/${escapeJsonPointerSegment(req)}`,
              message: `'${req}' is required by conditional input rule.`,
            };
          }
        }
      }
    }
    return undefined;
  };
  return checkNode(root, raw, "/spec/target/input", 0);
}
