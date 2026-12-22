/**
 * K8s-style manifest envelope, scoped to the cms group of the mantle universe.
 *
 *   apiVersion: cms.mantle.aotter.net/v2
 *   kind: <Kind>
 *   metadata: { name }
 *   spec: { ... kind-specific ... }
 *
 * Sibling group `analytics.mantle.aotter.net/v1` lives in the parallel mantle (OLAP)
 * project and is parsed there — the two systems share lineage and mantle.ai
 * domain but not parsers.
 *
 * The parser rejects keys and enum values outside this shipped grammar.
 * Future syntax is added only with its implementation.
 */

export const API_VERSION = "cms.mantle.aotter.net/v2" as const;
export type ApiVersion = typeof API_VERSION;

/** Media-shaped `x-mcp-hint` values — the subset marking a field as
 *  holding a media asset URL. */
export type MediaMcpHint = "media" | "media-image" | "media-video" | "media-file";

export function isMediaMcpHint(value: unknown): value is MediaMcpHint {
  return value === "media" || value === "media-image" || value === "media-video" || value === "media-file";
}

/** Loose JSON Schema shape — we don't constrain it at the type level.
 *  Manifest authoring stays JSON Schema; runtime validators translate
 *  to zod (Workers-CSP-safe). Cross-collection refs use the custom
 *  keyword `x-mantle-ref: <collectionName>` on string-typed fields holding
 *  foreign-key IDs; `x-mcp-hint` is a widget-intent hint. The grammar
 *  accepts strings; the conventional values agents and admin
 *  widgets understand are `markdown`, `html`, `richtext`, `code`,
 *  `media`, `media-image`, `media-video`, `media-file`, `money-minor`,
 *  `timestamp-ms`, `quantity`, and `idempotency-key`. */
export type JsonSchema = {
  readonly $defs?: Readonly<Record<string, JsonSchema>>;
  readonly $ref?: string;
  readonly oneOf?: readonly JsonSchema[];
  readonly const?: unknown;
  readonly type?: string | readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema;
  readonly enum?: readonly unknown[];
  readonly format?: string;
  readonly pattern?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  /** Custom: the most UTF-8 bytes a string input may encode to (`maxLength` counts code points). */
  readonly "x-mantle-maxBytes"?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly nullable?: boolean;
  /** Standard JSON Schema annotation. At the root of a Schema manifest,
   *  Mantle keeps generic Admin and Admin MCP authoring read-only while
   *  allowing trusted Procedure handlers to maintain the projection. */
  readonly readOnly?: boolean;
  readonly default?: unknown;
  readonly additionalProperties?: boolean | JsonSchema;
  readonly minProperties?: number;
  readonly maxProperties?: number;
  readonly propertyNames?: {
    readonly pattern?: string;
    readonly maxLength?: number;
    readonly not?: { readonly enum: readonly string[] };
  };
  /** Standard JSON Schema keyword: help text for this property, shown
   *  under the admin-UI form field (`entry-edit-view.tsx`) and the
   *  row-operation dialog's bound-field label fallback
   *  (`row-operations.tsx`). Accepts a plain string OR the same
   *  `LocalizedText` locale-map shape used by `Schema.spec.description`
   *  (#453, mirroring the property `title` keyword's #443 shape) —
   *  admin-ui resolves it client-side with `resolveLocalizedText`. `en`
   *  can stay the dev/OpenAPI-doc string while `zh-TW` etc. carry
   *  operator-readable copy. Optional; absent renders no help text
   *  (unchanged v0.1 behavior). */
  readonly description?: LocalizedText;
  /** Standard JSON Schema keyword (#443): a human-facing label for this
   *  property, for admin-UI form labels / list column headers /
   *  operation form labels. Accepts a plain string OR the same
   *  `LocalizedText` locale-map shape used by `Schema.spec.title` —
   *  admin-ui resolves it client-side with `resolveLocalizedText`, same
   *  as any other `LocalizedText` field. Optional; absent means the
   *  consumer humanizes the property name instead (unchanged v0.1
   *  behavior). */
  readonly title?: LocalizedText;
  /** Custom: cross-collection reference. The string form names the target
   *  Schema and means the value is that entry's `id`; the object form also
   *  names the target field (ADR-0029). */
  readonly "x-mantle-ref"?: string | MantleRefTarget;
  /** Custom: hint for MCP tool / agent prompt context. */
  readonly "x-mcp-hint"?: string;
  readonly [key: string]: unknown;
};

