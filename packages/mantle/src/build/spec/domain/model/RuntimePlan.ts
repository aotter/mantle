/**
 * The sealed plan (ADR-0032 decision 5, ADR-0034): what the CLI compiles from the manifests and Core executes.
 * Every SQL source is already IR here, so no Worker parses SQL. Pure types and constants.
 */
import type {
  AuthorizationRequirements,
  DbTriggerEvent,
  HandlerStep,
  HttpViewSource,
  JsonSchema,
  LocalizedText,
  ProcedureMcpAnnotations,
  ProcedureTarget,
  SchemaErasure,
  TriggerSource,
} from "./ManifestGrammar.js";
import type { SqlLock, SqlNode, SqlPlan, SqlTransitionCheck } from "./SqlIr.js";
import type { UserScope, UserFieldSpec } from "./UserFields.js";

/** A Schema as storage and Store see it. Keys of `fields` and `names` are lower case: SQL folds unquoted identifiers. */
export interface PlanSchema {
  readonly userScopes?: readonly UserScope[];
  /** The name as declared: the key of `schemas` is lower case. */
  readonly name: string;
  readonly title?: LocalizedText;
  readonly description?: LocalizedText;
  /** Admin-only presentation, opaque to Core. */
  readonly uiSchema?: Readonly<Record<string, unknown>>;
  readonly localized?: boolean;
  readonly scope?: string;
  readonly ttl?: string;
  readonly ttlSeconds?: number;
  readonly publishing?: boolean;
  /** `spec.publishing.liveEdits` (#1822): a caller's generic patch may edit a non-draft row in place. */
  readonly liveEdits?: true;
  /** column -> Mantle type: text integer real bool json timestamptz date numeric(p,s) geo */
  readonly fields: Readonly<Record<string, string>>;
  /** lower-cased column -> the name the JSON Schema declares */
  readonly names: Readonly<Record<string, string>>;
  /** The Schema's JSON Schema: Store validates the values of a write against it. */
  readonly schema: JsonSchema;
  /** Boolean expressions over the row's own columns, as IR. */
  readonly checks?: readonly SqlNode[];
  /** `spec.lock` (#1822): each `when` as IR, its subqueries reading stored rows. A caller's update or delete gets `AND NOT (when)`. */
  readonly locks?: readonly SqlLock[];
  /** `spec.transitionChecks` (ADR-0048): named BEFORE UPDATE transition guards over OLD.* and NEW.*, omitted when empty. */
  readonly transitionChecks?: readonly SqlTransitionCheck[];
  /** A translation publishes only once the parent entry that shares `on` is published (ADR-0010). Names as declared. */
  readonly translates?: { readonly parent: string; readonly on: string };
  readonly search?: readonly string[];
  readonly singleton?: boolean;
  readonly unique?: readonly (readonly string[])[];
  readonly indexes?: readonly (readonly string[])[];
}

/** A term of a restrict clause: `owner = auth.uid()`, `column IN auth.user(field)` or, in an OR-clause, a boolean `auth.user(field)` (#2188). */
export type RestrictTerm = { readonly owner: string } | UserScope | { readonly field: string };
/**
 * A target's extra row terms per Schema (`restrict`): AND-ed onto that Schema's scope, never dropped by `{ all: true }`.
 * `owner` and `terms` are the single-term clauses; each `or` entry is a clause of two or more terms of which one must hold
 * (ADR-0046, #2105). Every reader of the conjunction reads `or` too.
 */
export type PlanRestrict = Readonly<
  Record<
    string,
    {
      readonly owner?: string;
      readonly terms: readonly UserScope[];
      readonly or?: readonly (readonly RestrictTerm[])[];
    }
  >
