/** Generated account erasure (ADR-0051): the plan runs only once every Schema declares `erasure`. */
import type { ErasureEdge, ErasurePlan, ErasurePlanSchema } from "../domain/describe/erasure.js";
import { quoteIdentifier } from "../build/compiler.js";
import type { ErasureBind } from "../kernel/erasure.js";
import type { Target } from "../domain/model.js";
import { databaseImport, driverModule, q } from "../domain/entry.js";
import { dialect as sqlite } from "../kernel/dialect/sqlite.js";
import { dialect as postgres } from "../kernel/dialect/postgres.js";

type Statement = [sql: string, binds: ErasureBind[]];

/** Generation bounds: D1's 100 KB per statement, and a nesting depth and comparison count well within SQLite's
 *  expression depth (1000). */
const STATEMENT_BYTES = 100_000,
  FOLLOW_DEPTH = 16,
  FOLLOW_TERMS = 300;
/** A plan whose statements would exceed the bounds; generate reports it. */
export class ErasureBoundError extends Error {}

/**
 * The claim statement, then per Schema its count and its delete and detach. No foreign keys exist between Schemas. A
 * Schema runs before every Schema it follows, which still holds the rows its predicate reads; ties keep plan order. Each
 * Schema counts in its own statement: D1 allows only 5 terms in a compound SELECT. The count and the write share one
 * predicate. Every statement numbers its binds from 1 without gaps (postgres.js refuses a gap).
 */
