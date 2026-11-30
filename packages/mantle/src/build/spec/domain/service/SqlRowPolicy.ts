/**
 * What a Schema's rows are, as data: who sees a row, and what a write adds to it. Core's policy rewriter renders these terms to
 * its AST, and a runtime that never compiles (a generated Store) renders them to its own SQL, so the rules are spelled once, here.
 */
import type { SqlNode, SqlSchemaDef } from "../model/SqlIr.js";
import type { UserScope } from "../model/UserFields.js";
import type { PlanRestrict, RuntimePlan } from "../model/RuntimePlan.js";
import { resolveMantleRef } from "../model/ManifestGrammar.js";

/** `caller` and `admin` hide publishing drafts from non-admin callers. */
export type RowMode = "caller" | "public" | "trusted" | "admin";
/** A value an engine binds. Inside a term a `const` is part of the rule (printed inline); in a write it is an input. */
export type RowValue =
  | { readonly k: "uid" | "admin" | "now" | "version" }
  | { readonly k: "cutoff"; readonly seconds: number }
  | { readonly k: "const"; readonly value: string }
  | {
      readonly k: "user";
      readonly field: string;
      readonly multiple: boolean;
      readonly type: "string" | "number";
      readonly scope?: true;
      /** A term of a restrict OR-clause (#2105): a missing or empty value binds an empty set, so the other terms decide. */
      readonly any?: true;
      /** A restrict term: printed twice like a scope term, its always-true form kept only for a host caller's
       *  `{ all: true }` behind a gateway that opted in (#2188). */
      readonly lift?: true;
    };
/** `eq`: `column = value`. `ttl`: `column IS NULL OR column > value`. `admin`: published, or the bound caller holds the admin layer. */
export type RowTerm =
  | readonly [column: string, op: "eq" | "ttl", value: RowValue]
  | readonly [column: string, op: "admin", value: RowValue, published: string]
  | readonly [column: string, op: "parent", value: RowValue, parent: RowParent]
  | readonly [column: string, op: "in", value: Extract<RowValue, { k: "user" }>];
/** A Schema lock (#1822), named: the write's WHERE gets `NOT (when)`, so a NULL `when` refuses it too (fails closed). */
export type LockTerm = readonly [lock: string, op: "lock", when: SqlNode];
/** One correlated parent row must satisfy every visibility term; admin previews may omit this requirement. */
export interface RowParent {
  readonly table: string;
  readonly terms: readonly RowTerm[];
  readonly scope?: readonly [parent: string, child: string];
  readonly admin?: true;
}
export type RowSchema = Pick<
  SqlSchemaDef,
  "scope" | "userScopes" | "ttl" | "ttlSeconds" | "publishing" | "translates" | "locks"
>;
/** Field scope and target restrictions protect these columns; owner scope is stamped separately by writePolicy. */
export function protectedColumns(s: RowSchema, restrict?: PlanRestrict[string]): string[] {
  return [
    ...(s.userScopes ?? []).map(u => u.column),
    ...(restrict?.owner ? [restrict.owner] : []),
    ...(restrict?.terms ?? []).map(u => u.column),
    ...(restrict?.or ?? []).flat().map(t => ("owner" in t ? t.owner : t.column)),
  ];
}
/** `swappable`: a Schema scope term, which `{ all: true }` drops at run time. A target's restrict term is never swappable;
 *  one that carries `lift` (#2188) only a host caller's `{ all: true }` behind a gateway that opted in lifts. */
export function userScopeTerm(
  scope: UserScope,
  swappable = false,
  any = false,
): Extract<RowTerm, readonly [string, "in", ...unknown[]]> {
  return [
    scope.column,
    "in",
    {
      k: "user" as const,
      field: scope.field,
      type: scope.type,
      multiple: true,
      ...(swappable ? { scope: true as const } : scope.lift ? { lift: true as const } : {}),
      ...(any ? { any: true as const } : {}),
    },
  ];
}
/**
 * The generation-time half of `gateway.allValues: "lift-restrict"` (ADR-0046 amendment, #2188): every restrict
 * `IN auth.user` term of every View and Procedure carries `lift`, so its generated SQL can drop it and describe reports
 * it. Without this, the runtime option has nothing to lift.
 */
export function liftRestrict(plan: RuntimePlan): RuntimePlan {
  const lift = (r: PlanRestrict): PlanRestrict =>
    Object.fromEntries(
      Object.entries(r).map(([schema, p]) => [
        schema,
        {
          ...p,
          terms: p.terms.map(t => ({ ...t, lift: true as const })),
          ...(p.or ? { or: p.or.map(c => c.map(t => ("owner" in t ? t : { ...t, lift: true as const }))) } : {}),
        },
      ]),
    );
  const each = <T extends { readonly restrict?: PlanRestrict }>(all: Readonly<Record<string, T>>) =>
    Object.fromEntries(
      Object.entries(all).map(([name, t]) => [name, t.restrict ? { ...t, restrict: lift(t.restrict) } : t]),
    );
  return {
    ...plan,
    gateway: { allValues: "lift-restrict" },
    views: each(plan.views),
    procedures: each(plan.procedures),
  };
}
/** A target's restrict on one Schema as row terms: its single terms, then one list per OR-clause (#2105). */
export function restrictTerms(r: PlanRestrict[string]): { all: RowTerm[]; any: RowTerm[][] } {
  return {
    all: [...(r.owner ? [[r.owner, "eq", { k: "uid" }] as const] : []), ...r.terms.map(u => userScopeTerm(u))],
    any: (r.or ?? []).map(clause =>
      clause.map(t => ("owner" in t ? ([t.owner, "eq", { k: "uid" }] as const) : userScopeTerm(t, false, true))),
    ),
  };
}
/**
 * An `x-mantle-ref` column whose target Schema is scoped (ADR-0034 §8). A caller's write of a non-null value must name a row
 * of `table` by `field` that the caller sees (`terms`, the target's caller rules) and that shares the child's value of every
 * scope column the two have in common (`same`: [target column, child column]). Trusted writes are not checked.
 */