>;
export interface PlanView extends SqlPlan {
  readonly restrict?: PlanRestrict;
  readonly title?: LocalizedText;
  readonly description?: LocalizedText;
  readonly uiSchema?: Readonly<Record<string, unknown>>;
  /** input property -> Mantle type */
  readonly inputs: Readonly<Record<string, string>>;
  readonly input?: JsonSchema;
  /** The SQL as authored, which Admin shows; the IR (`stmts`) is what runs. */
  readonly source: string;
  readonly surface: "public" | "admin" | "internal";
  readonly requires?: AuthorizationRequirements;
  /** `spec.cache.sharedMaxAge`: REST lets a shared cache keep an anonymous read this many seconds. Only an unguarded public View has it. */
  readonly sharedMaxAge?: number;
  /** Output name -> the Schema field it reads unchanged (`SELECT t.f`, `t.f AS f`, `*`, `created_at`) or a `sum`/`min`/`max` of it; the Store decodes these as `select` does. */
  readonly columns?: Readonly<Record<string, { readonly schema: string; readonly field: string }>>;
}

export interface PlanProcedure {
  readonly db?: "native";
  readonly restrict?: PlanRestrict;
  readonly trustedOnly?: true;
  readonly title?: LocalizedText;
  readonly description?: LocalizedText;
  readonly uiSchema?: Readonly<Record<string, unknown>>;
  readonly input: JsonSchema;
  readonly output: JsonSchema;
  /** input property -> Mantle type, for an inline `sql` handler */
  readonly inputs: Readonly<Record<string, string>>;
  readonly requires?: AuthorizationRequirements;
  /** Expose a native Admin operation independently of MCP Triggers. Absent is false; an explicit `false` says so on purpose. */
  readonly admin?: boolean;
  readonly target?: ProcedureTarget;
  readonly mcp?: ProcedureMcpAnnotations;
  /** An inline handler carries its SQL (`source`: as authored, or its `steps` joined), which Admin shows; the IR is what runs.
   *  `steps` is the authored form when the handler was written as steps (#1874): statement i is step i. */
  readonly handler:
    | { readonly ref: string }
    | { readonly sql: SqlPlan; readonly source: string; readonly steps?: readonly HandlerStep[] };
}

export type PlanTrigger =
  | { readonly source: TriggerSource; readonly procedure: string }
  | { readonly source: HttpViewSource; readonly view: string };

/** A compiled database-event Trigger (ADR-0048: AFTER -> single INSERT into another operational Schema). */
export interface PlanDbTrigger {
  readonly on: {
    /** Source Schema name as declared (key in `plan.schemas` is lower case). */
    readonly schema: string;
    readonly events: readonly DbTriggerEvent[];
    /** Lower-case physical storage column names, present only when authored `on.of` was set. */
    readonly of?: readonly string[];
  };
  /** Optional statically boolean IR over OLD/NEW columns; FALSE or NULL skips the trigger. */
  readonly when?: SqlNode;
  /** Authored `when` SQL text for Developer Console inspection (never exposed by `describe`). */
  readonly whenSource?: string;
  readonly insert: {
    /** Target Schema name as declared (key in `plan.schemas` is lower case). */
    readonly schema: string;
    /** Target columns (lower-case physical storage names) and compiled scalar value IRs. */
    readonly values: readonly { readonly column: string; readonly expr: SqlNode; readonly source: string }[];
  };
}

/** A statement as the dialect printed it at `mantle generate` (ADR-0044). Binds are Core's BindSpec as JSON. */
export interface LoweredStatement {
  readonly sql: string;
  readonly binds: readonly { readonly k: string; readonly [key: string]: unknown }[];
  readonly kind: "read" | "row" | "set";
  readonly schema?: string;
  readonly verb?: "insert" | "update" | "delete";
  /** A set op whose step says `onNoRows: conflict`: writing no row is CONFLICT (#1874). Omitted otherwise. */
  readonly onNoRows?: "conflict";
  /** The authored step's `name` (#1974): its row conflict carries it as `fields.step`. Omitted otherwise. */
  readonly step?: string;
  /** The policy AST has a RETURNING clause. */
  readonly returns?: true;
  /** A write's table, lower case (D1's unique-conflict op mapping). */
  readonly target?: string;
  /** A row write a Schema lock guards: the read that tells a lock from the row conflict (#1822). */
  readonly probe?: { readonly sql: string; readonly binds: LoweredStatement["binds"] };
}