export function erasureStatements(plan: ErasurePlan, isSqlite: boolean): Statement[] {
  const d = isSqlite ? sqlite : postgres,
    t = quoteIdentifier,
    literal = (s: string) => `'${s.replaceAll("'", "''")}'`,
    subject = d.param(1);
  const zero = { deleted: 0, detached: 0 },
    retained: Record<string, typeof zero> = {};
  const steps: Statement[] = [];
  const count = (name: string, deleted: string, detached: string) =>
    steps.push([
      isSqlite
        ? `UPDATE _mantle_erasure SET counts = json_patch(counts, json_object(${literal(name)}, json_object('deleted', ${deleted}, 'detached', ${detached}))) WHERE request_id = ${d.param(2)}`
        : `UPDATE _mantle_erasure SET counts = (counts::jsonb || jsonb_build_object(${literal(name)}, jsonb_build_object('deleted', ${deleted}, 'detached', ${detached})))::text WHERE request_id = ${d.param(2)}`,
      ["subject", "requestId"],
    ]);
  const rows = (table: string, where: string) => `(SELECT count(*) FROM ${table} WHERE ${where})`;
  const bySchema = new Map(plan.schemas.map(s => [s.schema, s])),
    tableOf = (s: ErasurePlanSchema) => t(s.schema.toLowerCase()),
    ownerOf = (s: ErasurePlanSchema) => (s.columns.length > 1 ? s.columns[0]! : undefined);
  // A parent row's alias is `x<n>_<counter>`, with the first `n` no table of the plan starts with: short, and never a
  // table a predicate reads (distinct prefixes block distinct tables, so `n` stays below the number of tables).
  const tables = plan.schemas.map(s => s.schema.toLowerCase());
  let n = 0;
  while (tables.some(name => name.startsWith(`x${n}_`))) n++;
  let aliases = 0,
    terms = 0;
  /** The rows of `s` the plan deletes, read as `row`: its subject column, or a followed reference to such a row. */
  const direct = (s: ErasurePlanSchema, row: string) => `${row}.${t(ownerOf(s) ?? "author_id")} = ${subject}`;
  const follows = (row: string, e: ErasureEdge, depth: number): string => {
    if (depth > FOLLOW_DEPTH)
      throw new ErasureBoundError(`follow reaches more than ${FOLLOW_DEPTH} references deep from '${e.schema}'`);
    // the join, each partition equality and the parent's own subject comparison
    terms += 2 + (e.partition?.length ?? 0);
    if (terms > FOLLOW_TERMS)
      throw new ErasureBoundError(
        `one Schema's rows are selected through more than ${FOLLOW_TERMS} reference and partition comparisons`,
      );
    const parent = bySchema.get(e.schema)!,
      alias = t(`x${n}_${++aliases}`),
      same = (e.partition ?? []).map(([p, c]) => ` AND ${alias}.${t(p)} = ${row}.${t(c)}`).join("");
    const sql = `EXISTS (SELECT 1 FROM ${tableOf(parent)} ${alias} WHERE ${alias}.${t(e.column)} = ${row}.${t(e.field)}${same} AND (${deleted(parent, alias, depth)}))`;
    if (sql.length > STATEMENT_BYTES)
      throw new ErasureBoundError(`the rows '${e.schema}' deletes take more than 100 KB of SQL to select`);
    return sql;
  };
  const deleted = (s: ErasurePlanSchema, row: string, depth = 0): string =>
    [direct(s, row), ...(s.follow ?? []).map(e => follows(row, e, depth + 1))].join(" OR ");
  // Followers first: depth-first over the Schemas that follow each one. Validation refuses cycles; this is a guard.
  const order: ErasurePlanSchema[] = [],
    visiting = new Set<ErasurePlanSchema>();
  const visit = (s: ErasurePlanSchema) => {
    if (order.includes(s)) return;
    if (visiting.has(s)) throw new Error(`Erasure follow cycle through '${s.schema}'.`);
    visiting.add(s);
    for (const c of plan.schemas) if (c.follow?.some(e => e.schema === s.schema)) visit(c);
    order.push(s);
  };
  plan.schemas.forEach(visit);
  for (const s of order) {
    // aliases are unique within a statement; each Schema's statements share one predicate
    aliases = 0;
    terms = 0;
    const owner = ownerOf(s),
      table = tableOf(s);
    if (s.action === "delete" && owner) {
      count(
        s.schema,
        rows(table, `${t(owner)} = ${subject}`),
        rows(table, `author_id = ${subject} AND ${t(owner)} <> ${subject}`),
      );
      steps.push([`DELETE FROM ${table} WHERE ${t(owner)} = ${subject}`, ["subject"]]);
      // the owner's rows are gone: what the subject authored in other owners' rows stays, detached
      steps.push([
        `UPDATE ${table} SET author_id = NULL, version = version + 1, updated_at = ${d.param(2)} WHERE author_id = ${subject}`,
        ["subject", "now"],
      ]);
    } else if (s.action === "delete") {
      const where = deleted(s, table);
      count(s.schema, rows(table, where), "0");
      steps.push([`DELETE FROM ${table} WHERE ${where}`, ["subject"]]);
    } else if (s.action === "detach") {
      // A row reached through a reference keeps its author: only what matched is cleared, once, in one UPDATE.
      const self = direct(s, table),
        edges = (s.follow ?? []).map(e => [e, follows(table, e, 1)] as const),
        where = [self, ...edges.map(([, match]) => match)].join(" OR "),
        sets = [
          edges.length ? `author_id = CASE WHEN ${self} THEN NULL ELSE author_id END` : "author_id = NULL",
          ...edges.map(([e, match]) => `${t(e.field)} = CASE WHEN ${match} THEN NULL ELSE ${t(e.field)} END`),
          ...(s.anonymize ?? []).map(c => `${t(c)} = NULL`),
        ];
      count(s.schema, "0", rows(table, where));
      steps.push([
        `UPDATE ${table} SET ${sets.join(", ")}, version = version + 1, updated_at = ${d.param(2)} WHERE ${where}`,
        ["subject", "now"],
      ]);
    } else retained[s.schema] = zero;
  }
  const statements: Statement[] = [
    [
      `INSERT INTO _mantle_erasure (request_id, plan_hash, subject_hash, counts, completed_at) VALUES (${d.param(1)}, ${literal(plan.planHash)}, ${d.param(2)}, ${literal(JSON.stringify(retained))}, ${d.param(3)})`,
      ["requestId", "fingerprint", "done"],
    ],
    ...steps,
  ];
  if (statements.some(([sql]) => new TextEncoder().encode(sql).length > STATEMENT_BYTES))
    throw new ErasureBoundError("an erasure statement takes more than 100 KB of SQL");
  return statements;
}

