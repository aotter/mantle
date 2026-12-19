/** Generated account erasure (ADR-0051): the plan runs only once every Schema declares `erasure`. */
import type { ErasurePlan } from "../domain/describe/erasure.js";
import type { ErasureBind } from "../kernel/erasure.js";
import type { Target } from "../domain/model.js";
import { databaseImport, driverModule, q } from "../domain/entry.js";
import { dialect as sqlite } from "../kernel/dialect/sqlite.js";
import { dialect as postgres } from "../kernel/dialect/postgres.js";

type Statement = [sql: string, binds: ErasureBind[]];

/**
 * The claim statement, then per Schema its count and its delete and detach, in plan order. No foreign keys exist between
 * Schemas. Each Schema counts in its own statement: D1 allows only 5 terms in a compound SELECT.
 * Every statement numbers its binds from 1 without gaps (postgres.js refuses a gap).
 */
export function erasureStatements(plan: ErasurePlan, isSqlite: boolean): Statement[] {
  const d = isSqlite ? sqlite : postgres,
    t = d.ident,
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
  for (const s of plan.schemas) {
    const owner = s.columns.length > 1 ? s.columns[0]! : undefined,
      table = t(s.schema.toLowerCase()),
      detach = (extra: string) =>
        steps.push([
          `UPDATE ${table} SET author_id = NULL${extra}, version = version + 1, updated_at = ${d.param(2)} WHERE author_id = ${subject}`,
          ["subject", "now"],
        ]);
    if (s.action === "delete" && owner) {
      count(
        s.schema,
        rows(table, `${t(owner)} = ${subject}`),
        rows(table, `author_id = ${subject} AND ${t(owner)} <> ${subject}`),
      );
      steps.push([`DELETE FROM ${table} WHERE ${t(owner)} = ${subject}`, ["subject"]]);
      // the owner's rows are gone: what the subject authored in other owners' rows stays, detached
      detach("");
    } else if (s.action === "delete") {
      count(s.schema, rows(table, `author_id = ${subject}`), "0");
      steps.push([`DELETE FROM ${table} WHERE author_id = ${subject}`, ["subject"]]);
    } else if (s.action === "detach") {
      count(s.schema, "0", rows(table, `author_id = ${subject}`));
      detach((s.anonymize ?? []).map(c => `, ${t(c)} = NULL`).join(""));
    } else retained[s.schema] = zero;
  }
  return [
    [
      `INSERT INTO _mantle_erasure (request_id, plan_hash, subject_hash, counts, completed_at) VALUES (${d.param(1)}, ${literal(plan.planHash)}, ${d.param(2)}, ${literal(JSON.stringify(retained))}, ${d.param(3)})`,
      ["requestId", "fingerprint", "done"],
    ],
    ...steps,
  ];
}

/** The receipt table; `schema.sql` gains it with the generated plan. Runtime runs no DDL. */
export const erasureSql = (isSqlite: boolean): string =>
  isSqlite
    ? "CREATE TABLE IF NOT EXISTS _mantle_erasure (request_id TEXT PRIMARY KEY, plan_hash TEXT NOT NULL, subject_hash TEXT NOT NULL, counts TEXT NOT NULL, completed_at TEXT) STRICT"
    : "CREATE TABLE _mantle_erasure (request_id text PRIMARY KEY, plan_hash text NOT NULL, subject_hash text NOT NULL, counts text NOT NULL, completed_at text)";

export function emitErasure(plan: ErasurePlan | undefined, target: Target): Record<string, string> {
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
  statements: ${JSON.stringify(erasureStatements(plan, isSqlite))},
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
