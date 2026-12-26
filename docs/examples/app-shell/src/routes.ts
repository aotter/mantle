import type { Caller } from "@aotter/mantle/contracts";

/**
 * App-owned routes, tried before REST. Return undefined to fall through. Paths under /admin and /mcp never reach here, and
 * neither do Better Auth's (/api/auth/*, /oauth/consent*, /.well-known/oauth-*). A root catch-all page (/:slug) must
 * still return undefined for the paths of the app's own HTTP Triggers (REST), or it shadows them.
 * Add visitor pages here (see `mantle help public-pages` and the recipes example).
 * A callback must verify the raw Request (signature, timestamp) before it reads the body as JSON or calls a generated Procedure.
 */
export async function appRoutes(request: Request, _env: Env, _context: { caller: () => Promise<Caller>; waitUntil: (task: Promise<unknown>) => void }): Promise<Response | undefined> {
  return undefined;
}
