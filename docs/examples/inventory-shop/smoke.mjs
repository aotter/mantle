// Sign in from the log OTP, place an order (stock decrements), refuse an oversell, cancel (stock returns), list MCP tools.
import assert from "node:assert/strict";
import { assertMcpDiscovery, smoke } from "./smoke-kit.mjs";
import { developerConsole } from "./generated/admin-descriptors.ts";

await smoke(async ({ origin, owner, call, signIn, sql, step }) => {
  const admin = await signIn(owner);
  const clerk = await signIn("clerk@example.test");
  const declared = developerConsole.interfaces.callable;
  const publicTools = await assertMcpDiscovery(`${origin}/mcp`, { headers: { cookie: clerk, origin }, tools: declared.filter(tool => tool.surface === "public") });
  assert.ok(publicTools.includes("place_order") && publicTools.includes("cancel_order"), publicTools.join());
  const adminTools = await assertMcpDiscovery(`${origin}/mcp/admin`, { headers: { cookie: admin, origin }, tools: declared.filter(tool => tool.surface === "admin") });
  assert.ok(adminTools.includes("add_item"), adminTools.join());
  step("tools/list includes place_order and cancel_order on /mcp, and add_item on /mcp/admin");

  const stock = async sku => (await sql(`SELECT stock FROM items WHERE sku = '${sku}'`))[0].stock;
  assert.equal(await stock("HS-ROPE"), 40);
  const placed = await call("POST", "/api/orders", { cookie: clerk, body: { lines: [{ sku: "HS-ROPE", qty: 2 }, { sku: "HS-LAMP", qty: 1 }] } });
  assert.equal(placed.status, 200, JSON.stringify(placed.body));
  const orderId = placed.body.results.flat().find(record => record?.orderId)?.orderId;
  assert.ok(orderId, JSON.stringify(placed.body));
  assert.equal(await stock("HS-ROPE"), 38);
  assert.equal(await stock("HS-LAMP"), 11);
  const lines = await sql(`SELECT sku, qty FROM order_lines WHERE orderid = '${orderId}' ORDER BY sku`);
  assert.deepEqual(lines, [{ sku: "HS-LAMP", qty: 1 }, { sku: "HS-ROPE", qty: 2 }]);
  step("place-order writes the order and its lines and decrements stock");

  const over = await call("POST", "/api/orders", { cookie: clerk, body: { lines: [{ sku: "HS-ROPE", qty: 1000 }] } });
  assert.equal(over.status, 409, JSON.stringify(over.body));
  assert.equal(await stock("HS-ROPE"), 38);
  const missing = await call("POST", "/api/orders", { cookie: clerk, body: { lines: [{ sku: "HS-NOPE", qty: 1 }] } });
  assert.equal(missing.status, 409, JSON.stringify(missing.body));
  step("an oversell or an unknown SKU is refused and stock is unchanged");

  const second = await call("POST", "/api/orders", { cookie: clerk, body: { lines: [{ sku: "HS-ROPE", qty: 3 }] } });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const secondId = second.body.results.flat().find(record => record?.orderId)?.orderId;
  assert.ok(secondId, JSON.stringify(second.body));
  assert.notEqual(secondId, orderId);
  assert.deepEqual(await sql(`SELECT orderid, qty FROM order_lines WHERE sku = 'HS-ROPE' ORDER BY qty`), [
    { orderid: orderId, qty: 2 }, { orderid: secondId, qty: 3 },
  ]);
  assert.equal(await stock("HS-ROPE"), 35);

  const version = (await sql(`SELECT version FROM orders WHERE id = '${orderId}'`))[0].version;
  const cancelled = await call("POST", "/api/orders/cancel", { cookie: clerk, body: { id: orderId, expectedVersion: version } });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(await stock("HS-ROPE"), 37);
  assert.equal(await stock("HS-LAMP"), 12);
  assert.equal((await sql(`SELECT orderstatus AS status FROM orders WHERE id = '${orderId}'`))[0].status, "cancelled");
  assert.equal((await call("POST", "/api/orders/cancel", { cookie: clerk, body: { id: orderId, expectedVersion: version } })).status, 409);
  step("cancel-order restores only the selected order's stock and a second cancel is 409");
});
