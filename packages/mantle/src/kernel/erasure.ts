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
  /** Idempotency key for this subject: a repeated id returns the stored receipt and runs only what did not finish. */
  readonly requestId: string;
  /**
   * Data outside the database (object-storage prefixes): runs after the SQL commits. A request claimed with a hook
   * stays incomplete until a call with the hook returns; it must be idempotent.
   */
  readonly onErase?: (erasure: Erasure) => void | Promise<void>;
}
/** A bind of a generated statement, by name. */
export type ErasureBind = "requestId" | "subject" | "now" | "fingerprint" | "done";
/** One generated statement and the order of its binds. */
export type ErasureStatement = readonly [sql: string, binds: readonly ErasureBind[]];
/** What `mantle generate` emits for one target. */
export interface ErasureProgram<DB> {
  readonly planHash: string;
  /** Claims the request id and stores the counts; the statements after it run in the same transaction (a D1 batch). */
  readonly statements: readonly ErasureStatement[];
  readonly now: (ms: number) => unknown;
  readonly read: (db: DB, sql: string, binds: unknown[]) => unknown;
  readonly procedure: (db: DB, steps: readonly Bound[], path: string) => Promise<Row[][]>;
  readonly param: (n: number) => string;
  /** True for a transaction handle; D1 has none. */
  readonly inTransaction?: (db: DB) => boolean;
}

const PATH = "erasure";
const text = (v: unknown, max = 255): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= max &&
  !v.includes("\0") &&
  (v as string & { isWellFormed(): boolean }).isWellFormed();
const refuse = (message: string, code = "HOST_CONTRACT", field?: string): never => {
  throw new ContractError(code, message, PATH, { status: 412, fields: field ? { field } : undefined });
};
/**
 * The subject as stored with a claim: HMAC-SHA-256 keyed by the request id, so the table holds no subject and equal
 * subjects under different requests do not match. ponytail: a guessable subject id can be confirmed by guessing.
 */
async function fingerprint(requestId: string, subject: string): Promise<string> {
  const encode = (v: string) => new TextEncoder().encode(v),
    key = await crypto.subtle.importKey("raw", encode(requestId), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, encode(subject)))]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Run the plan as the system: one transaction per database, idempotent per `requestId`, then `onErase`. */
export async function erase<DB>(
  db: DB,
  subject: string,
  options: ErasureOptions,
  program: ErasureProgram<DB>,
): Promise<ErasureReceipt> {
  const { requestId, onErase } = options;
  // The subject takes any id a caller can carry (host-caller adds `host:` to any user id); it is bound, never stored.
  if (!text(subject, Infinity) || !text(requestId))
    throw new ContractError(
      "INPUT_VALIDATION_FAILED",
      "subject must be a non-empty string and requestId 1-255 characters.",
      PATH,
    );
  // onErase runs after the commit: inside the app's transaction it could run for SQL that later rolls back.
  if (program.inTransaction?.(db))
    throw new ContractError(
      "INPUT_VALIDATION_FAILED",
      "eraseSubject runs its own transaction: pass the database, not a transaction handle.",
      PATH,
    );
  const p = program.param,
    hash = await fingerprint(requestId, subject),
    stored = async () => {
      const row = (
        (await program.read(
          db,
          `SELECT plan_hash, subject_hash, counts, completed_at FROM _mantle_erasure WHERE request_id = ${p(1)}`,
          [requestId],
        )) as { plan_hash: string; subject_hash: string; counts: string; completed_at: string | null }[]
      )[0];
      if (row && row.subject_hash !== hash)
        refuse("This requestId was used for another subject.", "ERASURE_REQUEST_REUSED", "requestId");
      if (row && row.plan_hash !== program.planHash)
        refuse("This requestId was claimed under another erasure plan.", "ERASURE_PLAN_MISMATCH", "planHash");
      return row;
    };
  let row = await stored();
  if (!row) {
    const values: Record<ErasureBind, unknown> = {
      requestId,
      subject,
      fingerprint: hash,
      // Without a hook the claim is complete when it commits; with one it waits for the hook.
      done: onErase ? null : new Date().toISOString(),
      now: program.now(Date.now()),
    };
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
    if (!onErase)
      refuse(
        "This request's onErase has not finished: retry with the same onErase.",
        "ERASURE_HOOK_PENDING",
        "onErase",
      );
    await onErase!({ subject, requestId });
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

/** Host erasure contract v1: exactly these keys, the configured tenant and the plan the app was generated with. */
export function erasureProps(props: unknown, options: { readonly tenant: string; readonly planHash: string }): Erasure {
  const proto = props && typeof props === "object" ? Object.getPrototypeOf(props) : undefined;
  if (Array.isArray(props) || (proto !== Object.prototype && proto !== null))
    return refuse("Expected host erasure contract v1.");
  const p = props as Record<string, unknown>,
    keys = ["v", "tenant", "subject", "requestId", "planHash"];
  // Own properties only, every one of them (symbols and non-enumerable keys included): nothing is inherited.
  const unknown = Reflect.ownKeys(p).find(key => typeof key !== "string" || !keys.includes(key));
  if (unknown !== undefined)
    return typeof unknown === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(unknown)
      ? refuse(`Unknown key '${unknown}'.`, "HOST_CONTRACT", unknown)
      : refuse("Malformed host erasure contract or tenant mismatch.");
  const own = (key: string) => (Object.hasOwn(p, key) ? p[key] : undefined);
  if (
    own("v") !== 1 ||
    !text(own("tenant")) ||
    own("tenant") !== options.tenant ||
    !text(own("subject"), Infinity) ||
    !text(own("requestId"))
  )
    return refuse("Malformed host erasure contract or tenant mismatch.");
  if (own("planHash") !== options.planHash)
    return refuse("The app's erasure plan differs from the pinned planHash.", "ERASURE_PLAN_MISMATCH", "planHash");
  return { subject: own("subject") as string, requestId: own("requestId") as string };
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
