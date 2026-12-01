// Sign in from the log OTP, file a ticket, and list MCP tools on /mcp and /mcp/admin.
import assert from "node:assert/strict";
import { assertMcpDiscovery, smoke } from "./smoke-kit.mjs";
import { developerConsole } from "./generated/admin-descriptors.ts";

await smoke(async ({ origin, owner, call, mcp, signIn, sql, step }) => {
  const admin = await signIn(owner);
  const member = await signIn("ada@example.test");
  const declared = developerConsole.interfaces.callable;
  const publicTools = await assertMcpDiscovery(`${origin}/mcp`, { headers: { cookie: member, origin }, tools: declared.filter(tool => tool.surface === "public") });
  const adminTools = await assertMcpDiscovery(`${origin}/mcp/admin`, { headers: { cookie: admin, origin }, tools: declared.filter(tool => tool.surface === "admin") });
  assert.deepEqual(publicTools, ["file_ticket", "open_tickets", "ticket"]);
  assert.deepEqual(adminTools, ["complete_ticket", "file_ticket"]);
  assert.equal((await mcp("/mcp/admin", member)).status, 403);
  step("tools/list: ticket views and file_ticket on /mcp; file_ticket and complete_ticket on /mcp/admin");

  const filed = await call("POST", "/api/tickets", { cookie: member, body: { title: "Replace the lobby lamp", area: "Facilities", body: "The north stair lamp flickers." } });
  assert.equal(filed.status, 200, JSON.stringify(filed.body));
  const id = filed.body.results[0][0].id;
  const row = async () => (await sql(`SELECT ticketstatus AS status, version FROM tickets WHERE id = '${id}'`))[0];
  assert.equal((await row()).status, "open");
  step("file-ticket inserts one open ticket");

  const version = (await row()).version;
  assert.equal((await call("POST", "/admin/api/operations/complete-ticket", { cookie: member, body: { id, expectedVersion: version } })).status, 403);
  const done = await call("POST", "/admin/api/operations/complete-ticket", { cookie: admin, body: { id, expectedVersion: version } });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await row()).status, "done");
  assert.equal((await call("POST", "/admin/api/operations/complete-ticket", { cookie: admin, body: { id, expectedVersion: version } })).status, 409);
  step("complete-ticket is admin-only and refuses a ticket that is not open");
});
