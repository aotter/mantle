/**
 * Shared ADR-0048 native runtime conformance manifest & verifier.
 * Runs identically across bun:sqlite, local Cloudflare D1, bun-postgres (Bun.SQL), and cloudflare-postgres (postgres.js).
 */
import { userCaller } from "../src/kernel/user-caller.js";

export const dbTriggersManifest = `
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: orders }
spec:
  title: Orders
  lifecycle: operational
  uniqueIndexes: [[orderCode]]
  schema:
    type: object
    additionalProperties: false
    required: [orderCode, orderState, amount]
    properties:
      orderCode: { type: string }
      orderState: { type: string, enum: [draft, approved, paid, closed] }
      amount: { type: integer, minimum: 0 }
      notes: { type: string }
      noteTag: { type: [string, "null"] }
  transitionChecks:
    - name: closed-is-terminal
      when: "OLD.orderState IS DISTINCT FROM 'closed' OR NEW.orderState = 'closed'"
      message: "Closed orders cannot be reopened."
    - name: amount-immutable-after-paid
      when: "OLD.orderState NOT IN ('paid', 'closed') OR NEW.amount IS NOT DISTINCT FROM OLD.amount"
      message: "Order amount cannot change after payment."
    - name: tag-cannot-become-null
      when: "OLD.noteTag IS NULL OR NEW.noteTag = OLD.noteTag"
      message: "Once tagged, noteTag cannot change or clear to NULL."
    - name: ascii-case-parity
      when: "lower(NEW.orderCode) <> 'ord-blocked' AND lower('É') = 'É' AND upper('é') = 'é'"
      message: "ASCII case folding must stay identical across SQLite and PostgreSQL."
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: outbox_events }
spec:
  title: Outbox events
  lifecycle: operational
  uniqueIndexes: [[entityId, topic]]
  indexes: [[eventState, id]]
  schema:
    type: object
    additionalProperties: false
    required: [topic, entityId, entityVersion, eventState]
    properties:
      topic: { type: string }
      entityId: { type: string, x-mantle-ref: orders }
      entityVersion: { type: integer }
      eventState: { type: string, enum: [pending, delivered] }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: equipment }
spec:
  title: Equipment
  lifecycle: operational
  schema:
    type: object
    additionalProperties: false
    required: [name, stock]
    properties:
      name: { type: string }
      stock: { type: integer, minimum: 0 }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: stock_ledger }
spec:
  title: Stock ledger
  lifecycle: operational
  indexes: [[equipmentId, id]]
  schema:
    type: object
    additionalProperties: false
    required: [equipmentId, prevStock, nextStock, delta, sourceVersion]
    properties:
      equipmentId: { type: string, x-mantle-ref: equipment }
      prevStock: { type: integer }
      nextStock: { type: integer }
      delta: { type: integer }
      sourceVersion: { type: integer }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: articles }
spec:
  title: Articles
  lifecycle: publishing
  schema:
    type: object
    additionalProperties: false
    required: [title]
    properties:
      title: { type: string }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: article_events }
spec:
  title: Article events
  lifecycle: operational
  indexes: [[articleId, id]]
  schema:
    type: object
    additionalProperties: false
    required: [articleId, prevStatus, nextStatus]
    properties:
      articleId: { type: string, x-mantle-ref: articles }
      prevStatus: { type: string }
      nextStatus: { type: string }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: enqueue-order-approved }
spec:
  on:
    schema: orders
    events: [update]
    of: [orderState]
  when: "OLD.orderState IS DISTINCT FROM 'approved' AND NEW.orderState = 'approved'"
  insert:
    schema: outbox_events
    values:
      topic: "'order.approved'"
      entityId: NEW.id
      entityVersion: NEW.version
      eventState: "'pending'"
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: record-stock-ledger }
spec:
  on:
    schema: equipment
    events: [update]
    of: [stock]
  when: "OLD.stock IS DISTINCT FROM NEW.stock"
  insert:
    schema: stock_ledger
    values:
      equipmentId: NEW.id
      prevStock: OLD.stock
      nextStock: NEW.stock
      delta: "NEW.stock - OLD.stock"
      sourceVersion: NEW.version
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: record-article-status }
spec:
  on:
    schema: articles
    events: [update]
    of: [status]
  when: "OLD.status IS DISTINCT FROM NEW.status"
  insert:
    schema: article_events
    values:
      articleId: NEW.id
      prevStatus: OLD.status
      nextStatus: NEW.status
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: set-order-state }
spec:
  description: Transition order state via SQL Procedure
  requires: { auth: { all: [ctx.admin] } }
  input:
    type: object
    required: [id, expectedVersion, orderState]
    properties:
      id: { type: string }
      expectedVersion: { type: integer }
      orderState: { type: string }
    additionalProperties: false
  output: { type: object }
  handler:
    sql: "UPDATE orders SET orderState = input.orderState WHERE id = input.id AND version = input.expectedVersion RETURNING id, version, orderState"
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: upsert-order }
spec:
  description: Upsert an order by orderCode
  requires: { auth: { all: [ctx.admin] } }
  input:
    type: object
    required: [orderCode, orderState, amount]
    properties:
      orderCode: { type: string }
      orderState: { type: string }
      amount: { type: integer }
    additionalProperties: false
  output: { type: object }
  handler:
    sql: "INSERT INTO orders (orderCode, orderState, amount) VALUES (input.orderCode, input.orderState, input.amount) ON CONFLICT (orderCode) DO UPDATE SET orderState = EXCLUDED.orderState, amount = EXCLUDED.amount RETURNING id, version, orderState"
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: adjust-stock }
spec:
  description: Adjust equipment stock via SQL Procedure
  requires: { auth: { all: [ctx.admin] } }
  input:
    type: object
    required: [id, expectedVersion, delta]
    properties:
      id: { type: string }
      expectedVersion: { type: integer }
      delta: { type: integer }
    additionalProperties: false
  output: { type: object }
  handler:
    sql: "UPDATE equipment SET stock = stock + input.delta WHERE id = input.id AND version = input.expectedVersion RETURNING id, version, stock"
`;

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function expectCheckConflict(fn: () => Promise<unknown>, schema: string, check: string) {
  let caught: any;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert(caught, `expected CONFLICT (${schema}: ${check}) but succeeded`);
  assert(caught.code === "CONFLICT", `expected CONFLICT, got ${caught.code}: ${caught.message}`);
  assert(caught.fields?.kind === "check", `expected fields.kind='check', got ${JSON.stringify(caught.fields)}`);
  assert(caught.fields?.schema === schema, `expected fields.schema='${schema}', got ${JSON.stringify(caught.fields)}`);
  assert(caught.fields?.check === check, `expected fields.check='${check}', got ${JSON.stringify(caught.fields)}`);
}

