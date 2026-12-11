/**
 * Compile-time validation of static `Trigger.spec.target.input` for scheduled Triggers (ADR-0049).
 * Mirrors `usecase/validation.ts` semantics 1:1 (verified by parity tests).
 */
import { encodeDate, encodeTimestamptz } from "../../../../kernel/scalars.js";
import { bytes, equal } from "../../../../kernel/validation.js";
import { JSON_SCHEMA_KEYWORDS, type JsonSchema } from "../model/ManifestGrammar.js";
import { escapeJsonPointerSegment } from "./ManifestFieldChecks.js";
import { lookupLocalRef } from "./RootRefChain.js";

const SUPPORTED_KEYWORDS = new Set<string>(JSON_SCHEMA_KEYWORDS);
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/u;
const BAD_TEXT_RE = /\0|\p{Cs}/u;

export interface ScheduleInputError {
  readonly pointer: string;
  readonly message: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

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
export function validateSweepScheduleInput(
  raw: Readonly<Record<string, unknown>>,
): ScheduleInputError | undefined {
  for (const key of Object.keys(raw)) {
    const ptr = `/spec/target/input/${escapeJsonPointerSegment(key)}`;
    if (key === "cursor") {
      return {
        pointer: ptr,
        message: "Scheduled TTL sweep cannot set a static 'cursor'; each tick sweeps one bounded batch from the beginning.",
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

/** Validate a static schedule input object against a Procedure's `spec.input` JSON Schema. */
export function validateProcedureScheduleInput(
  schema: JsonSchema | undefined,
  raw: Readonly<Record<string, unknown>>,
): ScheduleInputError | undefined {
  const root: JsonSchema = schema ?? { type: "object", additionalProperties: false };
  const checkNode = (node: JsonSchema, value: unknown, pointer: string, depth: number): ScheduleInputError | undefined => {
    if (depth > 100) return { pointer, message: "Input nesting exceeds 100 levels." };
    for (const key of Object.keys(node)) {
      if (!SUPPORTED_KEYWORDS.has(key)) {
        return { pointer, message: `Generated input validation does not support '${key}'.` };
      }
    }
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
      if (maxBytes !== undefined && bytes(value) > maxBytes) {
        return { pointer, message: "Value violates x-mantle-maxBytes." };
      }
      if (node.pattern !== undefined) {
        let re: RegExp;
        try {
          re = new RegExp(node.pattern);
        } catch {
          return { pointer, message: "Input pattern is not a valid regular expression." };
        }
        if (!re.test(value)) return { pointer, message: "String does not match pattern." };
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
        } else {
          return { pointer, message: `Generated input validation does not support format '${node.format}'.` };
        }
      }
    }
    if (node.enum !== undefined && !node.enum.some(option => equal(value, option))) {
      return { pointer, message: "Value is not in enum." };
    }
    if (node.const !== undefined && !equal(value, node.const)) {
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
        node.multipleOf > 0 &&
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
        const branches = (node.anyOf as ReadonlyArray<{ required?: readonly string[] }>).map(b => b.required ?? []);
        if (branches.length && !branches.some(names => names.every(n => Object.hasOwn(value, n)))) {
          return { pointer, message: "Input does not satisfy anyOf required branches." };
        }
      }
      if (isPlainObject(node.if)) {
        const condProps = isPlainObject(node.if["properties"])
          ? (node.if["properties"] as Record<string, { const?: unknown }>)
          : {};
        const condKey = Object.keys(condProps)[0];
        const condConst = condKey !== undefined ? condProps[condKey]?.const : undefined;
        const met = condKey !== undefined && Object.hasOwn(value, condKey) && value[condKey] === condConst;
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