export const MANTLE_REF_KEYWORD = "x-mantle-ref" as const;

/**
 * A property's string options: its `enum`, or a `oneOf` whose every branch is a string `const` (the standard way to give each
 * option a `title`). Undefined when the property is neither.
 */
export function enumOptions(
  property: JsonSchema | undefined,
): { readonly value: string; readonly title?: LocalizedText }[] | undefined {
  if (property?.enum?.length && property.enum.every(v => typeof v === "string"))
    return property.enum.map(value => ({ value: value as string }));
  const branches = property?.oneOf;
  if (!branches?.length || !branches.every(b => typeof b.const === "string")) return undefined;
  return branches.map(b => ({ value: b.const as string, ...(b.title !== undefined ? { title: b.title } : {}) }));
}

/** Object form of `x-mantle-ref`: which Schema the value points at, and
 *  which of its fields holds the value (`id` or a single-field unique
 *  index). */
export interface MantleRefTarget {
  readonly schema: string;
  readonly field: string;
}

/** Normalize either `x-mantle-ref` form, or `null` when the property carries
 *  none (or a malformed value, which graph validation reports). */
export function resolveMantleRef(property: unknown): MantleRefTarget | null {
  if (typeof property !== "object" || property === null) return null;
  const ref = (property as Record<string, unknown>)[MANTLE_REF_KEYWORD];
  if (typeof ref === "string") return ref.length > 0 ? { schema: ref, field: "id" } : null;
  if (typeof ref !== "object" || ref === null || Array.isArray(ref)) return null;
  const { schema, field } = ref as Record<string, unknown>;
  return typeof schema === "string" && schema.length > 0 && typeof field === "string" && field.length > 0
    ? { schema, field }
    : null;
}
export const MCP_HINT_KEYWORD = "x-mcp-hint" as const;
/** A 0.1.x Schema-property keyword; 0.2.0 refuses it (Schema.spec.scope and a Procedure's SQL replace it). */
export const MANTLE_BIND_KEYWORD = "x-mantle-bind" as const;

/**
 * A human-facing label/blurb that is either a plain string (single
 * language, the v0.1 shape) or a map of locale code → string (e.g.
 * `{ en: "Products", "zh-TW": "商品" }`) so one manifest can serve a
 * multi-language admin UI. `Schema.spec.title`/`.description`,
 * `Procedure.spec.title`/`.description`, and `View.spec.title`/`.description`
 * use this shape; consumers resolve it to a single displayable string
 * with `resolveLocalizedText`.
 */
export type LocalizedText = string | Readonly<Record<string, string>>;

/**
 * Resolve a `LocalizedText` value to a single displayable string for
 * `preferred` (typically the viewer's chosen admin language), falling
 * back to `canonical` (the site's canonical locale) and finally to the
 * record's first own-enumerable entry (insertion order). A plain
 * string is returned as-is — even an empty string, since only
 * `null`/`undefined` map to `null` here; shape validation (rejecting
 * empty strings) is the parser's job, not this resolver's. `null` /
 * `undefined` input (the field was never set) resolves to `null`, and
 * an empty record (structurally invalid, but resolved defensively)
 * also resolves to `null` since there is nothing to fall back to.
 */
export function resolveLocalizedText(
  value: LocalizedText | null | undefined,
  preferred: string,
  canonical?: string | null,
): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  if (Object.prototype.hasOwnProperty.call(value, preferred)) {
    return value[preferred]!;
  }
  if (canonical && Object.prototype.hasOwnProperty.call(value, canonical)) {
    return value[canonical]!;
  }
  const firstKey = Object.keys(value)[0];
  return firstKey !== undefined ? value[firstKey]! : null;
}

