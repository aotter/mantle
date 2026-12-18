/** Account erasure (ADR-0051) on every native target: the same manifests and oracle. */
import assert from "node:assert/strict";
import { userCaller } from "../src/kernel/user-caller.js";

const schema = (name: string, spec: Record<string, unknown>) =>
  JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind: "Schema", metadata: { name }, spec });
/** Owner-scoped notes are deleted, shared posts detached (signature cleared), invoices retained; extras pad to 7. */
export const erasureManifest = [
  schema("notes", {
    title: "Notes",
    lifecycle: "operational",
    scope: "owner = auth.uid()",
    indexes: [["owner"]],
    erasure: { action: "delete" },
    schema: {
      type: "object",
      required: ["owner", "body"],
      properties: { owner: { type: "string" }, body: { type: "string" } },
    },
  }),
  schema("posts", {
    title: "Posts",
    erasure: { action: "detach", anonymize: ["signature"] },
    schema: {
      type: "object",
      required: ["title"],
      properties: { title: { type: "string" }, signature: { type: ["string", "null"] } },
    },
  }),
  schema("invoices", {
    title: "Invoices",
    lifecycle: "operational",
    erasure: { action: "retain", reason: "Tax law keeps invoices for 7 years." },
    schema: { type: "object", required: ["total"], properties: { total: { type: "integer" } } },
  }),
  // More Schemas than D1's 5 terms in one compound SELECT: each counts in its own statement.
  ...[1, 2, 3, 4].map(i =>
    schema(`extras${i}`, {
      title: `Extras ${i}`,
      erasure: { action: "detach" },
      schema: { type: "object", properties: { n: { type: ["integer", "null"] } } },
    }),
  ),
].join("\n---\n");

/** `native` runs SQL with `?n` (SQLite) or `$n` (PostgreSQL) placeholders. */
export async function verifyErasure(
  app: any,
  erasure: any,
  db: any,
  native: (sql: string, values?: unknown[]) => Promise<any[]>,
  sqlite: boolean,
): Promise<{ ok: true }> {
  const p = (n: number) => (sqlite ? `?${n}` : `$${n}`);
  const as = (id: string) => app.store(db, userCaller({ id }));
  const aliceNote = await as("alice").collection("notes").insert({ body: "mine" });
  const bobNote = await as("bob").collection("notes").insert({ body: "bob's" });
  // Alice wrote into Bob's note (an admin import, say): Bob's row stays, without her id.
  await native(`UPDATE notes SET author_id = ${p(1)} WHERE id = ${p(2)}`, ["alice", bobNote.id]);
  const alicePost = await as("alice").collection("posts").insert({ title: "Hello", signature: "Alice A." });
  const bobPost = await as("bob").collection("posts").insert({ title: "Hi", signature: "Bob B." });
  const aliceInvoice = await as("alice").collection("invoices").insert({ total: 100 });

  const receipt = await erasure.eraseSubject(db, "alice", { requestId: "req-1" });
  assert.deepEqual(receipt.schemas, {
    notes: { deleted: 1, detached: 1 },
    posts: { deleted: 0, detached: 1 },
    invoices: { deleted: 0, detached: 0 },
    ...Object.fromEntries([1, 2, 3, 4].map(i => [`extras${i}`, { deleted: 0, detached: 0 }])),
  });
  assert.equal(receipt.requestId, "req-1");
  assert.equal(receipt.planHash, erasure.erasurePlan.planHash);
  assert.ok(!JSON.stringify(receipt).includes("alice"), "the receipt holds no subject");

  const row = async (table: string, id: string) =>
    (await native(`SELECT author_id, version FROM ${table} WHERE id = ${p(1)}`, [id]))[0];
  assert.equal(await row("notes", aliceNote.id), undefined);
  const kept = await row("notes", bobNote.id);
  assert.deepEqual([kept.author_id, Number(kept.version)], [null, 2]);
  const post = (
    await native(`SELECT author_id, signature, title, version FROM posts WHERE id = ${p(1)}`, [alicePost.id])
  )[0];
  assert.deepEqual(
    { ...post, version: Number(post.version) },
    { author_id: null, signature: null, title: "Hello", version: 2 },
  );
  const other = (await native(`SELECT author_id, signature, version FROM posts WHERE id = ${p(1)}`, [bobPost.id]))[0];
  assert.deepEqual({ ...other, version: Number(other.version) }, { author_id: "bob", signature: "Bob B.", version: 1 });
  assert.equal((await row("invoices", aliceInvoice.id)).author_id, "alice");

  // The same request id returns the stored receipt, not zero counts.
  assert.deepEqual(await erasure.eraseSubject(db, "alice", { requestId: "req-1" }), receipt);
  // A request id is bound to its subject and plan: reuse for another subject runs nothing and is refused.
  const ran: unknown[] = [];
  await assert.rejects(
    erasure.eraseSubject(db, "bob", { requestId: "req-1", onErase: (e: unknown) => void ran.push(e) }),
    { code: "ERASURE_REQUEST_REUSED", status: 412 },
  );
  assert.deepEqual(ran, []);
  assert.equal((await row("notes", bobNote.id)).author_id, null);
  assert.equal((await native(`SELECT count(*) AS n FROM posts WHERE author_id = ${p(1)}`, ["bob"]))[0].n == 1, true);
  const stored = await native("SELECT * FROM _mantle_erasure");
  assert.ok(!JSON.stringify(stored).includes("alice"), "the receipt table holds no subject");
  await native(`UPDATE _mantle_erasure SET plan_hash = ${p(1)} WHERE request_id = ${p(2)}`, ["older", "req-1"]);
  await assert.rejects(erasure.eraseSubject(db, "alice", { requestId: "req-1" }), {
    code: "ERASURE_PLAN_MISMATCH",
    status: 412,
  });

  // A crash between the SQL and onErase: the retry resumes at onErase only.
  await as("carol").collection("notes").insert({ body: "carol" });
  const seen: unknown[] = [];
  await assert.rejects(
    erasure.eraseSubject(db, "carol", {
      requestId: "req-2",
      onErase: () => {
        throw new Error("storage down");
      },
    }),
    /storage down/,
  );
  assert.equal((await native(`SELECT count(*) AS n FROM notes WHERE owner = ${p(1)}`, ["carol"]))[0].n == 0, true);
  // The hook phase stays pending: a retry without the hook is refused and does not complete the receipt.
  await assert.rejects(erasure.eraseSubject(db, "carol", { requestId: "req-2" }), {
    code: "ERASURE_HOOK_PENDING",
    status: 412,
  });
  assert.equal(
    (await native(`SELECT completed_at FROM _mantle_erasure WHERE request_id = ${p(1)}`, ["req-2"]))[0].completed_at,
    null,
  );
  const resumed = await erasure.eraseSubject(db, "carol", {
    requestId: "req-2",
    onErase: (e: unknown) => void seen.push(e),
  });
  assert.deepEqual(seen, [{ subject: "carol", requestId: "req-2" }]);
  assert.deepEqual(resumed.schemas.notes, { deleted: 1, detached: 0 });
  assert.equal(typeof resumed.completedAt, "string");
  await assert.rejects(erasure.eraseSubject(db, "", { requestId: "x" }), { code: "INPUT_VALIDATION_FAILED" });
  // Any subject a caller can carry: host-caller prefixes `host:` to admin-layer user ids of any length.
  const long = "host:" + "a".repeat(251);
  assert.deepEqual((await erasure.eraseSubject(db, long, { requestId: "req-long" })).schemas.invoices, {
    deleted: 0,
    detached: 0,
  });
  return { ok: true };
}
