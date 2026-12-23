/** One table of generic-write scenarios through Admin REST, the singleton MCP handler and the Store: same refusal, same stored row (#2323, #2333). */
import assert from "node:assert/strict";
import { admin as createAdmin } from "../../src/server/index.js";
import { entries, singletonTool } from "../../src/server/entries.js";
import { admin } from "./server-native-scenarios.js";
const schema = (name: string, extra: object = {}) =>
  JSON.stringify({
    apiVersion: "cms.mantle.aotter.net/v2",
    kind: "Schema",
    metadata: { name },
    spec: {
      title: name,
      lifecycle: "publishing",
      publishing: { liveEdits: true },
      schema: {
        type: "object",
        required: ["title", "score"],
        properties: {
          title: { type: "string", nullable: true, minLength: 2 },
          body: { type: "string" },
          score: { type: "integer", nullable: true, readOnly: true, default: 0 },
          mixed: { type: ["string", "integer"] },
          meta: { type: "object" },
          day: { type: "string", format: "date" },
          dueAt: { type: "string", format: "date-time" },
          done: { type: "boolean" },
        },
      },
      ...extra,
    },
  });
/** Owner-scoped, so a reference to it is checked inside the write: `INSERT … SELECT … WHERE EXISTS`. */
const scoped = (name: string, properties: object) =>
  JSON.stringify({
    apiVersion: "cms.mantle.aotter.net/v2",
    kind: "Schema",
    metadata: { name },
    spec: {
      title: name,
      lifecycle: "operational",
      scope: "owner = auth.uid()",
      indexes: [["owner"]],
      schema: { type: "object", required: ["owner"], properties: { owner: { type: "string" }, ...properties } },
    },
  });
export const writeContractManifest = [
  schema("posts"),
  schema("pages", { publishing: undefined }),
  schema("home", { singleton: true }),
  scoped("clients", { name: { type: "string" } }),
  scoped("tasks", {
    client: { type: "string", "x-mantle-ref": "clients" },
    label: { type: "string" },
    n: { type: "integer" },
    r: { type: "number" },
    ok: { type: "boolean" },
    day: { type: "string", format: "date" },
    at: { type: "string", format: "date-time" },
    mixed: { type: ["string", "integer"] },
  }),
  JSON.stringify({
    apiVersion: "cms.mantle.aotter.net/v2",
    kind: "Schema",
    metadata: { name: "leases" },
    spec: {
      title: "Leases",
      lifecycle: "operational",
      ttl: { field: "expiresAt", expireAfterSeconds: 0 },
      schema: {
        type: "object",
        properties: { n: { type: "integer" }, expiresAt: { type: "string", format: "date-time" } },
      },
    },
  }),
].join("\n---\n");

