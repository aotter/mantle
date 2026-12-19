/** Trigger.spec: transport branch (http / mcp), schedule branch (ADR-0049), and database-event branch (ADR-0048). */
import { normalizePosixCron } from "../../../../kernel/cron.js";
import { DB_TRIGGER_EVENTS, type TriggerManifest } from "../model/ManifestGrammar.js";
import { RESERVED_DB_TRIGGER_TARGET_COLUMNS } from "./DbTriggerChecks.js";
import {
  ManifestParseError,
  V01_HTTP_METHODS,
  V01_MCP_TRIGGER_SURFACES,
  V01_TRIGGER_SOURCE_KINDS,
  escapeJsonPointerSegment,
  rejectUnknownKeys,
} from "./ManifestFieldChecks.js";

/** A View Trigger (ADR-0047) reads; it is served on GET only. */
const VIEW_TRIGGER_METHODS: ReadonlySet<string> = new Set(["GET"]);
const DB_EVENTS_SET: ReadonlySet<string> = new Set(DB_TRIGGER_EVENTS);

function validateHttpSource(source: Record<string, unknown>, idx: number, methods: ReadonlySet<string>): void {
  rejectUnknownKeys(source, ["kind", "method", "path"], idx, "/spec/source");
  const method = source["method"];
  if (typeof method !== "string" || !methods.has(method)) {
    throw new ManifestParseError(
      `Trigger.spec.source.method must be one of ${[...methods].join(", ")} (v0.1); got ${JSON.stringify(method)}`,
      idx,
      "/spec/source/method",
    );
  }
  const path = source["path"];
  if (typeof path !== "string" || path.length === 0 || !path.startsWith("/")) {
    throw new ManifestParseError(
      "Trigger.spec.source.path is required (non-empty string starting with '/')",
      idx,
      "/spec/source/path",
    );
  }
}

function validateMcpSource(source: Record<string, unknown>, idx: number): void {
  rejectUnknownKeys(source, ["kind", "surface"], idx, "/spec/source");
  const surface = source["surface"];
  if (typeof surface !== "string" || !V01_MCP_TRIGGER_SURFACES.has(surface)) {
    throw new ManifestParseError(
      `Trigger.spec.source.surface must be one of ${[...V01_MCP_TRIGGER_SURFACES].join(", ")}; got ${JSON.stringify(surface)}`,
      idx,
      "/spec/source/surface",
    );
  }
}

function validateScheduleSource(source: Record<string, unknown>, idx: number): void {
  rejectUnknownKeys(source, ["kind", "cron"], idx, "/spec/source");
  const cron = source["cron"];
  if (typeof cron !== "string" || !cron.trim()) {
    throw new ManifestParseError(
      "Trigger.spec.source.cron is required (5-field UTC POSIX cron string)",
      idx,
      "/spec/source/cron",
    );
  }
  try {
    normalizePosixCron(cron);
  } catch (error) {
    throw new ManifestParseError((error as Error).message, idx, "/spec/source/cron");
  }
}

function validateStaticJsonValue(value: unknown, idx: number, pointer: string, depth = 0): void {
  if (depth > 100) {
    throw new ManifestParseError("Trigger.spec.target.input nesting exceeds 100 levels", idx, pointer);
  }
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ManifestParseError("Trigger.spec.target.input numbers must be finite JSON numbers", idx, pointer);
    }
    return;
  }
  if (typeof value === "string") {
    if (/\0|\p{Cs}/u.test(value)) {
      throw new ManifestParseError(
        "Trigger.spec.target.input strings cannot contain NUL or unpaired Unicode surrogates",
        idx,
        pointer,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      validateStaticJsonValue(value[i], idx, `${pointer}/${i}`, depth + 1);
    }
    return;
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new ManifestParseError("Trigger.spec.target.input must contain plain JSON values only", idx, pointer);
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/\0|\p{Cs}/u.test(k)) {
        throw new ManifestParseError(
          "Trigger.spec.target.input keys cannot contain NUL or unpaired Unicode surrogates",
          idx,
          `${pointer}/${escapeJsonPointerSegment(k)}`,
        );
      }
      validateStaticJsonValue(v, idx, `${pointer}/${escapeJsonPointerSegment(k)}`, depth + 1);
    }
    return;
  }
  throw new ManifestParseError("Trigger.spec.target.input must contain plain JSON values only", idx, pointer);
}