/**
 * Four declarative atoms. Each maps 1-to-1 to a Postgres primitive — see
 * ADR-0001 / `docs/handbook/concepts/four-atoms.md` for the mapping. `Procedure`
 * is the only kind with a code seam (handler ref to consumer's TS file).
 * `UserField` declares one caller field and no relation (ADR-0046, 2026-12-01 amendment).
 */
export type ManifestKind = "Schema" | "View" | "Procedure" | "Trigger" | "UserField";

export interface ManifestMetadata {
  /** Resource identifier, e.g. `posts`. Required. Globally unique within
   *  `(kind, deployment)`. */
  readonly name: string;
}

interface ManifestEnvelope<K extends ManifestKind, S> {
  readonly apiVersion: ApiVersion;
  readonly kind: K;
  readonly metadata: ManifestMetadata;
  readonly spec: S;
}

/* ─── Schema ─── */

export type SchemaManifest = ManifestEnvelope<"Schema", SchemaManifestSpec>;

export interface SchemaManifestSpec {
  /** Human-readable label for the admin UI. Required at v0.1.x —
   *  the SPA renders this in the sidebar and elsewhere instead of
   *  the bare `metadata.name`. Either a plain string, or a
   *  `LocalizedText` map of locale → string (e.g.
   *  `{ en: "Products", "zh-TW": "商品" }`) so one manifest can serve a
   *  multi-language admin UI — the SPA resolves it client-side via
   *  `resolveLocalizedText`. AI authors MUST populate it in the user's
   *  primary language (the install-time chosen locale) at minimum,
   *  since end-admin users may not even read English. See ADR-0010 and
   *  the authoring contract § Schema authoring. */
  readonly title: LocalizedText;
  /** Same string-or-locale-map shape as `title`. Optional. */
  readonly description?: LocalizedText;
  /** JSON Schema Draft 2020-12 describing per-entry data. May carry the
   *  property extensions `x-mantle-ref` and `x-mcp-hint`. */
  readonly schema: JsonSchema;
  /** Admin-only presentation. Closed Schema roots: `fields`, `list`,
   *  `nav`. Optional. */
  readonly uiSchema?: Record<string, unknown>;
  /** Boolean SQL expressions over this Schema's own columns, enforced by triggers on every insert and update
   *  (ADR-0034). No subqueries. Example: `stock >= 0`. */
  readonly checks?: readonly string[];
  /** At most one row in this table, across all callers. */
  readonly singleton?: boolean;
  /** Composite unique-index declarations, e.g. `[[slug, locale]]`. */
  readonly uniqueIndexes?: ReadonlyArray<ReadonlyArray<string>>;
  /** Ordered composite non-unique indexes over top-level scalar fields. */
  readonly indexes?: ReadonlyArray<ReadonlyArray<string>>;
  /** Top-level string fields included in Admin/MCP free-text search.
   *  Entry id is always searched; absent or empty means id-only. This is
   *  intentionally independent from `indexes`: substring LIKE queries do
   *  not benefit from ordinary B-tree indexes. */
  readonly searchableFields?: readonly string[];
  /** Whether entries in this collection carry a per-row locale. Default
   *  `false`. When `true`, `data.locale` MUST be present and ∈ site
   *  `locales`; when `false`, `data.locale` MUST be absent. See
   *  ADR-0010. Mutually constrained with `translates`. */
  readonly localized?: boolean;
  /** Parent/child translation pattern: this Schema is the translatable
   *  companion to a non-localized parent Schema, joined by a shared
   *  field. Requires explicit `localized: true` and at least one
   *  locale-specific field besides `locale` and the join field. See ADR-0010. */
  readonly translates?: TranslatesBinding;
  /** Content-workflow mode. Default `'publishing'` (draft → published →
   *  archived, no approval queue). `'operational'` marks record
   *  Schemas (orders, inventory snapshots, audit rows) that are written
   *  by Procedures rather than authored: entries are live on creation,
   *  editable in place, and have no publish/unpublish transitions — the
   *  admin hides the content-lifecycle chrome for them. */
  readonly lifecycle?: LifecycleMode;
  /** `lifecycle: publishing` options (#1822). `liveEdits: true` lets a caller's generic patch edit a published row in place (an
   *  archived one stays draft-only); a published row must still pass `publish`'s checks. Default: generic patches edit drafts only. */
  readonly publishing?: { readonly liveEdits?: boolean };
  /** Logical expiry policy. Physical removal requires an explicit sweep. */
  readonly ttl?: { readonly field: string; readonly expireAfterSeconds: number };
  /** The Schema's row template (ADR-0046 amendment): AND-joined `column = auth.uid()` /
   *  `column IN auth.user('field')` terms, enforced on every read and write of the Schema. */
  readonly scope?: string;
  /** Data-state invariants (#1822): while a lock's `when` holds for the existing row, a caller's update or delete of it is
   *  refused, whatever the caller's role. Only a trusted (system) write bypasses it. */
  readonly lock?: readonly SchemaLock[];
  /** Named BEFORE UPDATE transition checks comparing OLD.* and NEW.* (ADR-0048). Enforced in the database on every UPDATE. */
  readonly transitionChecks?: readonly SchemaTransitionCheck[];
  /** What erasing a subject (an account) does to this Schema's rows (ADR-0051). An app supports erasure only when every
   *  Schema declares it. */
  readonly erasure?: SchemaErasure;
}