export async function verifyDbTriggers(app: any, db: any): Promise<void> {
  const admin = userCaller({ id: "admin-1", role: "admin" }, { adminRoles: ["admin"] });
  const sys = { kind: "system" as const, reason: "conformance" };
  const store = app.store(db, admin);
  const sysStore = app.store(db, sys);

  // 1. Transition checks + transactional outbox on orders
  const order = await store.collection("orders").insert({
    ordercode: "ORD-1",
    orderstate: "draft",
    amount: 100,
    notetag: "vip",
  });
  assert(Number(order.version) === 1, "initial order version 1");

  // Transition draft -> approved via SQL Procedure: must succeed (changes()=1) AND enqueue exactly 1 outbox row!
  const approved = await app.procedures["set-order-state"](db, admin, {
    id: order.id,
    expectedVersion: 1,
    orderState: "approved",
  });
  assert(
    (approved.results[0][0].orderState ?? approved.results[0][0].orderstate) === "approved",
    `order approved, got ${JSON.stringify(approved.results[0][0])}`,
  );
  assert(Number(approved.results[0][0].version) === 2, `version bumped to 2, got ${approved.results[0][0].version}`);

  const outbox1 = (await sysStore.collection("outbox_events").find({ where: { entityid: order.id } })).rows;
  assert(outbox1.length === 1, `expected 1 outbox row, got ${outbox1.length}`);
  assert(outbox1[0].topic === "order.approved", `outbox topic: ${JSON.stringify(outbox1[0])}`);
  assert(Number(outbox1[0].entityversion) === 2, `expected entityversion=2, got ${outbox1[0].entityversion}`);
  assert(/^[0-9a-f]{32}$/.test(outbox1[0].id), `expected 32-char lowercase hex id, got ${outbox1[0].id}`);
  assert(Number(outbox1[0].version) === 1, `outbox row version 1, got ${outbox1[0].version}`);
  assert(outbox1[0].author_id === null, `outbox row author_id NULL, got ${outbox1[0].author_id}`);

  // Atomic rollback: transitioning draft -> approved again on same order would violate outbox unique (entityId, topic)
  // First move approved -> draft (allowed), then try draft -> approved (hits unique index on outbox_events -> rolls back orders!)
  await store.collection("orders").update(order.id, { orderstate: "draft" }, { lock: 2 });
  let uniqueCaught: any;
  try {
    await store.collection("orders").update(order.id, { orderstate: "approved" }, { lock: 3 });
  } catch (err) {
    uniqueCaught = err;
  }
  assert(
    uniqueCaught?.code === "CONFLICT" && uniqueCaught?.fields?.kind === "unique",
    `expected unique rollback conflict, got ${uniqueCaught?.code}/${uniqueCaught?.fields?.kind}`,
  );
  const afterRollback = await store.collection("orders").findById(order.id);
  assert(
    afterRollback.orderstate === "draft" && Number(afterRollback.version) === 3,
    "outer update rolled back atomically",
  );

  // Move to paid -> amount cannot change via Store, Procedure, OR system Store!
  await store.collection("orders").update(order.id, { orderstate: "paid" }, { lock: 3 });
  await expectCheckConflict(
    () => store.collection("orders").update(order.id, { amount: 999 }, { lock: 4 }),
    "orders",
    "amount-immutable-after-paid",
  );
  await expectCheckConflict(
    () => sysStore.collection("orders").update(order.id, { amount: 999 }, { lock: 4 }),
    "orders",
    "amount-immutable-after-paid",
  );

  // Fail-closed NULL check: setting noteTag to NULL fails tag-cannot-become-null on both engines!
  await expectCheckConflict(
    () => store.collection("orders").update(order.id, { notetag: null }, { lock: 4 }),
    "orders",
    "tag-cannot-become-null",
  );

  // Move paid -> closed: editing notes succeeds, reopening via Store OR Procedure OR system Store fails!
  await store.collection("orders").update(order.id, { orderstate: "closed" }, { lock: 4 });
  const noted = await store.collection("orders").update(order.id, { notes: "archived note" }, { lock: 5 });
  assert(noted.notes === "archived note" && noted.orderstate === "closed", "notes edit allowed on closed order");

  await expectCheckConflict(
    () => store.collection("orders").update(order.id, { orderstate: "draft" }, { lock: 6 }),
    "orders",
    "closed-is-terminal",
  );
  await expectCheckConflict(
    () => app.procedures["set-order-state"](db, admin, { id: order.id, expectedVersion: 6, orderState: "approved" }),
    "orders",
    "closed-is-terminal",
  );
  await expectCheckConflict(
    () => sysStore.collection("orders").update(order.id, { orderstate: "draft" }, { lock: 6 }),
    "orders",
    "closed-is-terminal",
  );

  // 2. ON CONFLICT DO UPDATE upsert: insert (draft) -> no outbox, upsert (approved) -> 1 outbox, upsert no-op (approved) -> still 1!
  const up1 = await app.procedures["upsert-order"](db, admin, { orderCode: "ORD-UP", orderState: "draft", amount: 50 });
  const upId = up1.results[0][0].id;
  assert(
    (await sysStore.collection("outbox_events").find({ where: { entityid: upId } })).rows.length === 0,
    "draft insert no outbox",
  );
  await app.procedures["upsert-order"](db, admin, { orderCode: "ORD-UP", orderState: "approved", amount: 50 });
  assert(
    (await sysStore.collection("outbox_events").find({ where: { entityid: upId } })).rows.length === 1,
    "upsert transition enqueues 1",
  );
  await app.procedures["upsert-order"](db, admin, { orderCode: "ORD-UP", orderState: "approved", amount: 50 });
  assert(
    (await sysStore.collection("outbox_events").find({ where: { entityid: upId } })).rows.length === 1,
    "upsert no-op skips outbox",
  );

  // 3. Multi-writer audit ledger (equipment -> stock_ledger)
  const eq = await store.collection("equipment").insert({ name: "Camera", stock: 10 });
  // Editing unrelated column `name` does not fire `of: [stock]`
  await store.collection("equipment").update(eq.id, { name: "Cinema Camera" }, { lock: 1 });
  assert(
    (await sysStore.collection("stock_ledger").find({ where: { equipmentid: eq.id } })).rows.length === 0,
    "unrelated update skips ledger",
  );
  // No-op stock update skips `when: OLD.stock IS DISTINCT FROM NEW.stock`
  await store.collection("equipment").update(eq.id, { stock: 10 }, { lock: 2 });
  assert(
    (await sysStore.collection("stock_ledger").find({ where: { equipmentid: eq.id } })).rows.length === 0,
    "no-op stock skips ledger",
  );
  // Store write + Procedure write BOTH append to stock_ledger
  await store.collection("equipment").update(eq.id, { stock: 15 }, { lock: 3 });
  await app.procedures["adjust-stock"](db, admin, { id: eq.id, expectedVersion: 4, delta: -4 });
  const ledger = (await sysStore.collection("stock_ledger").find({ where: { equipmentid: eq.id }, orderBy: "id" }))
    .rows;
  assert(ledger.length === 2, `expected 2 ledger entries, got ${ledger.length}`);
  const deltas = ledger
    .map((r: any) => `${Number(r.prevstock)}->${Number(r.nextstock)}(${Number(r.delta)})@v${Number(r.sourceversion)}`)
    .sort();
  assert(
    JSON.stringify(deltas) === JSON.stringify(["10->15(5)@v4", "15->11(-4)@v5"]),
    `unexpected ledger entries: ${JSON.stringify(deltas)}`,
  );

  // 4. Publishing source Schema trigger (articles -> article_events)
  const art = await store.collection("articles").insert({ title: "Hello ADR-0048" });
  await app.procedures["articles.publish"](db, admin, { id: art.id, expectedVersion: 1 });
  const artEvents = (await sysStore.collection("article_events").find({ where: { articleid: art.id } })).rows;
  assert(artEvents.length === 1, `expected 1 article_events row, got ${artEvents.length}`);
  assert(
    artEvents[0].prevstatus === "draft" && artEvents[0].nextstatus === "published",
    `unexpected article event: ${JSON.stringify(artEvents[0])}`,
  );
}
