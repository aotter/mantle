/** UserField: one caller field declared by name, its enum checked as the runtime checks values (ADR-0046, 2026-12-01). */
import { validUserFieldName } from "../../../../kernel/user-field-name.js";
import type { UserFieldManifest } from "../model/ManifestGrammar.js";
import { ManifestParseError, rejectUnknownKeys, validateLocalizedText } from "./ManifestFieldChecks.js";

const TYPES = ["string", "integer", "number", "boolean"];
// The values a caller may hold (kernel/user-caller.ts): integers, finite numbers, or strings of 1–256 UTF-8 bytes.
const valid: Record<string, (v: unknown) => boolean> = {
  integer: Number.isInteger,
  number: Number.isFinite,
  string: v =>
    typeof v === "string" &&
    (v as string & { isWellFormed(): boolean }).isWellFormed() &&
    !v.includes("\0") &&
    v.length > 0 &&
    new TextEncoder().encode(v).length <= 256,
};

export function validateUserFieldSpec(m: UserFieldManifest, idx: number): UserFieldManifest {
  const s = m.spec as unknown as Record<string, unknown>;
  rejectUnknownKeys(s, ["type", "multiple", "enum", "description"], idx, "/spec");
  if (!validUserFieldName(m.metadata.name))
    throw new ManifestParseError(
      `UserField metadata.name: invalid or reserved user field '${m.metadata.name}'`,
      idx,
      "/metadata/name",
    );
  const type = s["type"];
  if (typeof type !== "string" || !TYPES.includes(type))
    throw new ManifestParseError(
      `UserField.spec.type must be one of ${TYPES.join(", ")}; got ${JSON.stringify(type)}`,
      idx,
      "/spec/type",
    );
  if (s["multiple"] !== undefined && typeof s["multiple"] !== "boolean")
    throw new ManifestParseError("UserField.spec.multiple must be true or false", idx, "/spec/multiple");
  if (type === "boolean" && s["multiple"])
    throw new ManifestParseError("UserField.spec.multiple: a boolean field holds one value", idx, "/spec/multiple");
  const values = s["enum"];
  if (values !== undefined) {
    if (type === "boolean")
      throw new ManifestParseError(
        "UserField.spec.enum: a boolean field's values are true and false",
        idx,
        "/spec/enum",
      );
    if (
      !Array.isArray(values) ||
      !values.length ||
      new Set(values).size !== values.length ||
      !values.every(valid[type]!)
    )
      throw new ManifestParseError(
        `UserField.spec.enum must be a non-empty list of distinct ${type === "string" ? "strings of 1–256 UTF-8 bytes" : `${type} values`}`,
        idx,
        "/spec/enum",
      );
  }
  validateLocalizedText(s["description"], idx, "/spec/description", "UserField.spec.description", false);
  return m;
}