function validateDbTriggerSpec(s: Record<string, unknown>, idx: number): void {
  rejectUnknownKeys(s, ["on", "when", "insert"], idx, "/spec");
  const failDb = (message: string, pointer: string) => {
    throw new ManifestParseError(`Trigger.spec${message}`, idx, pointer, "TRIGGER_DB_INVALID");
  };
  const on = s["on"];
  if (!on || typeof on !== "object" || Array.isArray(on)) {
    failDb(".on must be a mapping { schema, events, of? }", "/spec/on");
  }
  const onObj = on as Record<string, unknown>;
  rejectUnknownKeys(onObj, ["schema", "events", "of"], idx, "/spec/on");
  if (typeof onObj["schema"] !== "string" || !onObj["schema"].trim()) {
    failDb(".on.schema is required (non-empty string)", "/spec/on/schema");
  }
  const events = onObj["events"];
  if (
    !Array.isArray(events) ||
    !events.length ||
    events.some(ev => typeof ev !== "string" || !DB_EVENTS_SET.has(ev)) ||
    new Set(events).size !== events.length
  ) {
    failDb(
      `.on.events must be a non-empty list of distinct events from ${DB_TRIGGER_EVENTS.join(", ")}`,
      "/spec/on/events",
    );
  }
  if (onObj["of"] !== undefined) {
    const of = onObj["of"];
    if (!Array.isArray(of) || !of.length || of.some(c => typeof c !== "string" || !c.trim())) {
      failDb(".on.of must be a non-empty list of column names", "/spec/on/of");
    }
    const evList = events as string[];
    if (evList.length !== 1 || evList[0] !== "update") {
      failDb(".on.of is only permitted when on.events is [update]", "/spec/on/of");
    }
    const seenCols = new Set<string>();
    for (const col of of as string[]) {
      const folded = col.toLowerCase();
      if (folded === "_rid") failDb(".on.of cannot reference internal column '_rid'", "/spec/on/of");
      if (seenCols.has(folded)) failDb(`.on.of lists column '${col}' more than once`, "/spec/on/of");
      seenCols.add(folded);
    }
  }
  if (s["when"] !== undefined && (typeof s["when"] !== "string" || !s["when"].trim())) {
    failDb(".when must be a non-empty SQL boolean expression", "/spec/when");
  }
  const ins = s["insert"];
  if (!ins || typeof ins !== "object" || Array.isArray(ins)) {
    failDb(".insert must be a mapping { schema, values }", "/spec/insert");
  }
  const insObj = ins as Record<string, unknown>;
  rejectUnknownKeys(insObj, ["schema", "values"], idx, "/spec/insert");
  if (typeof insObj["schema"] !== "string" || !insObj["schema"].trim()) {
    failDb(".insert.schema is required (non-empty string)", "/spec/insert/schema");
  }
  const values = insObj["values"];
  if (!values || typeof values !== "object" || Array.isArray(values) || !Object.keys(values).length) {
    failDb(".insert.values must be a non-empty mapping of column -> SQL expression", "/spec/insert/values");
  }
  const seenKeys = new Set<string>();
  for (const [key, val] of Object.entries(values as Record<string, unknown>)) {
    const ptr = `/spec/insert/values/${escapeJsonPointerSegment(key)}`;
    const folded = key.toLowerCase();
    if (RESERVED_DB_TRIGGER_TARGET_COLUMNS.has(folded)) {
      failDb(`.insert.values must not supply reserved native column '${key}' (the compiler supplies it)`, ptr);
    }
    if (seenKeys.has(folded)) {
      throw new ManifestParseError(
        `Trigger.spec.insert.values declares '${key}' more than once (case-insensitive collision)`,
        idx,
        ptr,
        "TRIGGER_DB_VALUE_INVALID",
      );
    }
    seenKeys.add(folded);
    if (typeof val !== "string" || !val.trim()) {
      throw new ManifestParseError(
        `Trigger.spec.insert.values.${key} must be a non-empty SQL expression string`,
        idx,
        ptr,
        "TRIGGER_DB_VALUE_INVALID",
      );
    }
  }
}

/** Former source kinds, each refused with what to write instead. */
const REMOVED_SOURCE_KINDS: Readonly<Record<string, string>> = {
  lifecycle: `Before/after lifecycle hooks are unsupported. For a row written with each change declare a database-event Trigger (mantle help trigger, "Database-event Triggers"); put other side effects in a ref handler.`,
};

