import type { ErasurePlan } from "../domain/describe/erasure.js";
import type { Target } from "../domain/model.js";
import { databaseImport, driverModule, q } from "../domain/entry.js";

/** The receipt table; `schema.sql` gains it with the generated plan. Runtime runs no DDL. */
export const erasureSql = (isSqlite: boolean): string =>
  isSqlite
    ? "CREATE TABLE IF NOT EXISTS _mantle_erasure (request_id TEXT PRIMARY KEY, plan_hash TEXT NOT NULL, subject_hash TEXT NOT NULL, counts TEXT NOT NULL, completed_at TEXT) STRICT"
    : "CREATE TABLE _mantle_erasure (request_id text PRIMARY KEY, plan_hash text NOT NULL, subject_hash text NOT NULL, counts text NOT NULL, completed_at text)";

export function emitErasure(
  plan: ErasurePlan | undefined,
  target: Target,
  refuse: (path: string, message: string) => void,
  module?: string,
): Record<string, string> {
  if (plan && !module) {
    refuse(
      "erasure",
      "Erasure requires --erasure <module> exporting erase(db, request). See mantle help account-erasure.",
    );
    return {};
  }
  if (module && !plan) {
    refuse("erasure", "--erasure requires a declared Schema.spec.erasure policy.");
    return {};
  }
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
import { erase as eraseApplication } from ${q(module)};
import * as DRIVER from "${driverModule(target)}";
import { dialect } from "@aotter/mantle/internal/dialect/${isSqlite ? "sqlite" : "postgres"}";
import { erase, erasureRoute, type ErasureOptions, type ErasureProgram, type ErasureReceipt, type ErasureRouteOptions } from "@aotter/mantle/internal/erasure";
export type { Erasure, ErasureOptions, ErasureReceipt } from "@aotter/mantle/internal/erasure";
export type ErasureHandler = import("@aotter/mantle/internal/erasure").ErasureHandler<Database>;

/** What erasing a subject does to each Schema; \`describe\` reports the same plan. */
export const erasurePlan = ${JSON.stringify(plan)} as const;

const PROGRAM: ErasureProgram<Database> = {
  planHash: erasurePlan.planHash,
  handler: eraseApplication,
  schemas: erasurePlan.schemas,
  read: DRIVER.read,
  param: dialect.param,${target === "cloudflare-d1" ? "" : "\n  inTransaction: DRIVER.inTransaction,"}
};

/** Run the idempotent application handler for a \`requestId\`; returns a receipt with no personal data. */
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
