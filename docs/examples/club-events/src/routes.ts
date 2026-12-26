import type { Caller } from "@aotter/mantle/contracts";
import { signInPage } from "./sign-in.js";

export async function appRoutes(request: Request, _env: Env, _context: { caller: () => Promise<Caller>; waitUntil: (task: Promise<unknown>) => void }): Promise<Response | undefined> {
  if (request.method === "GET" && new URL(request.url).pathname === "/sign-in") return signInPage();
  return undefined;
}
