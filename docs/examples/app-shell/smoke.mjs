// Exercise the shell on a throwaway local D1. Extend this with the app's business scenarios.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { toCloudflareCron } from "@aotter/mantle/cron";
import { unstable_readConfig } from "wrangler";
import { developerConsole } from "./generated/admin-descriptors.ts";
import { assertMcpDiscovery, smoke } from "./smoke-kit.mjs";

// Read the same tool table the Worker serves, including generated Schema tools. Node strips types
// but needs help resolving the generated modules' relative .js imports to their .ts sources.
const generated = new URL("./generated/", import.meta.url).href;
const hook = registerHooks({
  resolve(id, context, next) {
    return next(context.parentURL?.startsWith(generated) && id.startsWith(".") ? id.replace(/\.js$/, ".ts") : id, context);
  },
});
const { tools } = await import("./generated/mcp.ts");
hook.deregister();

const expected = new Set(developerConsole.operations.schedules.map(job => toCloudflareCron(job.cron)));
const { triggers } = unstable_readConfig({ config: "wrangler.jsonc" });
assert.deepEqual(new Set(triggers.crons), expected, "Check wrangler.jsonc triggers.crons against the scheduled Triggers");

await smoke(async ({ origin, owner, signIn, call, mcp }) => {
  const cookie = await signIn(owner);
  assert.equal((await call("GET", "/admin/api/me", { cookie })).body.admin, true);
  assert.equal((await mcp("/mcp/admin")).status, 401);
  const adminTools = tools.filter(tool => tool.surface === "admin");
  await assertMcpDiscovery(`${origin}/mcp/admin`, { tools: adminTools, headers: { cookie, origin } });
});
