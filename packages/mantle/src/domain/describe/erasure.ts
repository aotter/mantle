/** The account-erasure plan (ADR-0051): one ordered entry per Schema, hashed so a host can pin it. */
import type { RuntimePlan } from "../../build/compiler.js";
import { resolveMantleRef } from "../../build/spec/domain/model/ManifestGrammar.js";
import { columnOf, sharedScopes } from "../../build/spec/domain/service/SqlRowPolicy.js";
import { hash } from "./target-hash.js";

/** A followed reference: `field` of this Schema holds `column` of a row of `schema`, in the same partition. */
export interface ErasureEdge {
  readonly field: string;
  readonly schema: string;
  readonly column: string;
  /** Scope columns both Schemas partition by the same user field, [parent, child]; omitted when none. */
  readonly partition?: readonly (readonly [parent: string, child: string])[];
}
/** An ignored reference: published like a followed one, so retargeting it changes `planHash` (#2316). */
export interface ErasureIgnoredEdge extends ErasureEdge {
  readonly reason: string;
}
export interface ErasurePlanSchema {
  readonly schema: string;
  readonly action: "delete" | "detach" | "retain";
  /** The columns that hold the subject: the scope owner column, if any, and `author_id`. */
  readonly columns: readonly string[];
  readonly anonymize?: readonly string[];
  readonly reason?: string;
  /** Rows pointing at a row the plan deletes get `action` too. */
  readonly follow?: readonly ErasureEdge[];
  /** References into deleted Schemas that do not decide erasure, each with its reason. */
  readonly ignore?: readonly ErasureIgnoredEdge[];
}
export interface ErasurePlan {
  readonly contract: 1;
  readonly planHash: string;
  readonly schemas: readonly ErasurePlanSchema[];
}

/** Each reference of a delete or detach Schema into a Schema erasure deletes that neither `follow` nor `ignore` names. */
function uncovered(plan: RuntimePlan): [schema: string, field: string, target: string][] {
  return Object.entries(plan.erasure ?? {}).flatMap(([key, e]) => {
    const s = plan.schemas[key]!;
    if (e.action === "retain") return [];
    return Object.entries(s.schema.properties ?? {}).flatMap(([field, property]) => {
      const target = resolveMantleRef(property)?.schema,
        column = columnOf(s, field);
      return target &&
        plan.erasure?.[target.toLowerCase()]?.action === "delete" &&
        !e.follow?.includes(column) &&
        !(e.ignore && Object.hasOwn(e.ignore, column))
        ? [[s.name, field, target] as [string, string, string]]
        : [];
    });
  });
}

/** Undefined until every Schema declares `erasure` and covers its references: an upgrade never authorizes deletion by itself. */
export async function erasurePlan(plan: RuntimePlan): Promise<ErasurePlan | undefined> {
  const keys = Object.keys(plan.schemas).sort();
  if (keys.some(key => !plan.erasure?.[key]) || uncovered(plan).length) return undefined;
  const schemas = keys.map((key): ErasurePlanSchema => {
    const s = plan.schemas[key]!,
      { action, anonymize, reason, follow, ignore } = plan.erasure![key]!;
    const edge = (field: string): ErasureEdge => {
      const ref = resolveMantleRef(s.schema.properties?.[s.names[field] ?? field])!,
        parent = plan.schemas[ref.schema.toLowerCase()]!,
        // sorted, so reordering equivalent scope terms keeps the hash
        partition = sharedScopes(parent, s).sort((x, y) => (x.join("\0") < y.join("\0") ? -1 : 1));
      return {
        field,
        schema: parent.name,
        column: columnOf(parent, ref.field),
        ...(partition.length ? { partition } : {}),
      };
    };
    return {
      schema: s.name,
      action,
      columns: [...(s.scope ? [s.scope] : []), "author_id"],
      ...(anonymize ? { anonymize } : {}),
      ...(reason ? { reason } : {}),
      ...(follow ? { follow: [...follow].sort().map(edge) } : {}),
      ...(ignore
        ? {
            ignore: Object.keys(ignore)
              .sort()
              .map(field => ({ ...edge(field), reason: ignore[field]! })),
          }
        : {}),
    };
  });
  return { contract: 1, planHash: await hash({ contract: 1, schemas }), schemas };
}

/** Generate's warnings: one naming every Schema without `erasure`, each with the action it would suggest, and one per
 *  uncovered reference. */
export function erasureWarnings(plan: RuntimePlan): string[] {
  const suggest = (key: string): string => {
    const s = plan.schemas[key]!,
      parent = s.translates?.parent.toLowerCase();
    if (s.scope) return "delete";
    // a translation of an entry erasure deletes goes with it
    if (parent && plan.schemas[parent])
      return (plan.erasure?.[parent]?.action ?? suggest(parent)) === "delete" ? "delete" : "detach";
    return "detach";
  };
  const missing = Object.keys(plan.schemas)
    .filter(key => !plan.erasure?.[key])
    .map(key => `${plan.schemas[key]!.name} (${suggest(key)})`);
  return [
    ...(missing.length
      ? [
          `The app cannot erase an account until every Schema declares erasure (ADR-0051). Without erasure, with the suggested action: ${missing.join(", ")}. Add erasure: { action: <action> } to each, or { action: retain, reason: "..." }.`,
        ]
      : []),
    ...uncovered(plan).map(
      ([schema, field, target]) =>
        `The app cannot erase an account until '${schema}.${field}' declares what erasure does to it (ADR-0051): it references '${target}', whose erasure is delete. Add it to ${schema}'s erasure follow (rows pointing at a deleted row get ${schema}'s action) or ignore: { ${field}: "<reason>" } (the link does not decide erasure).`,
    ),
  ];
}