export const ERASURE_ACTIONS = ["delete", "detach", "retain"] as const;
/** `delete`: rows the subject owns (scope owner column), else rows it authored. `detach`: `author_id` and the `anonymize`
 *  fields become NULL. `retain`: rows stay; `reason` says why, and describe reports it. `follow`: `x-mantle-ref` fields; a
 *  row pointing at a row the plan deletes gets `action` too. `ignore`: `x-mantle-ref` fields into deleted Schemas whose
 *  link does not decide erasure, each with its reason. */
export interface SchemaErasure {
  readonly action: (typeof ERASURE_ACTIONS)[number];
  readonly anonymize?: readonly string[];
  readonly reason?: string;
  readonly follow?: readonly string[];
  readonly ignore?: Readonly<Record<string, string>>;
}

export interface SchemaTransitionCheck {
  /** Unique within the Schema (case-insensitive); matches /^[A-Za-z][A-Za-z0-9_-]*$/, must not start with _mantle. */
  readonly name: string;
  /** Statically boolean SQL expression over OLD.<col> and NEW.<col>. Must evaluate to TRUE (FALSE or NULL fails). */
  readonly when: string;
  /** Human-readable explanation for docs and inspection. */
  readonly message: string;
}

export const LOCK_VERBS = ["update", "delete"] as const;
export type LockVerb = (typeof LOCK_VERBS)[number];
export interface SchemaLock {
  /** Unique within the Schema; named by the `kind: "lock"` conflict. */
  readonly name: string;
  readonly on: readonly LockVerb[];
  /** A SQL boolean over the existing row: its columns, comparisons, AND/OR/NOT, IS [NOT] NULL and [NOT] EXISTS over declared
   *  Schemas. True (or NULL) means locked. */
  readonly when: string;
  /** Static text the refusal carries. */
  readonly message: string;
}

export interface TranslatesBinding {
  /** Name of the parent Schema this translation table joins to. Must
   *  resolve to a declared Schema; the parent itself MUST NOT be
   *  `localized: true` (it carries the non-translatable facts). */
  readonly parent: string;
  /** Field present in both parent's and this Schema's
   *  `spec.schema.properties` and used as the join key. Conventionally
   *  `slug` for content, but any stable identifier works. */
  readonly on: string;
}

export type LifecycleMode = "publishing" | "operational";

/* ─── View ─── */

export type ViewManifest = ManifestEnvelope<"View", ViewManifestSpec>;