export function validateTriggerSpec(m: TriggerManifest, idx: number): TriggerManifest {
  const s = m.spec as unknown as Record<string, unknown>;
  const hasTransport = Object.hasOwn(s, "source") || Object.hasOwn(s, "target");
  const hasDb = Object.hasOwn(s, "on") || Object.hasOwn(s, "when") || Object.hasOwn(s, "insert");
  if (hasTransport && hasDb) {
    throw new ManifestParseError(
      "Trigger.spec cannot combine transport keys ('source'/'target') with database-event keys ('on'/'when'/'insert').",
      idx,
      "/spec",
    );
  }
  if (hasDb) {
    validateDbTriggerSpec(s, idx);
    return m;
  }
  if (!hasTransport) {
    rejectUnknownKeys(s, ["source", "target", "on", "when", "insert"], idx, "/spec");
    throw new ManifestParseError(
      "Trigger.spec must declare either transport keys ('source' and 'target') or database-event keys ('on' and 'insert').",
      idx,
      "/spec",
    );
  }
  rejectUnknownKeys(s, ["source", "target"], idx, "/spec");
  const source = s["source"] as Record<string, unknown> | undefined;
  if (!source) {
    throw new ManifestParseError("Trigger.spec.source is required", idx, "/spec/source");
  }
  const sourceKind = source["kind"];
  if (typeof sourceKind !== "string") {
    throw new ManifestParseError(
      `Trigger.spec.source.kind is required (one of ${[...V01_TRIGGER_SOURCE_KINDS].join(", ")})`,
      idx,
      "/spec/source/kind",
    );
  }
  if (Object.hasOwn(REMOVED_SOURCE_KINDS, sourceKind)) {
    throw new ManifestParseError(
      `Trigger.spec.source.kind '${sourceKind}' is not accepted (one of ${[...V01_TRIGGER_SOURCE_KINDS].join(", ")}). ${REMOVED_SOURCE_KINDS[sourceKind]}`,
      idx,
      "/spec/source/kind",
    );
  }
  if (!V01_TRIGGER_SOURCE_KINDS.has(sourceKind)) {
    throw new ManifestParseError(
      `Trigger.spec.source.kind must be one of ${[...V01_TRIGGER_SOURCE_KINDS].join(", ")}; got '${sourceKind}'`,
      idx,
      "/spec/source/kind",
    );
  }
  const target = s["target"] as Record<string, unknown> | undefined;
  const targetsView = typeof target === "object" && target !== null && Object.hasOwn(target, "view");
  // The target's shape is checked before the source, so a doubled or invalid target is reported as such on any source.
  if (targetsView) {
    const view = target!["view"];
    if (Object.hasOwn(target!, "procedure") || typeof view !== "string" || view.length === 0) {
      throw new ManifestParseError(
        "Trigger.spec.target must declare exactly one of 'procedure' or 'view' as a string.",
        idx,
        "/spec/target",
      );
    }
  }
  if (targetsView && (sourceKind !== "http" || source["method"] !== "GET")) {
    throw new ManifestParseError(
      "A Trigger targeting a View must use source { kind: http, method: GET }.",
      idx,
      "/spec/source",
    );
  }
  if (sourceKind === "http") validateHttpSource(source, idx, targetsView ? VIEW_TRIGGER_METHODS : V01_HTTP_METHODS);
  else if (sourceKind === "mcp") validateMcpSource(source, idx);
  else validateScheduleSource(source, idx);
  if (
    !targetsView &&
    (!target ||
      typeof target !== "object" ||
      Array.isArray(target) ||
      typeof target["procedure"] !== "string" ||
      target["procedure"].length === 0)
  ) {
    throw new ManifestParseError("Trigger.spec.target.procedure is required (string)", idx, "/spec/target/procedure");
  }
  if (sourceKind === "schedule") {
    rejectUnknownKeys(target!, ["procedure", "input"], idx, "/spec/target");
    if (Object.hasOwn(target!, "input")) {
      const input = target!["input"];
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new ManifestParseError(
          "Trigger.spec.target.input must be a JSON object when present",
          idx,
          "/spec/target/input",
        );
      }
      validateStaticJsonValue(input, idx, "/spec/target/input");
    }
  } else {
    rejectUnknownKeys(target!, ["procedure", "view"], idx, "/spec/target");
  }
  return m;
}
