/** Request-only host contract validation. */
export { draining } from "./drain.js";
import { forwarded, ContractError, type Caller, type Gateway, type RequestContext } from "./contracts.js";
import { surfaceError, surfaceFailure } from "./surface-failure.js";
import { userCaller } from "./user-caller.js";
import type { UserFields, UserValue } from "./user-fields.js";
import { identities, isHostCaller } from "./caller-identity.js";

/**
 * The complete JSON supplied as ctx.props.mantle by a trusted gateway.
 * Host platform contract, versioned by `v`; stable within a version.
 * Unknown top-level keys are refused, so the contract evolves only by bumping `v` (ADR-0046 removed the unused `dryRun`
 * within v1 by amendment, #2101); a describe report without
 * `hostContract` accepts `v: 1` only, and the release introducing a later version adds `hostContract` to the report,
 * listing the versions it accepts.
 */
export interface HostProps {
  readonly v: 1;
  readonly tenant: string;
  readonly layer: "admin" | "member";
  readonly user: Readonly<Record<string, UserValue>> & { readonly id: string; readonly role?: string };
  readonly authenticatedAs: "snapshot" | "fresh";
  readonly credential: "session" | "oauth";
  readonly requestId: string;
  /** Forwarded target pinning. */
  readonly target?: string;
  readonly targetHash?: string;
}
export type HostCaller = Extract<Caller, { kind: "user" | "host" }> & {
  readonly authenticatedAs: HostProps["authenticatedAs"];
  readonly credential: HostProps["credential"];
  readonly requestId: string;
};
const hostContract = (message: string, field?: string): never => {
  throw new ContractError("HOST_CONTRACT", message, "", { status: 412, fields: field ? { field } : undefined });
};
/** A plain object (no class instance, array or exotic prototype), as host contracts arrive. */
export const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
/** A non-empty, well-formed string without NUL, at most `max` characters. */
export const text = (v: unknown, max = Infinity): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= max &&
  !v.includes("\0") &&
  (v as string & { isWellFormed(): boolean }).isWellFormed();
/** Validate the forwarding contract and reuse the ordinary user validation and brand. */
export function hostCaller(
  props: unknown,
  options: { readonly tenant: string; readonly fields?: UserFields },
): HostCaller {
  if (!record(props)) return hostContract("Expected host contract v1.");
  const keys = "v tenant layer user authenticatedAs credential requestId target targetHash".split(" ");
  if (
    props.v !== 1 ||
    !text(props.tenant) ||
    props.tenant !== options.tenant ||
    !["admin", "member"].includes(props.layer as string) ||
    !["snapshot", "fresh"].includes(props.authenticatedAs as string) ||
    !["session", "oauth"].includes(props.credential as string) ||
    !text(props.requestId) ||
    !record(props.user)
  )
    return hostContract("Malformed host contract or tenant mismatch.");
  // A host that still sends a removed key (`dryRun`, ADR-0046 #2101) sees which one; a key that is not a short
  // identifier is not echoed into the message, the response or the access event.
  const unknown = Object.keys(props).find(key => !keys.includes(key));
  if (unknown !== undefined)
    return /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(unknown)
      ? hostContract(`Unknown key '${unknown}'.`, unknown)
      : hostContract("Malformed host contract or tenant mismatch.");
  for (const key of ["target", "targetHash"])
    if (Object.hasOwn(props, key) && !text(props[key])) return hostContract(`Invalid '${key}'.`, key);
  for (const key of ["target", "targetHash"])
    if (props.layer === "admin" && !text(props[key])) return hostContract(`Admin callers require '${key}'.`, key);
  const user = props.user;
  if (!text(user.id)) return hostContract("Invalid user id.", "id");
  let base: ReturnType<typeof userCaller>;
  try {
    base = userCaller(user as HostProps["user"], {
      fields: options.fields,
      adminRoles: [],
      credential: props.credential as "session" | "oauth",
    });
  } catch (error) {
    return hostContract((error as Error).message);
  }
  const caller = Object.freeze({
    ...base,
    kind: props.layer === "admin" ? ("host" as const) : ("user" as const),
    subject: props.layer === "admin" ? "host:" + base.subject : base.subject,
    admin: props.layer === "admin",
    authenticatedAs: props.authenticatedAs as "snapshot" | "fresh",
    credential: props.credential as "session" | "oauth",
    requestId: props.requestId as string,
    target: props.target as string | undefined,
    targetHash: props.targetHash as string | undefined,
  });
  identities.set(
    caller,
    Object.freeze({
      ...identities.get(base)!,
      admin: caller.admin,
      host: true,
      ...(options.fields === undefined ? { fieldsOmitted: true as const } : {}),
    }),
  );
  return caller;
}

/** Resolve only forwarded props, or trip on an entry that did not opt in. */
export function gatewayCaller(
  ctx: RequestContext | undefined,
  gateway: Gateway | undefined,
  fields?: UserFields,
): Caller {
  const present = forwarded(ctx);
  if (!gateway) throw new ContractError("HOST_CONTRACT", "Host props require gateway mode.", "", { status: 412 });
  if (!present) return { kind: "anonymous" };
  // ADR-0051: only the generated erasure route answers the host erasure contract.
  if (Object.hasOwn(ctx!.props as object, "mantleErasure"))
    return hostContract("mantleErasure is answered only by the erasure route.", "mantleErasure");
  return hostCaller((ctx!.props as { mantle: unknown }).mantle, { tenant: gateway.tenant, fields });
}
/** Host errors are machine-readable and never challenge for application credentials. */
export function hostFailure(error: unknown, caller?: Caller, where?: string, challenge?: string): Response {
  if ((!caller || !isHostCaller(caller)) && !(error instanceof ContractError && error.code === "HOST_CONTRACT"))
    return surfaceFailure(error, challenge, where);
  const result = surfaceError(error, where);
  const code = result.status === 401 ? "AUTH_DENIED" : result.error.code;
  return Response.json(
    {
      error: {
        code,
        ...(error instanceof ContractError && result.status >= 400 && result.status < 500
          ? { message: error.message }
          : {}),
        ...(typeof result.error.field === "string" ? { field: result.error.field } : {}),
        ...(result.error.path ? { target: result.error.path } : {}),
      },
    },
    { status: result.status === 401 ? 403 : result.status, headers: { "cache-control": "private, no-store" } },
  );
}

export { isHostCaller } from "./caller-identity.js";
export { checkFresh } from "./caller-mode.js";