export interface ViewCachePolicy {
  /** Maximum shared-cache staleness for anonymous REST reads, in seconds. */
  readonly sharedMaxAge: number;
}

export const VIEW_SURFACES = ["public", "admin", "internal"] as const;
export type ViewSurface = (typeof VIEW_SURFACES)[number];

export interface ViewManifestSpec {
  /** Human-readable label for the admin UI's report sidebar / report
   *  page (#443). Same string-or-locale-map `LocalizedText` shape as
   *  `Schema.spec.title`. Optional — Views didn't carry a title before
   *  v0.1.x; when absent the admin UI falls back to a Title-Cased
   *  rendering of `metadata.name`, exactly as before this field
   *  existed. */
  readonly title?: LocalizedText;
  /** What the View answers, for agents and people choosing a query
   *  (ADR-0029). Projected into the View's MCP tool description; absent
   *  keeps the generated "Query <surface> View '<name>'." text. */
  readonly description?: LocalizedText;
  /** Admin's list for a `surface: admin` View: `uiSchema.list.columns`, and
   *  `searchFields` / `filterFields`, which Store compiles to `LIKE` and `=`
   *  conditions on the View's outputs for Admin's search box and filters
   *  (ADR-0032 decision 5). REST and MCP are unchanged. */
  readonly uiSchema?: Record<string, unknown>;
  /** One read-only `SELECT` over declared Schemas (ADR-0034). It reads the
   *  declared `input` as `input.<name>` and the caller as `auth.uid()` /
   *  `auth.role()`; the CLI compiles it to the plan's IR. */
  readonly sql: string;
  /** Adapter exposure policy.
   *  `"public"` auto-mounts at the public
   *  `GET /api/views/<name>` (v0.1 default; `requires` may still gate
   *  the call). When `"admin"` the View is
   *  NOT mounted on the public path — it mounts at
   *  `GET /admin/api/views/<name>` behind the admin gate and becomes
   *  the report-sidebar source. Guards data behind an admin session; use
   *  it for any View over sensitive rows. `"internal"` mounts on no
   *  adapter and is callable only through `runtime.store.as(ctx).view()`. */
  readonly surface: ViewSurface;
  /** Optional anonymous REST response-cache policy. Validation limits this
   *  to public Views that read no caller and no TTL or operational Schema. */
  readonly cache?: ViewCachePolicy;
  /** Auth gate. Identical shape to `ProcedureManifestSpec.requires.auth`.
   *  When absent the View is public — `ExecuteViewUseCase` skips the
   *  predicate check. When present, ALL predicates must hold; the
   *  runtime enforces with `evaluateAuthAll`. Closed predicate
   *  vocabulary: `ctx.user`, `ctx.admin`, `ctx.auth`, and
   *  `ctx.auth.scope`. */
  readonly requires?: AuthorizationRequirements;
  /** Extra row terms per Schema this target reads (ADR-0046): AND-ed onto that Schema's scope; never widens. */
  readonly restrict?: Readonly<Record<string, string>>;
  /** Caller-supplied parameters, read in `sql` as `input.<name>`. MUST be
   *  `type: "object"` with declared `properties`. `limit` and `cursor` are
   *  reserved: the runtime owns them for pagination. */
  readonly input?: JsonSchema;
}

/** Reserved query-string names on the View REST surface. A View `input` may
 *  not declare them (`VIEW_INPUT_RESERVED_NAME`). */
export const VIEW_INPUT_RESERVED = ["limit", "cursor"] as const;

/* ─── Procedure ─── */

export type ProcedureManifest = ManifestEnvelope<"Procedure", ProcedureManifestSpec>;

