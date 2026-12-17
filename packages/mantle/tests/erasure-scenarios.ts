/** Account erasure (ADR-0050) on every native target: the same manifests and oracle. */
import assert from "node:assert/strict";
import { userCaller } from "../src/kernel/user-caller.js";

const schema = (name: string, spec: Record<string, unknown>) =>
  JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind: "Schema", metadata: { name }, spec });
/** Owner-scoped notes are deleted, shared posts detached (signature cleared), invoices retained. */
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
  const resumed = await erasure.eraseSubject(db, "carol", {
    requestId: "req-2",
    onErase: (e: unknown) => void seen.push(e),
  });
  assert.deepEqual(seen, [{ subject: "carol", requestId: "req-2" }]);
  assert.deepEqual(resumed.schemas.notes, { deleted: 1, detached: 0 });
  assert.equal(typeof resumed.completedAt, "string");
  await assert.rejects(erasure.eraseSubject(db, "", { requestId: "x" }), { code: "INPUT_VALIDATION_FAILED" });
  return { ok: true };
}
