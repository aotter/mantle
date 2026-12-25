/**
 * Account erasure (ADR-0051): record an application's results per request id, and answer the host erasure
 * contract (`ctx.props.mantleErasure`) in gateway mode. Generated `erasure.ts` is the only caller.
 */
import { ContractError, type Gateway, type RequestContext } from "./contracts.js";
import { surfaceFailure } from "./surface-failure.js";
import { record, text } from "./host-caller.js";

/** No personal data: the subject is never part of it. */
export interface ErasureReceipt {
  readonly requestId: string;
  readonly planHash: string;
  readonly schemas: Readonly<Record<string, { readonly deleted: number; readonly detached: number }>>;
  /** When the handler and `onErase` both finished (ISO 8601). */
  readonly completedAt: string;
}
export interface Erasure {
  readonly subject: string;
  readonly requestId: string;
}
/** Application-owned work must be idempotent by requestId, including concurrent retries. */
export type ErasureHandler<DB> = (
  db: DB,
  request: Erasure & { readonly planHash: string },
) => Promise<ErasureReceipt["schemas"]> | ErasureReceipt["schemas"];
export interface ErasureOptions {
  /** Idempotency key for this subject: a repeated id returns the stored receipt and runs only what did not finish. */
  readonly requestId: string;
  /**
   * Data outside the database (object-storage prefixes): runs after the handler succeeds. A request claimed with a hook
   * stays incomplete until a call with the hook returns; it must be idempotent.
   */
  readonly onErase?: (erasure: Erasure) => void | Promise<void>;
}
/** What `mantle generate` emits for one target. */
export interface ErasureProgram<DB> {
  readonly handler: ErasureHandler<DB>;
  readonly schemas: readonly { readonly schema: string; readonly action: "custom" | "retain" }[];
  readonly planHash: string;
  readonly read: (db: DB, sql: string, binds: unknown[]) => unknown;
  readonly param: (n: number) => string;
  /** True for a transaction handle; D1 has none. */
  readonly inTransaction?: (db: DB) => boolean;
}

const PATH = "erasure";
const ID = 255;
// Only the gateway contract can tell the host to stop retrying.
class ErasureRefusal extends ContractError {}
const refuse = (message: string, code = "HOST_CONTRACT", field?: string): never => {
  throw new ErasureRefusal(code, message, PATH, { status: 412, fields: field ? { field } : undefined });
};
/**
 * The subject as stored with a claim: SHA-256 of the request id and the subject, so the table holds no subject and equal
 * subjects under different requests do not match. ponytail: a guessable subject id can be confirmed by guessing.
 */
export async function fingerprint(requestId: string, subject: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${requestId}\0${subject}`));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// Rebuild the receipt from integers only. Never persist a handler's arbitrary object or its toJSON.
function receiptCounts(schemas: ErasureProgram<unknown>["schemas"], result: ErasureReceipt["schemas"]) {
  if (!record(result) || Object.keys(result).length !== schemas.filter(s => s.action === "custom").length)
    throw new Error("Erasure needs counts for exactly the custom Schemas.");
  const counts: Record<string, { deleted: number; detached: number }> = Object.create(null);
  for (const { schema, action } of schemas) {
    if (action === "retain") {
      counts[schema] = { deleted: 0, detached: 0 };
      continue;
    }
    const value = Object.hasOwn(result, schema) && result[schema];
    if (!value || !record(value)) throw new Error(`Missing erasure counts for ${schema}.`);
    const { deleted, detached } = value;
    if (!Number.isSafeInteger(deleted) || deleted < 0 || !Number.isSafeInteger(detached) || detached < 0)
      throw new Error(`Invalid erasure counts for ${schema}.`);
    counts[schema] = { deleted, detached };
  }
  return JSON.stringify(counts);
}

/** Claim the request before invoking the application's idempotent handler. */
export async function erase<DB>(
  db: DB,
  subject: string,
  options: ErasureOptions,
  program: ErasureProgram<DB>,
): Promise<ErasureReceipt> {
  const { requestId, onErase } = options;
  // The subject takes any id a caller can carry (host-caller adds `host:` to any user id); it is bound, never stored.
  if (!text(subject) || !text(requestId, ID))
    throw new ContractError(
      "INPUT_VALIDATION_FAILED",
      "subject must be a non-empty string and requestId 1-255 characters.",
      PATH,
    );
  // onErase runs after the commit: inside the app's transaction it could run for SQL that later rolls back.
  if (program.inTransaction?.(db))
    throw new ContractError(
      "INPUT_VALIDATION_FAILED",
      "eraseSubject records a durable claim: pass the database, not a transaction handle.",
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
    await program.read(
      db,
      `INSERT INTO _mantle_erasure (request_id, plan_hash, subject_hash, counts, completed_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, NULL) ON CONFLICT(request_id) DO NOTHING`,
      [requestId, program.planHash, hash, onErase ? "pending-hook" : "pending"],
    );
    row = await stored();
    if (!row) throw new Error("The erasure committed no receipt.");
  }
  // A committed claim precedes application work. A conditional update keeps the first valid
  // counts on concurrent retries. A pending hook never causes completed application work to rerun.
  if (row.counts === "pending" || row.counts === "pending-hook") {
    const hook = row.counts === "pending-hook";
    if (hook && !onErase) refuse("Retry with the original onErase.", "ERASURE_HOOK_PENDING");
    const result = await program.handler(db, { subject, requestId, planHash: program.planHash });
    await program.read(
      db,
      `UPDATE _mantle_erasure SET counts = ${p(1)}, completed_at = ${p(2)} WHERE request_id = ${p(3)} AND counts = ${p(4)}`,
      [receiptCounts(program.schemas, result), hook ? null : new Date().toISOString(), requestId, row.counts],
    );
    row = (await stored())!;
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
  if (!record(props)) return refuse("Expected host erasure contract v1.");
  const p = props,
    keys = ["v", "tenant", "subject", "requestId", "planHash"];
  // Own properties only, every one of them (symbols and non-enumerable keys included): nothing is inherited.
  const unknown = Reflect.ownKeys(p).find(key => typeof key !== "string" || !keys.includes(key));
  if (unknown !== undefined) return refuse("Malformed host erasure contract or tenant mismatch.");
  const own = (key: string) => (Object.hasOwn(p, key) ? p[key] : undefined);
  if (
    own("v") !== 1 ||
    !text(own("tenant")) ||
    own("tenant") !== options.tenant ||
    !text(own("subject")) ||
    !text(own("requestId"), ID)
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
    return surfaceFailure(
      error instanceof ErasureRefusal ? error : new Error("Erasure failed.", { cause: error }),
      undefined,
      PATH,
    );
  }
}