/** A paged statement of a View under one request shape, printed. The page size is a bind (`limit`), so one statement serves every page size. */
export interface LoweredPage {
  readonly sql: string;
  /** Where each extra bind comes from on a request, after the View's own binds: a cursor key, the search pattern, an equality value or the page size + 1. */
  readonly sources: readonly (
    | { readonly cursor: number }
    | { readonly search: true }
    | { readonly eq: number }
    | { readonly limit: true }
  )[];
  readonly flat?: true;
  readonly names: readonly string[];
  readonly nkeys: number;
}

export interface LoweredView extends LoweredStatement {
  /** The length of the policy AST's sort clause. */
  readonly nkeys: number;
  /** By Core's page shape key (`pageShape`): no cursor, and a cursor whose every key is non-null. */
  readonly paged: Readonly<Record<string, LoweredPage>>;
}

export type LoweredMode = "caller" | "public" | "trusted";

/** What `mantle generate` printed for the plan's dialect (ADR-0044): text, bind recipes and paging metadata, never ASTs. */
export interface PlanLowered {
  /** The dialect's name and version: a runtime on another uses none of it. */
  readonly dialect: { readonly name: string; readonly version: string };
  readonly views: Readonly<Record<string, Readonly<Partial<Record<LoweredMode, LoweredView>>>>>;
  readonly procedures: Readonly<
    Record<string, Readonly<Partial<Record<"caller" | "trusted", readonly LoweredStatement[]>>>>
  >;
}

/** A scheduled Trigger (ADR-0049), compiled separately from transport `plan.triggers`. */
export interface PlanSchedule {
  /** Normalized 5-field UTC POSIX cron expression (0 = Sunday .. 6 = Saturday). */
  readonly cron: string;
  /** Target Procedure name (declared Procedure or `<schema>.sweepExpired`). */
  readonly procedure: string;
  /** Static JSON input supplied by the manifest (omitted when not authored; defaults to `{}` at runtime). */
  readonly input?: Readonly<Record<string, unknown>>;
  /** True when `procedure` resolves to a generated TTL `<schema>.sweepExpired` Procedure. */
  readonly sweep?: true;
}

export interface RuntimePlan {
  readonly access?: {
    readonly userFields: Readonly<Record<string, UserFieldSpec>>;
    readonly warnings: readonly string[];
    /** Declared `UserField` descriptions, for `describe` only: outside `userFields`, so no target hash or runtime option carries them. */
    readonly descriptions?: Readonly<Record<string, LocalizedText>>;
  };
  /** The dialect the SQL was compiled for (ADR-0035 decision 5); boot refuses a storage of another. */
  readonly dialect: { readonly name: string; readonly version: string };
  readonly schemas: Readonly<Record<string, PlanSchema>>;
  readonly views: Readonly<Record<string, PlanView>>;
  readonly procedures: Readonly<Record<string, PlanProcedure>>;
  readonly triggers: Readonly<Record<string, PlanTrigger>>;
  /** Database-event Triggers (ADR-0048: AFTER -> INSERT), omitted when none are declared. */
  readonly dbTriggers?: Readonly<Record<string, PlanDbTrigger>>;
  /** Scheduled Triggers (ADR-0049), omitted when none are declared. */
  readonly schedules?: Readonly<Record<string, PlanSchedule>>;
  /**
   * `Schema.spec.erasure` by Schema key (ADR-0051), omitted when no Schema declares it. Beside `schemas`, not in them, so
   * declaring it changes no target hash.
   */
  readonly erasure?: Readonly<Record<string, PlanErasure>>;
  /** Optional, and ignored by a runtime it does not match (ADR-0044). */
  readonly lowered?: PlanLowered;
}

/** A Schema's erasure, as declared. */
export type PlanErasure = SchemaErasure;

/** System-column type metadata for View output lineage. */
export const NATIVE_OUTPUT_TYPES: Readonly<Record<string, string>> = {
  version: "integer",
  created_at: "timestamptz",
  updated_at: "timestamptz",
};
