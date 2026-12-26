// Exercise the shell on a throwaway local D1. Extend this with the app's business scenarios.
import assert from "node:assert/strict";
import { toCloudflareCron } from "@aotter/mantle/cron";
import { unstable_readConfig } from "wrangler";
import { developerConsole } from "./generated/admin-descriptors.ts";
import { assertMcpDiscovery, smoke } from "./smoke-kit.mjs";

const expected = new Set(developerConsole.operations.schedules.map(job => toCloudflareCron(job.cron)));
const { triggers } = unstable_readConfig({ config: "wrangler.jsonc" });
assert.deepEqual(new Set(triggers.crons), expected, "Check wrangler.jsonc triggers.crons against the scheduled Triggers");

await smoke(async ({ origin, owner, signIn, call, mcp }) => {
  const cookie = await signIn(owner);
  assert.equal((await call("GET", "/admin/api/me", { cookie })).body.admin, true);
  assert.equal((await mcp("/mcp/admin")).status, 401);
  const tools = developerConsole.interfaces.callable.filter(tool => tool.surface === "admin");
  await assertMcpDiscovery(`${origin}/mcp/admin`, { tools, headers: { cookie, origin } });
});
