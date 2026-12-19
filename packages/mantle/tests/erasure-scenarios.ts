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

const ref = (to: unknown) => ({ type: ["string", "null"], "x-mantle-ref": to });
/**
 * Rows other people wrote about the subject's rows (#2312): tickets the subject owns; staff requests about them; notes on
 * those requests (two hops; the ticket link is ignored); reviews detached through a unique code; partitioned case notes.
 */
export const followManifest = [
  schema("tickets", {
    title: "Tickets",
    lifecycle: "operational",
    scope: "owner = auth.uid()",
    indexes: [["owner"]],
    erasure: { action: "delete" },
    schema: {
      type: "object",
      required: ["owner", "subject"],
      properties: { owner: { type: "string" }, subject: { type: "string" } },
    },
  }),
  schema("requests", {
    title: "Requests",
    uniqueIndexes: [["code"]],
    erasure: { action: "delete", follow: ["ticket"] },
    schema: { type: "object", required: ["code"], properties: { code: { type: "string" }, ticket: ref("tickets") } },
  }),
  schema("request_notes", {
    title: "Request notes",
    erasure: { action: "delete", follow: ["request"], ignore: { ticket: "The ticket link does not decide erasure." } },
    schema: {
      type: "object",
      properties: { request: ref("requests"), ticket: ref("tickets"), body: { type: ["string", "null"] } },
    },
  }),
  schema("reviews", {
    title: "Reviews",
    checks: ["comment IS NOT NULL OR rating IS NULL"],
    erasure: { action: "detach", anonymize: ["comment"], follow: ["request", "ticket"] },
    schema: {
      type: "object",
      properties: {
        request: ref({ schema: "requests", field: "code" }),
        ticket: ref("tickets"),
        comment: { type: ["string", "null"] },
        rating: { type: ["integer", "null"] },
      },
    },
  }),
  schema("cases", {
    title: "Cases",
    scope: "org IN auth.user('org')",
    indexes: [["org"]],
    erasure: { action: "delete" },
    schema: { type: "object", required: ["org"], properties: { org: { type: "string" } } },
  }),
  schema("case_notes", {
    title: "Case notes",
    scope: "team IN auth.user('org')",
    indexes: [["team"]],
    erasure: { action: "delete", follow: ["parent"] },
    schema: { type: "object", required: ["team"], properties: { team: { type: "string" }, parent: ref("cases") } },
  }),
].join("\n---\n");

