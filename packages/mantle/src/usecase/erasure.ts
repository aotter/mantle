/** Generated account erasure (ADR-0050): emitted only once every Schema declares `erasure`. */
import type { ErasurePlan } from "../domain/describe/erasure.js";
import type { Target } from "../domain/model.js";
import { databaseImport, driverModule, q } from "../domain/entry.js";
import { dialect as sqlite } from "../kernel/dialect/sqlite.js";
import { dialect as postgres } from "../kernel/dialect/postgres.js";

type Statement = [sql: string, binds: ("requestId" | "subject" | "now")[]];

/** The claim-and-count statement, then each Schema's delete and detach, in plan order. No foreign keys exist between Schemas. */
export function erasureStatements(plan: ErasurePlan, isSqlite: boolean): Statement[] {
  const d = isSqlite ? sqlite : postgres,
    t = d.ident,
    subject = d.param(1),
    literal = (s: string) => `'${s.replaceAll("'", "''")}'`;
  const steps: Statement[] = [];
  const counts = plan.schemas.map(s => {
    const owner = s.columns.length > 1 ? s.columns[0]! : undefined,
      table = t(s.schema.toLowerCase()),
      count = (where: string) => `(SELECT count(*) FROM ${table} WHERE ${where})`,
      author = `author_id = ${subject}`,
      detach = (extra: string, where: string) =>
        steps.push([
          `UPDATE ${table} SET author_id = NULL${extra}, version = version + 1, updated_at = ${d.param(2)} WHERE ${where}`,
          ["subject", "now"],
        ]);
    if (s.action === "delete" && owner) {
      steps.push([`DELETE FROM ${table} WHERE ${t(owner)} = ${subject}`, ["subject"]]);
      // the owner's rows are gone: what the subject authored in other owners' rows stays, detached
      detach("", author);
      return [s.schema, count(`${t(owner)} = ${subject}`), count(`${author} AND ${t(owner)} <> ${subject}`)];
    }
    if (s.action === "delete") {
      steps.push([`DELETE FROM ${table} WHERE ${author}`, ["subject"]]);
      return [s.schema, count(author), "0"];
    }
    if (s.action === "detach") {
      detach((s.anonymize ?? []).map(c => `, ${t(c)} = NULL`).join(""), author);
      return [s.schema, "0", count(author)];
    }
    return [s.schema, "0", "0"];
  });
  // ponytail: one UNION ALL arm per Schema; SQLite caps a compound SELECT at 500 arms, so 500 Schemas is the ceiling.
  const rows = counts.map(
    ([name, deleted, detached]) => `SELECT ${literal(name!)} AS s, ${deleted} AS d, ${detached} AS x`,
  );
  const json = !rows.length
    ? "'{}'"
    : isSqlite
      ? `(SELECT json_group_object(s, json_object('deleted', d, 'detached', x)) FROM (${rows.join(" UNION ALL ")}))`
      : `(SELECT json_object_agg(s, json_build_object('deleted', d, 'detached', x))::text FROM (${rows.join(" UNION ALL ")}) AS c)`;
  return [
    [
      `INSERT INTO _mantle_erasure (request_id, plan_hash, counts) VALUES (${d.param(2)}, ${literal(plan.planHash)}, ${json})`,
      ["subject", "requestId"],
    ],
    ...steps,
  ];
}

/** The receipt table; `schema.sql` gains it with the generated plan. Runtime runs no DDL. */
export const erasureSql = (isSqlite: boolean): string =>
  isSqlite
    ? "CREATE TABLE IF NOT EXISTS _mantle_erasure (request_id TEXT PRIMARY KEY, plan_hash TEXT NOT NULL, counts TEXT NOT NULL, completed_at TEXT) STRICT"
    : "CREATE TABLE _mantle_erasure (request_id text PRIMARY KEY, plan_hash text NOT NULL, counts text NOT NULL, completed_at text)";

export function emitErasure(plan: ErasurePlan | undefined, target: Target): Record<string, string> {
  if (!plan) return {};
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
  param: dialect.param,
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