export interface ProcedureManifestSpec {
  /** Human-readable label for the admin UI's admin-operations surface
   *  (#430). Same string-or-locale-map `LocalizedText` shape as
   *  `Schema.spec.title`. Optional — Procedures didn't carry a title
   *  before v0.1.x; when absent the admin UI falls back to a
   *  Title-Cased rendering of `metadata.name`. */
  readonly title?: LocalizedText;
  /** Same string-or-locale-map shape as `title`. Optional. Surfaced by
   *  `GET /admin/api/operations` as the operation's `description`
   *  field (replaces the pre-#430 hack of reading
   *  `spec.input.description`). */
  readonly description?: LocalizedText;
  /** Authorization via `requires.auth.all`; static predicates are closed to
   *  `ctx.user`, `ctx.admin`, `ctx.auth`, and `ctx.auth.scope`. */
  readonly requires?: AuthorizationRequirements;
  /** Extra row terms per Schema this target reads (ADR-0046): AND-ed onto that Schema's scope; never widens. */
  readonly restrict?: Readonly<Record<string, string>>;
  /** JSON Schema for the request body. */
  readonly input: JsonSchema;
  /** Admin-only field widget choices. Does not affect input validation
   *  or the MCP tool schema. */
  readonly uiSchema?: Record<string, unknown>;
  /** JSON Schema for the response body. */
  readonly output: JsonSchema;
  /** Handler binding: `{ ref }` (consumer supplies a handler map) or
   *  `{ sql }` (write statements, compiled to the plan's IR; ADR-0034). */
  readonly handler: HandlerBinding;
  /** Ref handler native database capability. Omit for Store-only code (ADR-0045 amendment #2048). */
  readonly db?: "native";
  /** MCP tool annotations the author declares because Core cannot infer
   *  them for a `ref` handler (#972). They override the generated defaults
   *  (`procedureAnnotations`);
   *  An `x-mcp-hint: idempotency-key` input does not infer an
   *  `idempotentHint` annotation in 0.2. A `readOnlyHint: true` on a `sql`
   *  handler, which always writes, is rejected at validation. */
  readonly mcp?: ProcedureMcpAnnotations;
  /** The entity the handler mutates and whose version it locks
   *  (ADR-0029). Needed only for entity-bound interactions and automatic
   *  version binding. */
  readonly target?: ProcedureTarget;
}

export interface ProcedureTarget {
  /** Target Schema. */
  readonly schema: string;
  /** Required string input property carrying the target entry id. */
  readonly id: string;
  /** Number input property carrying the observed version, when locked. */
  readonly version?: string;
}
export const PROCEDURE_TARGET_KEYS = ["schema", "id", "version"] as const;

export interface ProcedureMcpAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly openWorldHint?: boolean;
}
export const PROCEDURE_MCP_ANNOTATION_KEYS = ["readOnlyHint", "destructiveHint", "openWorldHint"] as const;

export type HandlerBinding = HandlerRefBinding | HandlerSqlBinding;
export interface HandlerRefBinding {
  /** Opaque registration key (NOT a path). The consumer passes a matching
   *  key in the runtime/Worker `handlers` map. */
  readonly ref: string;
}

/** One or more write statements (`INSERT`, `UPDATE`, `DELETE`), applied as
 *  one batch. Reads `input.<name>`, `auth.uid()`, `auth.role()`, `now()`.
 *  Authored as `sql` (the program) or as `steps`, one statement each; the parser
 *  joins steps into `sql`, so everything that reads the program reads `sql`. */
export interface HandlerSqlBinding {
  readonly sql: string;
  /** Present when authored as `handler.steps` (ADR-0034 decision 4, #1874): statement i of the program is step i. */
  readonly steps?: readonly HandlerStep[];
}

/** One statement of a `steps` program. `onNoRows: conflict`: a set-op write that writes no row is
 *  `CONFLICT` kind "row" and the whole program rolls back. `name` (#1974): a row conflict of this step carries
 *  `fields.step`, which tells the caller which guard failed, so name a step only when that is not a secret. */
export interface HandlerStep {
  readonly sql: string;
  readonly onNoRows?: "conflict";
  readonly name?: string;
}
export const HANDLER_STEP_KEYS = ["sql", "onNoRows", "name"] as const;

/** The program `steps` compile as: the statements in order, each on its own lines. `lines[i]` is the 0-based line step i starts
 *  on, so a diagnostic in the program points back into its step. A step's own trailing `;` is dropped; after a step ending in a
 *  `--` comment the separator goes on the next line, where the comment cannot swallow it. */