type Outcome = { code?: string; fields?: Record<string, unknown> };
type Write = (id: string, set: object, lock: number) => Promise<unknown>;
/** `exec` runs a statement outside the row rules, for state no supported write produces. */
export async function verifyWriteContract(
  bindings: any,
  store: (db: any, caller: any) => any,
  db: any,
  exec: (sql: string) => Promise<unknown>,
) {
  const spec = (name: string) => bindings.schemas.find((s: any) => s.name === name);
  const fetch = createAdmin(bindings.metadata, bindings.views, bindings.operations, {
    db: () => db,
    caller: () => admin,
    routes: entries(bindings.schemas, bindings.adapter),
  });
  const ask = async (path: string, method: string, body?: object) => {
    const response = (await fetch(
      new Request("https://app.test/admin/api" + path, {
        method,
        headers: { origin: "https://app.test" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      {},
    ))!;
    const result: any = await response.json();
    if (response.status !== 200) throw { ...result.error, status: response.status };
    return result.entry ?? result;
  };
  const outcome = async (run: () => unknown): Promise<Outcome> => {
    try {
      await run();
      return {};
    } catch (error: any) {
      // REST spreads `fields` into the error body; the Store keeps them apart
      const { kind, lock, verb, message } = { ...error, ...error.fields };
      return { code: error.code, ...(kind === "lock" ? { fields: { kind, lock, verb, message } } : {}) };
    }
  };
  const at = (name: string, id: string, action = "") => `/entries/${id}${action}?collection=${name}`;
  const collection = (name: string) => store(db, admin).collection(name);
  const read = (name: string, id: string) =>
    name === "home" ? collection("home").get() : collection(name).findById(id);
  const writers: Record<string, { schema: (live: boolean) => string; write: (name: string) => Write }> = {
    "Admin REST": {
      schema: live => (live ? "posts" : "pages"),
      write: name => (id, data, expectedVersion) => ask(at(name, id), "PATCH", { data, expectedVersion }),
    },
    Store: {
      schema: live => (live ? "posts" : "pages"),
      write: name => async (id, set, lock) => await collection(name).update(id, set, { lock }),
    },
    "Store batch": {
      schema: live => (live ? "posts" : "pages"),
      write: name => (id, set, lock) => {
        const app = store(db, admin);
        return app.batch([app.collection(name).update(id, set, { lock })]);
      },
    },
    "system Store": {
      schema: live => (live ? "posts" : "pages"),
      write: name => async (id, set, lock) =>
        await store(db, { kind: "system", reason: "test" }).collection(name).update(id, set, { lock }),
    },
    "singleton MCP": {
      schema: () => "home",
      write: name => (_id, data, expectedVersion) =>
        singletonTool(spec(name), bindings.adapter, db, admin, { data, expectedVersion }),
    },
    "singleton Store": {
      schema: () => "home",
      write: name => async (_id, set, lock) => await collection(name).update(set, { lock }),
    },
  };
  /** A fresh row in `status`, as version 1 (draft) or 2. */
  const row = async (name: string, status: "draft" | "published" | "archived", data: object = {}) => {
    if (name === "home") await exec("DELETE FROM home");
    const draft = await ask("/entries", "POST", { collection: name, data: { title: "Title", body: "body", ...data } });
    if (status !== "draft") await ask(at(name, draft.id, status === "published" ? "/publish" : "/archive"), "POST", {});
    return read(name, draft.id);
  };
  const DRAFTS = "Only drafts may be edited. Unpublish or restore the entry first.",
    RESTORE = "Restore the archived entry before editing.",
    locked = (verb: string, message: string): Outcome => ({
      code: "CONFLICT",
      fields: { kind: "lock", lock: "publishing", verb, message },
    });
  const invalid: Outcome = { code: "INPUT_VALIDATION_FAILED" },
    stale: Outcome = { code: "CONFLICT" };
  const table: [
    label: string,
    status: "draft" | "published" | "archived",
    set: object,
    expected: Outcome,
    o?: { stale?: true; live?: false },
  ][] = [
    ["clear a required nullable field on a live row", "published", { title: null }, invalid],
    ["clear it beside a valid change", "published", { title: null, body: "x" }, invalid],
    ["clear an optional field on a live row", "published", { body: null }, {}],
    ["clear a required field on a draft", "draft", { title: null }, {}],
    ["edit an archived row", "archived", { body: "x" }, locked("update", RESTORE)],
    ["edit a published row without liveEdits", "published", { body: "x" }, locked("update", DRAFTS), { live: false }],
    [
      "clear a required field without liveEdits",
      "published",
      { title: null },
      locked("update", DRAFTS),
      { live: false },
    ],
    ["write with a stale version", "published", { body: "x" }, stale, { stale: true }],
  ];
  let checks = 0;
  for (const [writer, { schema, write }] of Object.entries(writers))
    for (const [label, status, set, expected, o] of table) {
      const name = schema(o?.live !== false);
      if (o?.live === false && name === "home") continue; // the singleton fixture has liveEdits
      const before = await row(name, status),
        actual = await outcome(() => write(name)(before.id, set, before.version - (o?.stale ? 1 : 0))),
        after = await read(name, before.id);
      assert.deepEqual(actual, expected, `${writer}: ${label}`);
      if (expected.code) assert.deepEqual(after, before, `${writer}: ${label} left the row alone`);
      else
        assert.deepEqual(
          { ...after, updated_at: 0 },
          { ...before, ...set, version: before.version + 1, updated_at: 0 },
          `${writer}: ${label}`,
        );
      checks++;
    }

  // delete: a published row is unpublished first, whoever asks; its lock hint says the same as the refusal
  const live = await row("posts", "published"),
    unpublish = locked("delete", "Unpublish before deleting this entry.");
  assert.deepEqual(await outcome(() => ask(at("posts", live.id), "DELETE")), unpublish);
  assert.deepEqual(
    await outcome(async () => await collection("posts").delete(live.id, { lock: live.version })),
    unpublish,
  );
  assert.equal((await ask(at("posts", live.id), "GET")).locks.delete.message, unpublish.fields!.message);
  const archived = await row("posts", "archived");
  assert.deepEqual(await ask(at("posts", archived.id), "DELETE"), { affected: 1 });
  assert.equal(await read("posts", archived.id), null);

  // publish names the missing field, not a conflict to reload
  const incomplete = await row("posts", "draft", { title: null });
  assert.equal(incomplete.title, null);
  assert.deepEqual(await outcome(() => ask(at("posts", incomplete.id, "/publish"), "POST", {})), invalid);
  assert.equal((await read("posts", incomplete.id)).status, "draft");

  // A row published before its field was required: Admin shows and checks the whole row, the Store only what is written (ADR-0032).
  const legacy = await row("posts", "published");
  await exec(`UPDATE posts SET title = NULL WHERE id = '${legacy.id}'`);
  const body = { body: "y" };
  assert.deepEqual(await outcome(() => writers["Admin REST"]!.write("posts")(legacy.id, body, 2)), invalid);
  assert.deepEqual(await outcome(() => writers.Store!.write("posts")(legacy.id, body, 2)), {});
  assert.equal(
    (await ask(at("posts", legacy.id), "PATCH", { data: { title: "Filled" }, expectedVersion: 3 })).data.title,
    "Filled",
  );

  // the same for a server-maintained field, which no editor can fill: it does not block an edit
  const served = await row("posts", "published");
  await exec(`UPDATE posts SET score = NULL WHERE id = '${served.id}'`);
  assert.equal((await ask(at("posts", served.id), "PATCH", { data: body, expectedVersion: 2 })).data.body, "y");

  // a version the Store cannot return is refused before the write, not after it
  const last = await row("posts", "draft");
  await exec(`UPDATE posts SET version = 9007199254740991 WHERE id = '${last.id}'`);
  assert.deepEqual(
    await outcome(() => ask(at("posts", last.id), "PATCH", { data: body, expectedVersion: 9007199254740991 })),
    stale,
  );
  assert.equal((await read("posts", last.id)).body, "body");

  // Input boundaries check more than the Store does: a format such as minLength, and the version before the data.
  const short = await row("posts", "published"),
    admins = writers["Admin REST"]!.write("posts"),
    stores = writers.Store!.write("posts");
  assert.deepEqual(await outcome(() => admins(short.id, { title: "x" }, 2)), invalid);
  assert.deepEqual(await outcome(() => admins(short.id, { title: null }, 1)), stale);
  assert.deepEqual(await outcome(() => stores(short.id, { title: null }, 1)), invalid);
  assert.deepEqual(await outcome(() => stores(short.id, { title: "x" }, 2)), {});

  // authored values keep their type through the Store, a scalar of a mixed (JSON) field included
  const values = {
    meta: { a: [1, "two"] },
    day: "2026-01-02",
    dueAt: "2026-01-02T03:04:05.678Z",
    done: true,
    body: "",
  };
  for (const mixed of ["text", "7", 7]) {
    const created = await ask("/entries", "POST", { collection: "posts", data: { title: "Types", mixed, ...values } }),
      typed = { ...values, dueAt: "2026-01-02T03:04:05.678000Z", title: "Types", score: 0, mixed };
    assert.deepEqual(created.data, typed);
    const patched = await ask(at("posts", created.id), "PATCH", {
      data: { mixed: "changed", done: false, meta: {} },
      expectedVersion: 1,
    });
    assert.deepEqual(patched.data, { ...typed, mixed: "changed", done: false, meta: {} });
    assert.deepEqual((await ask(at("posts", created.id), "GET")).data, patched.data);
  }

  // every type beside a checked reference, where PostgreSQL infers each parameter from its column
  const client = await ask("/entries", "POST", { collection: "clients", data: { name: "c" } }),
    task = {
      client: client.id,
      label: "l",
      n: Number.MAX_SAFE_INTEGER,
      r: 7,
      ok: false,
      day: "2026-01-02",
      at: "2026-01-02T03:04:05.678000Z",
      mixed: "m",
    };
  const added = await ask("/entries", "POST", { collection: "tasks", data: task });
  assert.deepEqual(added.data, task);
  const moved = { ...task, label: "", n: 3_000_000_000, r: 1.5, ok: true, mixed: 1 };
  assert.deepEqual((await ask(at("tasks", added.id), "PATCH", { data: moved, expectedVersion: 1 })).data, moved);
  assert.deepEqual(
    await outcome(() => ask(at("tasks", added.id), "PATCH", { data: { client: "none" }, expectedVersion: 2 })),
    { code: "CONFLICT" },
  );
  // an int8 past 2^53, which only SQL can write, is never answered rounded
  await exec(`UPDATE tasks SET n = 9007199254740993 WHERE id = '${added.id}'`);
  const big = await ask(at("tasks", added.id), "PATCH", { data: { label: "big" }, expectedVersion: 2 });
  assert.equal(big.data.n, "9007199254740993");

  // nor when the write itself hides the row from the re-read that recovers the exact value
  const exact = "9007199254740993",
    lease = await ask("/entries", "POST", {
      collection: "leases",
      data: { n: 1, expiresAt: "2099-01-01T00:00:00Z" },
    });
  await exec(`UPDATE leases SET n = ${exact} WHERE id = '${lease.id}'`);
  const expired = await ask(at("leases", lease.id), "PATCH", {
    data: { expiresAt: "2000-01-01T00:00:00Z" },
    expectedVersion: 1,
  });
  assert.deepEqual([expired.id, Number(expired.version)], [lease.id, 2]);
  if (expired.data) assert.equal(expired.data.n, exact);
  // shown again, the stored value is still exact
  const other = await ask("/entries", "POST", { collection: "leases", data: { expiresAt: "2099-01-01T00:00:00Z" } });
  await exec(
    `UPDATE leases SET expiresat = (SELECT expiresat FROM leases WHERE id = '${other.id}') WHERE version = 2 AND n = ${exact}`,
  );
  assert.equal((await ask(at("leases", lease.id), "GET")).data.n, exact);

  // an undeclared key is refused whatever its value, alone or beside a valid edit
  for (const [name, edit] of [
    ["clients", { name: "edited" }],
    ["posts", { body: "edited" }],
  ] as const) {
    const { id } = name === "posts" ? await row(name, "draft") : client,
      before = await read(name, id);
    for (const data of [{ typo: null }, { ...edit, typo: null }, { typo: 1 }, { constructor: null }]) {
      await assert.rejects(ask(at(name, id), "PATCH", { data, expectedVersion: 1 }), {
        status: 400,
        code: "INPUT_VALIDATION_FAILED",
      });
      assert.deepEqual(await read(name, id), before);
    }
  }

  // a table column the Schema does not declare stays out of a write's response, as it does out of a read's
  await exec("ALTER TABLE posts ADD COLUMN dropped text DEFAULT 'secret'");
  const fresh = await row("posts", "draft"),
    renamed = await ask(at("posts", fresh.id), "PATCH", { data: { title: "Renamed" }, expectedVersion: 1 });
  assert.deepEqual(renamed.data, (await ask(at("posts", fresh.id), "GET")).data);
  assert.ok(!("dropped" in renamed.data));
  return { ok: true, checks };
}
