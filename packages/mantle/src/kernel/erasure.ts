/**
 * Account erasure (ADR-0050): run an app's generated erasure plan once per request id, and answer the host erasure
 * contract (`ctx.props.mantleErasure`) in gateway mode. Generated `erasure.ts` is the only caller.
 */
import { ContractError, type Gateway, type RequestContext, type Row } from "./contracts.js";
import type { Bound } from "./binds.js";
import { surfaceFailure } from "./surface-failure.js";

/** No personal data: the subject is never part of it. */
export interface ErasureReceipt {
  readonly requestId: string;
  readonly planHash: string;
  readonly schemas: Readonly<Record<string, { readonly deleted: number; readonly detached: number }>>;
  /** When the SQL and `onErase` both finished (ISO 8601). */
  readonly completedAt: string;
}
export interface Erasure {
  readonly subject: string;
  readonly requestId: string;
}
export interface ErasureOptions {
  /** Idempotency key: a repeated id returns the stored receipt and runs only what did not finish. */
  readonly requestId: string;
  /** Data outside the database (object-storage prefixes): runs after the SQL commits, again on retry. Must be idempotent. */
  readonly onErase?: (erasure: Erasure) => void | Promise<void>;
}
/** One generated statement and the order of its binds. */
export type ErasureStatement = readonly [sql: string, binds: readonly ("requestId" | "subject" | "now")[]];
/** What `mantle generate` emits for one target. */
export interface ErasureProgram<DB> {
  readonly planHash: string;
  /** Claims the request id and stores the counts; the statements after it run in the same transaction (a D1 batch). */
  readonly statements: readonly ErasureStatement[];
  readonly now: (ms: number) => unknown;
  readonly read: (db: DB, sql: string, binds: unknown[]) => unknown;
  readonly procedure: (db: DB, steps: readonly Bound[], path: string) => Promise<Row[][]>;
  readonly param: (n: number) => string;
}

const PATH = "erasure";
const text = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 255 &&
  !v.includes("\0") &&
  (v as string & { isWellFormed(): boolean }).isWellFormed();

/** Run the plan as the system: one transaction per database, idempotent per `requestId`, then `onErase`. */
export async function erase<DB>(
  db: DB,
  subject: string,
  options: ErasureOptions,
  program: ErasureProgram<DB>,
): Promise<ErasureReceipt> {
  const { requestId, onErase } = options;
  if (!text(subject) || !text(requestId))
    throw new ContractError("INPUT_VALIDATION_FAILED", "subject and requestId must be 1-255 characters.", PATH);
  const p = program.param,
    stored = async () =>
      (
        (await program.read(
          db,
          `SELECT plan_hash, counts, completed_at FROM _mantle_erasure WHERE request_id = ${p(1)}`,
          [requestId],
        )) as { plan_hash: string; counts: string; completed_at: string | null }[]
      )[0];
  let row = await stored();
  if (!row) {
    const values = { requestId, subject, now: program.now(Date.now()) };
    try {
      await program.procedure(
        db,
        program.statements.map(([sql, binds]) => ({ sql, binds: binds.map(name => values[name]) })),
        PATH,
      );
    } catch (error) {
      // Another call claimed this request id first: its receipt is the answer.
      if (!(error instanceof ContractError && error.code === "CONFLICT")) throw error;
    }
    row = await stored();
    if (!row) throw new Error("The erasure committed no receipt.");
  }
  if (row.completed_at === null) {
    await onErase?.({ subject, requestId });
    await program.read(
      db,
      `UPDATE _mantle_erasure SET completed_at = ${p(1)} WHERE request_id = ${p(2)} AND completed_at IS NULL`,
      [new Date().toISOString(), requestId],
    );
    row = (await stored())!;
  }
  return {
    requestId,
    planHash: row.plan_hash,
    schemas: JSON.parse(row.counts),
    completedAt: row.completed_at!,
  };
}

export interface ErasureRouteOptions<Env, DB> {
  /** Required: only a gateway sends `mantleErasure`. */
  readonly gateway: Gateway | undefined;
  readonly db: (env: Env) => DB;
  readonly onErase?: (erasure: Erasure, env: Env) => void | Promise<void>;
}

const refuse = (message: string, code = "HOST_CONTRACT", field?: string): never => {
  throw new ContractError(code, message, PATH, { status: 412, fields: field ? { field } : undefined });
};
/** Host erasure contract v1: exactly these keys, the configured tenant and the plan the app was generated with. */
export function erasureProps(props: unknown, options: { readonly tenant: string; readonly planHash: string }): Erasure {
  const p = props as Record<string, unknown>;
  if (!p || typeof p !== "object" || Array.isArray(p)) return refuse("Expected host erasure contract v1.");
  const keys = ["v", "tenant", "subject", "requestId", "planHash"];
  const unknown = Object.keys(p).find(key => !keys.includes(key));
  if (unknown !== undefined)
    return /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(unknown)
      ? refuse(`Unknown key '${unknown}'.`, "HOST_CONTRACT", unknown)
      : refuse("Malformed host erasure contract or tenant mismatch.");
  if (p.v !== 1 || !text(p.tenant) || p.tenant !== options.tenant || !text(p.subject) || !text(p.requestId))
    return refuse("Malformed host erasure contract or tenant mismatch.");
  if (p.planHash !== options.planHash)
    return refuse("The app's erasure plan differs from the pinned planHash.", "ERASURE_PLAN_MISMATCH", "planHash");
  return { subject: p.subject as string, requestId: p.requestId as string };
}

/**
 * The gateway entry: answers a request carrying `ctx.props.mantleErasure` with the receipt, and returns `null` for any
 * other request. Mount it before every other boundary; they refuse the key (412).
 */
export async function erasureRoute<Env, DB>(
  request: Request,
  env: Env,
  ctx: RequestContext | undefined,
  options: ErasureRouteOptions<Env, DB>,
  program: ErasureProgram<DB>,
): Promise<Response | null> {
  const props = ctx?.props as Record<string, unknown> | undefined;
  if (!props || typeof props !== "object" || !Object.hasOwn(props, "mantleErasure")) return null;
  try {
    if (!options.gateway) refuse("Host props require gateway mode.");
    if (Object.hasOwn(props, "mantle")) refuse("mantleErasure cannot be sent with mantle.");
    if (request.method !== "POST") refuse("The host erasure contract is a POST.");
    const erasure = erasureProps(props.mantleErasure, { tenant: options.gateway!.tenant, planHash: program.planHash });
    const onErase = options.onErase;
    const receipt = await erase(
      options.db(env),
      erasure.subject,
      {
        requestId: erasure.requestId,
        ...(onErase ? { onErase: (e: Erasure) => onErase(e, env) } : {}),
      },
      program,
    );
    return Response.json(receipt, { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    return surfaceFailure(error, undefined, PATH);
  }
}