export function stepProgram(steps: readonly HandlerStep[]): {
  readonly sql: string;
  readonly lines: readonly number[];
} {
  let sql = "";
  const lines: number[] = [];
  for (const [i, step] of steps.entries()) {
    lines.push(sql.split("\n").length - 1);
    const text = step.sql.trimEnd().replace(/;$/, "").trimEnd();
    sql += i === steps.length - 1 ? text : `${text}${/--[^\n]*$/.test(text) ? "\n;" : ";"}\n`;
  }
  return { sql, lines };
}

/** Closed predicate vocabulary. `ctx.user` and `ctx.auth` are bare
 *  strings; `ctx.admin` and `ctx.auth.scope` carry scalar data under
 *  literal object keys.
 */
export interface AuthorizationRequirements {
  readonly auth?: { readonly all: readonly AuthPredicate[] };
}

export type AuthPredicate = CtxUserPredicate | "ctx.admin" | CtxAuthPredicate | CtxAuthScopePredicate;
export type CtxUserPredicate = "ctx.user";
/** Requires any verified credential normalized into HandlerContext.auth. */
export type CtxAuthPredicate = "ctx.auth";
/** Requires one opaque, consumer-owned scope. Repeat under `all` for
 *  multiple required scopes. */
export interface CtxAuthScopePredicate {
  readonly "ctx.auth.scope": string;
}

/* ─── Trigger ─── */

export type TriggerManifest = ManifestEnvelope<"Trigger", TriggerManifestSpec>;

export const DB_TRIGGER_EVENTS = ["insert", "update", "delete"] as const;
export type DbTriggerEvent = (typeof DB_TRIGGER_EVENTS)[number];

/** Database-event Trigger (ADR-0048): closed AFTER -> single INSERT into another declared operational Schema. */
export interface DbTriggerManifestSpec {
  readonly on: {
    readonly schema: string;
    readonly events: readonly DbTriggerEvent[];
    readonly of?: readonly string[];
  };
  /** Optional statically boolean SQL expression over OLD/NEW columns; FALSE or NULL skips the trigger. */
  readonly when?: string;
  readonly insert: {
    readonly schema: string;
    readonly values: Readonly<Record<string, string>>;
  };
}

/** A Procedure Trigger, a GET View Trigger (ADR-0047), a database-event Trigger (ADR-0048), or a scheduled Trigger (ADR-0049). */
export type TriggerManifestSpec =
  | {
      readonly source: TriggerSource;
      /** The Procedure invoked when this Trigger fires. */
      readonly target: { readonly procedure: string };
    }
  | {
      readonly source: HttpViewSource;
      /** The public View this GET route reads. */
      readonly target: { readonly view: string };
    }
  | ScheduleTriggerManifestSpec
  | DbTriggerManifestSpec;

export interface ScheduleTriggerSource {
  readonly kind: "schedule";
  /** 5-field UTC POSIX cron expression (0 = Sunday .. 6 = Saturday). */
  readonly cron: string;
}

export interface ScheduleTriggerManifestSpec {
  readonly source: ScheduleTriggerSource;
  /** The Procedure (or `<schema>.sweepExpired`) invoked on this schedule, with optional static JSON input. */
  readonly target: {
    readonly procedure: string;
    readonly input?: Readonly<Record<string, unknown>>;
  };
}

export function isDbTriggerSpec(spec: TriggerManifestSpec): spec is DbTriggerManifestSpec {
  return "on" in spec;
}

export function isScheduleTriggerSpec(spec: TriggerManifestSpec): spec is ScheduleTriggerManifestSpec {
  return !isDbTriggerSpec(spec) && spec.source.kind === "schedule";
}

/** Supported transport Trigger sources (`http` and `mcp`). */
export type TriggerSource = HttpTriggerSource | McpTriggerSource;