/** `followManifest` on one target: what follows a deleted row goes with it, other owners' and partitions' rows stay. */
export async function verifyFollow(
  app: any,
  erasure: any,
  db: any,
  native: (sql: string, values?: unknown[]) => Promise<any[]>,
  sqlite: boolean,
): Promise<{ ok: true }> {
  const p = (n: number) => (sqlite ? `?${n}` : `$${n}`);
  const as = (id: string) => app.store(db, userCaller({ id, org: ["o1", "o2"] }, { fields: app.userFields }));
  /** A row written by `author`; references are set afterwards, as a trusted import would. */
  const put = async (
    table: string,
    author: string,
    values: Record<string, unknown>,
    refs: Record<string, unknown> = {},
  ) => {
    const { id } = await as(author).collection(table).insert(values);
    for (const [column, value] of Object.entries(refs))
      await native(`UPDATE ${table} SET ${column} = ${p(1)} WHERE id = ${p(2)}`, [value, id]);
    return id as string;
  };
  const get = async (table: string, id: string, columns = "author_id, version") => {
    const row = (await native(`SELECT ${columns} FROM ${table} WHERE id = ${p(1)}`, [id]))[0];
    return row && { ...row, version: Number(row.version) };
  };

  // A failed statement rolls the whole erasure back: mallory's review cannot lose its comment while it has a rating.
  const tM = await put("tickets", "mallory", { subject: "refund" });
  const rM = await put("requests", "staff", { code: "RM" }, { ticket: tM });
  const nM = await put("request_notes", "staff", { body: "refund note" }, { request: rM });
  const vM = await put("reviews", "staff", { comment: "slow", rating: 2 }, { request: "RM" });
  await assert.rejects(erasure.eraseSubject(db, "mallory", { requestId: "req-m" }));
  // The note's DELETE ran before the review's UPDATE failed: it is back.
  assert.ok((await get("tickets", tM)) && (await get("requests", rM)) && (await get("request_notes", nM)));
  assert.deepEqual(await native(`SELECT * FROM _mantle_erasure WHERE request_id = ${p(1)}`, ["req-m"]), []);
  await native(`UPDATE reviews SET rating = NULL WHERE id = ${p(1)}`, [vM]);
  const mallory = await erasure.eraseSubject(db, "mallory", { requestId: "req-m" });
  assert.deepEqual(
    [mallory.schemas.requests.deleted, mallory.schemas.request_notes.deleted, mallory.schemas.reviews.detached],
    [1, 1, 1],
  );
  assert.equal(await get("request_notes", nM), undefined);

  const tA = await put("tickets", "alice", { subject: "mine" });
  const tB = await put("tickets", "bob", { subject: "bob's" });
  await native(`UPDATE tickets SET author_id = ${p(1)} WHERE id = ${p(2)}`, ["alice", tB]);
  const rA = await put("requests", "staff", { code: "RA" }, { ticket: tA });
  const rB = await put("requests", "staff", { code: "RB" }, { ticket: tB });
  const rNull = await put("requests", "staff", { code: "RN" });
  const rDangling = await put("requests", "staff", { code: "RD" }, { ticket: "gone" });
  const rAlice = await put("requests", "alice", { code: "RX" });
  const nA = await put("request_notes", "staff", { body: "about alice" }, { request: rA });
  const nB = await put("request_notes", "staff", { body: "bob" }, { request: rB, ticket: tA });
  const nAlice = await put("request_notes", "alice", { body: "hers" }, { request: rB });
  const vA = await put("reviews", "staff", { comment: "about alice" }, { request: "RA" });
  const vBoth = await put("reviews", "alice", { comment: "hers" }, { request: "RA" });
  const vDirect = await put("reviews", "alice", { comment: "on bob's" }, { request: "RB" });
  const vB = await put("reviews", "staff", { comment: "bob" }, { request: "RB" });
  const vTicket = await put("reviews", "staff", { comment: "on the ticket" }, { request: "RB", ticket: tA });
  const cA = await put("cases", "alice", { org: "o1" });
  const kA = await put("case_notes", "staff", { team: "o1" }, { parent: cA });
  const kOther = await put("case_notes", "staff", { team: "o2" }, { parent: cA });

  // The hook fails once: the retry finds the stored counts and runs only the hook.
  let failed = false;
  const onErase = () => {
    if (failed) return;
    failed = true;
    throw new Error("storage down");
  };
  await assert.rejects(erasure.eraseSubject(db, "alice", { requestId: "req-f", onErase }), /storage down/);
  const receipt = await erasure.eraseSubject(db, "alice", { requestId: "req-f", onErase });
  assert.deepEqual(receipt.schemas, {
    tickets: { deleted: 1, detached: 1 },
    requests: { deleted: 2, detached: 0 },
    request_notes: { deleted: 2, detached: 0 },
    reviews: { deleted: 0, detached: 4 },
    cases: { deleted: 1, detached: 0 },
    case_notes: { deleted: 1, detached: 0 },
  });
  assert.deepEqual(await erasure.eraseSubject(db, "alice", { requestId: "req-f" }), receipt);

  const gone: [string, string][] = [
    ["tickets", tA],
    ["requests", rA],
    ["requests", rAlice],
    ["request_notes", nA],
    ["request_notes", nAlice],
    ["cases", cA],
    ["case_notes", kA],
  ];
  for (const [table, id] of gone) assert.equal(await get(table, id), undefined, `${table} ${id} is deleted`);
  // Another owner's ticket and what points at it, NULL and dangling references, the ignored link, the other partition.
  assert.deepEqual(await get("tickets", tB), { author_id: null, version: 2 });
  for (const id of [rB, rNull, rDangling])
    assert.deepEqual(await get("requests", id), { author_id: "staff", version: 1 });
  assert.deepEqual(await get("request_notes", nB), { author_id: "staff", version: 1 });
  assert.deepEqual(await get("case_notes", kOther), { author_id: "staff", version: 1 });
  // Reached through a reference the author stays; matched both ways, everything matched is cleared and version bumps once.
  const review = (id: string) => get("reviews", id, "author_id, request, comment, version");
  assert.deepEqual(await review(vA), { author_id: "staff", request: null, comment: null, version: 2 });
  assert.deepEqual(await review(vBoth), { author_id: null, request: null, comment: null, version: 2 });
  assert.deepEqual(await review(vDirect), { author_id: null, request: "RB", comment: null, version: 2 });
  assert.deepEqual(await review(vB), { author_id: "staff", request: "RB", comment: "bob", version: 1 });
  // Two followed fields: only the one that matched is cleared.
  assert.deepEqual(await get("reviews", vTicket, "author_id, request, ticket, comment, version"), {
    author_id: "staff",
    request: "RB",
    ticket: null,
    comment: null,
    version: 2,
  });
  return { ok: true };
}