export interface RowRef {
  readonly column: string;
  readonly table: string;
  readonly field: string;
  readonly same: readonly (readonly [parent: string, child: string])[];
  readonly terms: readonly RowTerm[];
}
export function refChecks(s: SqlSchemaDef, schemas: Readonly<Record<string, SqlSchemaDef>>): RowRef[] {
  return Object.entries(s.schema?.properties ?? {}).flatMap(([name, property]) => {
    const ref = resolveMantleRef(property),
      table = ref?.schema.toLowerCase(),
      t = table ? schemas[table] : undefined;
    if (!t || (!t.scope && !t.userScopes?.length)) return [];
    const column = (x: SqlSchemaDef, field: string) =>
      Object.keys(x.names ?? {}).find(c => x.names![c] === field) ?? field.toLowerCase();
    const same = (t.userScopes ?? []).flatMap(u =>
      (s.userScopes ?? []).filter(v => v.field === u.field).map(v => [u.column, v.column] as const),
    );
    return [
      {
        column: column(s, name),
        table: table!,
        field: column(t, ref!.field),
        same,
        terms: rowPolicy(t, "caller", schemas),
      },
    ];
  });
}
export interface RowWrite {
  /** An insert's columns the policy fills, in order. `newId` is a new entry id. */
  readonly fills: readonly (readonly [column: string, value: RowValue | "newId"])[];
  /** What an update (or an insert's ON CONFLICT update) sets beyond the author's columns. `bump` is `column + 1`. */
  readonly sets: readonly (readonly [column: string, value: RowValue | "bump"])[];
  /** The optimistic-concurrency term; it joins `rowPolicy` in the WHERE. */
  readonly lock?: RowTerm;
  /** The Schema's locks on this verb; every write but a trusted one carries them (#1822). */
  readonly locks: readonly LockTerm[];
}

const PUBLISHED = "published";
const NOW: RowValue = { k: "now" };
/** The rows a caller can see: its own (unless trusted), live (TTL) and, for a public caller of a publishing Schema, published. */
export function rowPolicy(s: RowSchema, mode: RowMode, schemas?: Readonly<Record<string, RowSchema>>): RowTerm[] {
  if (!["caller", "admin", "public", "trusted"].includes(mode)) throw new Error("An explicit row mode is required.");
  if (mode === "caller") mode = "admin";
  let parent: RowTerm[] = [];
  if (s.translates && (mode === "public" || mode === "admin")) {
    const table = s.translates.parent.toLowerCase(),
      schema = schemas?.[table];
    if (!schema) throw new Error(`Translation parent ${table} is unavailable to rowPolicy.`);
    parent = [
      [
        s.translates.on.toLowerCase(),
        "parent",
        { k: "admin" },
        {
          table,
          terms: rowPolicy(schema, schema.userScopes?.length && mode === "admin" ? "admin" : "public", schemas),
          ...(schema.scope && s.scope ? { scope: [schema.scope, s.scope] as const } : {}),
          ...(mode === "admin" && !schema.userScopes?.length ? { admin: true as const } : {}),
        },
      ],
    ];
  }

  return [
    ...(mode !== "trusted" && s.scope ? [[s.scope, "eq", { k: "uid" }] as const] : []),
    ...(s.ttl ? [[s.ttl, "ttl", { k: "cutoff", seconds: s.ttlSeconds! }] as const] : []),
    ...(s.publishing && (mode === "public" || mode === "admin")
      ? [
          mode === "public"
            ? (["status", "eq", { k: "const", value: PUBLISHED }] as const)
            : (["status", "admin", { k: "admin" }, PUBLISHED] as const),
        ]
      : []),
    ...parent,
    ...(mode !== "trusted" ? (s.userScopes ?? []).map(u => userScopeTerm(u, true)) : []),
  ];
}

/** What a write adds. `idGiven`: the insert names its id. `lock`: the update is checked against a version. `trusted`: a system write, which no Schema lock binds. */
export function writePolicy(
  s: RowSchema,
  kind: "insert" | "update" | "delete",
  o: { idGiven?: boolean; lock?: boolean; trusted?: boolean } = {},
): RowWrite {
  const lock = kind !== "insert" && o.lock ? (["version", "eq", { k: "version" }] as const) : undefined;
  const locks =
    kind === "insert" || o.trusted
      ? []
      : (s.locks ?? []).filter(l => l.on.includes(kind)).map(l => [l.name, "lock", l.when] as const);
  if (kind === "delete") return { fills: [], sets: [], lock, locks };
  const sets = [
    ["version", "bump"],
    ["updated_at", NOW],
  ] as const;
  if (kind === "update") return { fills: [], sets, lock, locks };
  const uid: RowValue = { k: "uid" };
  return {
    // a scoped Schema always gets a generated id: a caller-chosen id would collide with (and reveal) another owner's row
    fills: [
      ...(s.scope ? [[s.scope, uid] as const] : []),
      ["created_at", NOW],
      ["updated_at", NOW],
      ["author_id", uid],
      ...(o.idGiven && !s.scope && !s.userScopes?.length ? [] : [["id", "newId"] as const]),
    ],
    sets,
    locks,
  };
}