export interface HttpTriggerSource {
  readonly kind: "http";
  readonly method: HttpMethod;
  /** OpenAPI `{param}` syntax. Path params auto-bind to identically-named
   *  fields on the target Procedure's `input`. No optional segments. */
  readonly path: string;
}

/** The only source of a View Trigger: GET is never a Procedure method. */
export interface HttpViewSource {
  readonly kind: "http";
  readonly method: "GET";
  /** OpenAPI `{param}` syntax; each parameter names a scalar property of the View's `input`. */
  readonly path: string;
}

/** Surfaces an MCP-source Trigger can be bound to. `admin` ⇒
 *  `/mcp/admin` (bearer + role gate); `public` ⇒ `/mcp` (bearer only).
 *  The procedure's own `requires.auth` still gates the call —
 *  surface determines visibility in `tools/list`. */
export const MCP_TRIGGER_SURFACES = ["admin", "public"] as const;
export type McpTriggerSurface = (typeof MCP_TRIGGER_SURFACES)[number];

export interface McpTriggerSource {
  readonly kind: "mcp";
  /** Which MCP surface this Procedure is callable from. The
   *  Procedure's `requires.auth` continues to evaluate against the
   *  authenticated caller — surface only controls discovery. */
  readonly surface: McpTriggerSurface;
}

/** v0.1 HTTP methods that may carry a body. GET is intentionally absent
 *  — read endpoints are Views, not Procedures. */
export type HttpMethod = "POST" | "PUT" | "PATCH" | "DELETE";

/* ─── UserField ─── */

/** A user field the application reads in `authorize(target, caller)` though no `scope` or `restrict` names it. */
export type UserFieldManifest = ManifestEnvelope<"UserField", UserFieldManifestSpec>;

export interface UserFieldManifestSpec {
  readonly type: "string" | "integer" | "number" | "boolean";
  /** An array of values. Default false; a boolean is never multiple. */
  readonly multiple?: boolean;
  /** Every value the field may hold, of its `type`; not for a boolean. */
  readonly enum?: readonly (string | number)[];
  readonly description?: LocalizedText;
}

/* ─── Union ─── */

export type Manifest = SchemaManifest | ViewManifest | ProcedureManifest | TriggerManifest | UserFieldManifest;

/** Storage-row metadata columns reserved across every Schema. Used by
 *  the View SQL compiler (to project them as native columns rather
 *  than `json_extract`) and by the type emitter (to surface them on
 *  every Entry interface). Adding a new reserved column is a grammar
 *  revise — touch this constant + every consumer. */
export const RESERVED_ENTRY_COLUMNS = ["id", "status", "version", "createdAt", "updatedAt", "authorId"] as const;

/**
 * Reserved Procedure input wire names. `expectedVersion` is the observed
 * native `entry.version` at read time (not version+1). First-party Admin/SDK
 * bind and hide it; other callers supply it. Schema `spec.schema.properties`
 * must not collide — validate is fail-closed (`INVALID_MANIFEST_ENVELOPE`).
 * New reserved names need an ADR (ADR-0022).
 */
export const EXPECTED_VERSION_PROPERTY = "expectedVersion" as const;
/** Rules between an input object's fields: only View and Procedure input takes them, and AI tool catalogues advertise them as sentences. */
export const INPUT_RULE_KEYWORDS = [
  "dependentRequired",
  "anyOf",
  "if",
  "then",
  "else",
  "minProperties",
  "maxProperties",
  "propertyNames",
] as const;

/** JSON Schema keywords accepted by both manifest parsing and generated input validation. */
export const JSON_SCHEMA_KEYWORDS = [
  "$defs",
  "$ref",
  "$schema",
  "$id",
  "type",
  "nullable",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "format",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "x-mantle-maxBytes",
  "title",
  "description",
  "default",
  "readOnly",
  "writeOnly",
  "examples",
  "deprecated",
  "x-mantle-ref",
  "x-mcp-hint",
  ...INPUT_RULE_KEYWORDS,
] as const;

export const RESERVED_PROCEDURE_INPUT_NAMES = [EXPECTED_VERSION_PROPERTY] as const;