/** The receipt table; `schema.sql` gains it with the generated plan. Runtime runs no DDL. */
export const erasureSql = (isSqlite: boolean): string =>
  isSqlite
    ? "CREATE TABLE IF NOT EXISTS _mantle_erasure (request_id TEXT PRIMARY KEY, plan_hash TEXT NOT NULL, subject_hash TEXT NOT NULL, counts TEXT NOT NULL, completed_at TEXT) STRICT"
    : "CREATE TABLE _mantle_erasure (request_id text PRIMARY KEY, plan_hash text NOT NULL, subject_hash text NOT NULL, counts text NOT NULL, completed_at text)";

export function emitErasure(
  plan: ErasurePlan | undefined,
  target: Target,
  refuse: (path: string, message: string) => void,
): Record<string, string> {
  // No plan: the entry still imports `erasure`; it answers nothing, and a Mantle boundary refuses `mantleErasure` (412).
  if (!plan)
    return {
      "erasure.ts": `${databaseImport(target)}
import type { RequestContext } from "@aotter/mantle/contracts";
import type { ErasureRouteOptions } from "@aotter/mantle/internal/erasure";

/** Gateway mode: without a plan this answers nothing; a Mantle boundary refuses \`mantleErasure\` (412). */
export function erasure<Env>(_options: ErasureRouteOptions<Env, Database>): (request: Request, env: Env, ctx?: RequestContext) => Promise<Response | null> {
  return async () => null;
}
`,
    };
  const isSqlite = !target.endsWith("postgres");
  let statements: Statement[];
  try {
    statements = erasureStatements(plan, isSqlite);
  } catch (error) {
    if (!(error instanceof ErasureBoundError)) throw error;
    refuse(
      "erasure",
      `The erasure plan cannot be generated: ${error.message}. Follow fewer or shorter reference paths (ADR-0051).`,
    );
    return {};
  }
  return {
    "erasure.ts": `${databaseImport(target)}
import type { RequestContext } from "@aotter/mantle/contracts";
import * as DRIVER from "${driverModule(target)}";
import { now, dialect } from "@aotter/mantle/internal/dialect/${isSqlite ? "sqlite" : "postgres"}";
import { erase, erasureRoute, type ErasureOptions, type ErasureProgram, type ErasureReceipt, type ErasureRouteOptions } from "@aotter/mantle/internal/erasure";
export type { Erasure, ErasureOptions, ErasureReceipt } from "@aotter/mantle/internal/erasure";

/** What erasing a subject does to each Schema; \`describe\` reports the same plan. */
export const erasurePlan = ${JSON.stringify(plan)} as const;

const PROGRAM: ErasureProgram<Database> = {
  planHash: erasurePlan.planHash,
  statements: ${JSON.stringify(statements)},
  now,
  read: DRIVER.read,
  procedure: DRIVER.procedure,
  param: dialect.param,${target === "cloudflare-d1" ? "" : "\n  inTransaction: DRIVER.inTransaction,"}
};

/** Erase one subject (a user id) as the system, once per \`requestId\`; returns a receipt with no personal data. */
export function eraseSubject(db: Database, subject: string, options: ErasureOptions): Promise<ErasureReceipt> {
  return erase(db, subject, options, PROGRAM);
}

/** Gateway mode: answers \`ctx.props.mantleErasure\` with the receipt; \`null\` for any other request. Mount it first. */
export function erasure<Env>(options: ErasureRouteOptions<Env, Database>): (request: Request, env: Env, ctx?: RequestContext) => Promise<Response | null> {
  return (request, env, ctx) => erasureRoute(request, env, ctx, options, PROGRAM);
}
`,
  };
}
