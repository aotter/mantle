import { sdkFixtureCaller as fixtureCaller } from "../../../mantle/tests/apps/fixtures.js";
import { test, expect } from "bun:test";
import { admin as adminFunction, type Route, type Metadata } from "../../src/server/index.js";
import { entries, type EntrySchema } from "../../src/server/entries.js";
import { ContractError, type Caller, type Row, type Target } from "@aotter/mantle/contracts";
import type { NativeCollection, NativeAdapter } from "../../src/server/native.js";
const mode = {
  projection: "id, version, title",
  from: "FROM fixture",
  policy: "",
  binds: [],
};
const compiled: NativeCollection = {
  path: "admin/entries",
  marker: "@value",
  id: "id",
  cursorAliases: [
    { name: "_cursor0", sql: "_cursor0" },
    { name: "_cursor1", sql: "_cursor1" },
  ],
  fields: { id: { expression: "id", value: "@value", wire: "id", kind: "text", nullable: false } },
  orderFields: ["id"],
  caller: mode,
  trusted: mode,
  statistics: { time: "created_at", subtype: "NULL", rowsAlias: { name: "_statistics", sql: "_statistics" } },
};
const unused: NativeAdapter<{}> = {
  sqlite: true,
  values: {},
  param: n => "?" + n,
  escapeLike: value => value,
  read: () => {
    throw Error("unexpected read");
  },
};
/** A Schema whose generated Store must not be reached. */
const noWrites: EntrySchema["store"] = async () => {
  throw Error("unexpected write");
};
/** A generated Store whose every write runs `write` with the lock and the values. */
const storeOf =
  (write: (lock: unknown, values: Row) => Row): EntrySchema["store"] =>
  async () => ({
    insert: async values => write(undefined, values),
    update: async (_id, values, { lock }) => write(lock, values),
    delete: async (_id, { lock }) => void write(lock, {}),
  });
const admin: Caller = fixtureCaller({
  kind: "user",
  subject: "a",
  role: "admin",
  admin: true,
  scopes: [],
  credential: "session",
  credentialId: null,
  clientId: null,
});
const metadata: Metadata = { collections: [], views: [], operations: [], webmcp: { tools: [], routes: {} } };
function fixture(routes: readonly Route<{}, {}>[] = []) {
  let caller: Caller = admin,
    resolves = 0,
    providers = 0;
  const fetch = adminFunction(metadata, [], [], {
    db: () => {
      providers++;
      return {};
    },
    caller: () => {
      resolves++;
      return caller;
    },
    routes,
  });
  const ask = (path: string, method = "GET", raw?: string, headers: Record<string, string> = {}) =>
    fetch(
      new Request("https://app.test/admin/api" + path, {
        method,
        body: raw,
        headers: { origin: "https://app.test", ...headers },
      }),
      {},
    );
  return { fetch, ask, caller: (c: Caller) => (caller = c), resolves: () => resolves, providers: () => providers };
}
test("admin session gate and builtin JSON byte limits precede database providers", async () => {
  let writes = 0;
  const f = fixture([
    {
      method: "PATCH",
      path: "/save",
      run: c => {
        writes++;
        const db = c.db;
        expect(c.db).toBe(db);
        return c.input;
      },
    },
  ]);
  f.caller({ kind: "anonymous" });
  expect((await f.ask("/save", "PATCH", "{"))?.status).toBe(401);
  f.caller(fixtureCaller({ ...admin, kind: "user", credential: "api-key" }));
  expect((await f.ask("/save", "PATCH", "{}"))?.status).toBe(403);
  f.caller(admin);
  expect((await f.ask("/save", "PATCH", "{}", { origin: "https://foreign.test" }))?.status).toBe(403);
  expect((await f.ask("/save", "PATCH", "{}", { "content-length": "1000001" }))?.status).toBe(400);
  expect((await f.ask("/save", "PATCH", JSON.stringify({ data: "x".repeat(1000001) })))?.status).toBe(400);
  expect(f.providers()).toBe(0);
  expect(writes).toBe(0);
  const before = f.resolves();
  expect(await (await f.ask("/save", "PATCH", '{"ok":1}'))?.json()).toEqual({ ok: 1 });
  expect(f.resolves() - before).toBe(1);
  expect(f.providers()).toBe(1);
  const wrong = await f.ask("/save");
  expect(wrong?.status).toBe(405);
  expect(wrong?.headers.get("allow")).toBe("PATCH");
  expect((await f.ask("/%73ave/", "PATCH", "{}"))?.status).toBe(200);
  expect((await f.ask("/save%2fhidden"))?.status).toBe(400);
  expect((await f.ask("/entries/%E0%A4"))?.status).toBe(400);
  expect(await f.fetch(new Request("https://app.test/admin/assets/app.js"), {})).toBeUndefined();
});
test("a refused Admin request leaves no unread body for the next request", async () => {
  const f = fixture([{ method: "PATCH", path: "/save", run: c => c.input }]);
  const refused = async (status: number, method = "PATCH", path = "/save", headers: Record<string, string> = {}) => {
    const request = new Request("https://app.test/admin/api" + path, {
      method,
      body: "x".repeat(2048),
      headers: { origin: "https://app.test", ...headers },
    });
    expect((await f.fetch(request, {}))?.status).toBe(status);
    expect(request.bodyUsed).toBe(true);
  };
  f.caller({ kind: "anonymous" });
  await refused(401);
  f.caller(fixtureCaller({ ...admin, kind: "user", credential: "api-key" }));
  await refused(403);
  f.caller(admin);
  await refused(403, "PATCH", "/save", { origin: "https://foreign.test" });
  await refused(405, "POST");
  await refused(404, "POST", "/nowhere");
});
test("empty Schema declarations emit no entry routes and bootstrap does no row queries", async () => {
  expect(entries([], unused)).toEqual([]);
  const f = fixture();
  const result = await (await f.ask("/bootstrap"))?.json();
  expect(result.collections).toEqual([]);
  expect(result.webmcp).toEqual({ tools: [], routes: {} });
  expect(result).not.toHaveProperty("entries");
  expect((await f.ask("/entries"))?.status).toBe(404);
});
test("site info carries no extension or navGroups fields", async () => {
  const f = fixture();
  const site = await (await f.ask("/site"))?.json();
  expect(site).toMatchObject({ capabilities: expect.any(Object) });
  for (const removed of ["extensions", "navGroups"]) expect(site).not.toHaveProperty(removed);
});
test("generated Procedure callbacks retain native OCC locks, reject system fields and reuse RETURNING row", async () => {
  const row = {
    id: "a",
    version: "9007199254740989",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    title: "old",
  };
  let reads = 0,
    writes = 0,
    lock: unknown;
  const schema: EntrySchema = {
    binding: compiled,
    name: "posts",
    descriptor: { name: "posts" },
    publishing: false,
    readOnly: false,
    fields: { title: "title" },
    defaults: {},
    query: () => ({ input: {}, order: "id:asc" }),
    validate: d => d,
    values: d => d,
    row: r => r,
    store: storeOf((given, values) => {
      writes++;
      lock = given;
      return { ...row, ...values, version: "9007199254740990" };
    }),
  };

  const adapter: NativeAdapter<{}> = {
    ...unused,
    read: () => {
      reads++;
      return [row];
    },
  };
  const f = fixture(entries([schema], adapter));
  const response = await f.ask(
    "/entries/a?collection=POSTS",
    "PATCH",
    JSON.stringify({ expectedVersion: row.version, data: { title: "new" } }),
  );
  expect(response?.status).toBe(200);
  expect(lock).toBe(row.version);
  expect([reads, writes]).toEqual([1, 1]);
  expect((await response?.json()).entry.data.title).toBe("new");
  expect(
    (
      await f.ask(
        "/entries/a?collection=posts",
        "PATCH",
        JSON.stringify({ expectedVersion: 1, data: { title: "new" } }),
      )
    )?.status,
  ).toBe(409);
  expect(writes).toBe(1);
  // the Store cannot answer with a version past 2^53: refused before the write
  row.version = "9007199254740993";
  const past = JSON.stringify({ expectedVersion: row.version, data: { title: "new" } });
  expect((await f.ask("/entries/a?collection=posts", "PATCH", past))?.status).toBe(409);
  expect(writes).toBe(1);
  expect((await f.ask("/entries", "POST", JSON.stringify({ collection: "posts", data: { version: 1 } })))?.status).toBe(
    400,
  );
});
test("a read-only Schema refuses generic writes with 403, not a version conflict, before reading or writing", async () => {
  const row = { id: "a", version: 1, title: "old" };
  let reads = 0,
    writes = 0;
  const schema: EntrySchema = {
    binding: compiled,
    name: "requests",
    descriptor: { name: "requests" },
    publishing: false,
    readOnly: true,
    fields: { title: "title" },
    defaults: {},
    query: () => ({ input: {}, order: "id:asc" }),
    validate: d => d,
    values: d => d,
    row: r => r,
    store: storeOf(() => (writes++, row)),
  };
  const adapter: NativeAdapter<{}> = {
    ...unused,
    read: () => {
      reads++;
      return [row];
    },
  };
  const f = fixture(entries([schema], adapter));
  for (const [path, method, body, noun] of [
    ["/entries/a?collection=requests", "PATCH", { expectedVersion: 1, data: { title: "new" } }, "record"],
    ["/entries/a?collection=requests", "DELETE", undefined, "record"],
    ["/entries", "POST", { collection: "requests", data: { title: "new" } }, "collection"],
  ] as const) {
    const response = await f.ask(path, method, body && JSON.stringify(body));
    expect(response?.status).toBe(403);
    expect((await response?.json()).error).toEqual({
      code: "AUTH_DENIED",
      message: `This ${noun} is read-only; use its operations.`,
      path: "admin/entries",
    });
  }
  expect([reads, writes]).toEqual([0, 0]);
  expect((await f.ask("/entries/a?collection=requests"))?.status).toBe(200);
});

test("creation statistics validates primary collection and presets before storage and preserves v0.1 bucket DTO", async () => {
  const args: any[] = [];
  const schema: EntrySchema = {
    binding: compiled,
    name: "posts",
    primary: true,
    publishing: false,
    readOnly: false,
    descriptor: { name: "posts" },
    fields: {},
    defaults: {},
    query: () => ({ input: {}, order: "id:asc" }),
    row: r => r,
    store: noWrites,
    values: d => d,
    validate: d => d,
  };
  const adapter: NativeAdapter<{}> = {
    ...unused,
    read: (_db, _sql, values) => {
      const [from, to, bucketMs] = values.map(value => Number(value) / 1000);
      args.push({ from, to, bucketMs });
      return [
        { bucket: -1, subtype: null, count: 9 },
        { bucket: 0, subtype: null, count: 2 },
      ];
    },
  };
  const child = { ...schema, name: "children", primary: false };
  const f = fixture(entries([schema, child], adapter));
  for (const path of [
    "/collections/posts/statistics?range=all",
    "/collections/posts/statistics?range=toString",
    "/collections/posts/statistics?range=__proto__",
  ]) {
    expect((await f.ask(path))?.status).toBe(400);
  }
  for (const path of ["/collections/missing/statistics", "/collections/children/statistics"]) {
    expect((await f.ask(path))?.status).toBe(404);
  }
  expect(f.providers()).toBe(0);
  expect(args).toHaveLength(0);
  for (const [range, duration, bucketMs] of [
    ["1h", 3600000, 300000],
    ["24h", 86400000, 3600000],
    ["7d", 604800000, 21600000],
    ["20d", 1728000000, 86400000],
  ] as const) {
    const response = await f.ask(`/collections/posts/statistics?range=${range}`),
      data = await response!.json();
    expect(data.to - data.from).toBe(duration);
    expect(data.bucketMs).toBe(bucketMs);
    expect(data.total).toBe(9);
    expect(data.buckets).toEqual([{ bucket: 0, subtype: null, count: 2 }]);
    expect(response?.headers.get("cache-control")).toBe("private, no-store");
  }
  expect(f.providers()).toBe(4);
  expect(args).toHaveLength(4);
  expect((await (await f.ask("/site"))?.json()).capabilities.statistics).toBe(true);
});

test("developer View preview preserves caller and permission gates without acquiring DB for unavailable Views", async () => {
  let providers = 0,
    reads = 0;
  const view = {
    name: "public-owned",
    allows: (c: Caller) => c.kind === "user" && c.subject === "a",
    query: () => ({ input: {}, limit: 20 }),
    page: async (_db: {}, c: Caller) => {
      expect(c).toBe(admin);
      reads++;
      return { rows: [{ id: "own" }] };
    },
  };
  const fetch = adminFunction({ ...metadata, developerConsole: {} }, [], [], {
    developerViews: [view],
    db: () => {
      providers++;
      return {};
    },
    caller: () => admin,
  });
  const ask = (path: string, method = "GET") =>
    fetch(new Request("https://app.test/admin/api" + path, { method, headers: { origin: "https://app.test" } }), {});
  expect(await (await ask("/developer/views/public-owned"))!.json()).toEqual({ rows: [{ id: "own" }] });
  expect([providers, reads]).toEqual([1, 1]);
  expect(await (await ask("/developer/views/internal"))!.json()).toEqual({ unavailable: true });
  expect(providers).toBe(1);
  const denied = adminFunction({ ...metadata, developerConsole: {} }, [], [], {
    developerViews: [{ ...view, allows: () => false }],
    db: () => {
      throw Error("unauthorized DB acquisition");
    },
    caller: () => admin,
  });
  expect(
    await (await denied(new Request("https://app.test/admin/api/developer/views/public-owned"), {}))!.json(),
  ).toEqual({ unavailable: true });
  for (const path of ["/views/public-owned", "/views/public-owned/export"]) expect((await ask(path))!.status).toBe(404);
  expect(providers).toBe(1);
  expect(await (await ask("/views-manifest"))!.json()).toEqual({ views: [] });
  expect((await ask("/developer/views/public-owned", "POST"))!.status).toBe(405);
  const withoutConsole = fixture();
  expect((await withoutConsole.ask("/developer/views/public-owned"))!.status).toBe(404);
});

test("collection CSV preserves system timestamps as UTC ISO strings instead of UI milliseconds", async () => {
  for (const timestamp of ["2026-10-13T00:00:00.000001Z", null]) {
    const schema: EntrySchema = {
      binding: compiled,
      name: "posts",
      descriptor: { name: "posts" },
      publishing: false,
      readOnly: false,
      fields: { title: "title" },
      defaults: {},
      query: () => ({ input: {}, order: "id:asc" }),
      validate: d => d,
      values: d => d,
      row: r => r,
      store: noWrites,
    };
    const adapter: NativeAdapter<{}> = {
      ...unused,
      read: () => [{ id: "a", version: 1, title: "Hello", updated_at: timestamp }],
    };
    const f = fixture(entries([schema], adapter)),
      text = await (await f.ask("/entries/export?collection=posts"))!.text();
    expect(text).toContain("updated_at");
    if (timestamp !== null) expect(text).toContain(timestamp);
    expect(text).not.toContain("1791849600000");
  }
});

test("Admin target authorization covers Views, Procedures and every generic entry action before storage", async () => {
  const { spyOn } = await import("bun:test");
  type Authorize = import("@aotter/mantle/contracts").Authorize;
  type Target = import("@aotter/mantle/contracts").Target;
  const cases: readonly [Authorize | undefined, number][] = [
    [undefined, 200],
    [() => true, 200],
    [async () => true, 200],
    [() => false, 403],
    [async () => false, 403],
    [() => Promise.reject(Error("denied")), 403],
    [
      () => {
        throw Error("broken");
      },
      500,
    ],
  ];
  const row = { id: "a", version: 1, title: "Old", created_at: 0, updated_at: 0 };
  const schema: EntrySchema = {
    binding: compiled,
    name: "posts",
    primary: true,
    descriptor: { name: "posts" },
    publishing: false,
    readOnly: false,
    fields: { title: "title" },
    defaults: {},
    query: () => ({ input: {}, order: "id:asc" }),
    validate: d => d,
    values: d => d,
    row: r => r,
    store: noWrites,
  };
  const routes: readonly [string, string, object | undefined, Target][] = [
    ["/views/recent", "GET", undefined, { kind: "view", name: "recent" }],
    ["/views/recent/export", "GET", undefined, { kind: "view", name: "recent" }],
    ["/developer/views/recent", "GET", undefined, { kind: "view", name: "recent" }],
    ["/operations/edit", "POST", {}, { kind: "procedure", name: "edit" }],
    ["/entries?collection=POSTS", "GET", undefined, { kind: "schema", name: "posts", action: "read" }],
    ["/entries/a?collection=posts", "GET", undefined, { kind: "schema", name: "posts", action: "read" }],
    ["/entries/export?collection=posts", "GET", undefined, { kind: "schema", name: "posts", action: "read" }],
    [
      "/entries",
      "POST",
      { collection: "POSTS", data: { title: "New" } },
      { kind: "schema", name: "posts", action: "create" },
    ],
    [
      "/entries/a?collection=posts",
      "PATCH",
      { expectedVersion: 1, data: { title: "New" } },
      { kind: "schema", name: "posts", action: "update" },
    ],
    ["/entries/a?collection=posts", "DELETE", undefined, { kind: "schema", name: "posts", action: "delete" }],
    ["/collections/posts/statistics", "GET", undefined, { kind: "schema", name: "posts", action: "read" }],
  ];
  const log = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [authorize, status] of cases)
      for (const [path, method, input, target] of routes) {
        let providers = 0,
          sql = 0,
          handlers = 0,
          authorizations = 0;
        const adapter: NativeAdapter<{}> = {
          ...unused,
          read: () => {
            sql++;
            return [row];
          },
        };
        const written = { ...schema, store: storeOf(() => (sql++, row)) };
        const view = {
          name: "recent",
          allows: () => true,
          query: () => ({ input: {} }),
          page: async () => {
            handlers++;
            return { rows: [row] };
          },
        };
        const operation = {
          name: "edit",
          allows: () => true,
          validate: (r: unknown) => r as Record<string, unknown>,
          run: async () => {
            handlers++;
            return { ok: true };
          },
        };
        const fetch = adminFunction({ ...metadata, developerConsole: {} }, [view], [operation], {
          db: () => {
            providers++;
            return {};
          },
          caller: () => admin,
          developerViews: [view],
          routes: entries([written], adapter),
          ...(authorize
            ? {
                authorize: (t: Target, c: Caller) => {
                  if (++authorizations === 1) expect(t).toEqual(target);
                  else expect(t).toEqual({ kind: "schema", name: "posts", action: "read" });
                  expect(c).toBe(admin);
                  return authorize(t, c);
                },
              }
            : {}),
        });
        const response = await fetch(
          new Request("https://app.test/admin/api" + path, {
            method,
            body: input ? JSON.stringify(input) : undefined,
            headers: { origin: "https://app.test" },
          }),
          {},
        );
        expect(response?.status).toBe(status);
        await response?.text();
        if (status !== 200) {
          expect([providers, sql, handlers]).toEqual([0, 0, 0]);
        } else {
          expect(providers).toBeGreaterThan(0);
          expect(sql + handlers).toBeGreaterThan(0);
        }
        // the route's target first; a returned entry also needs its read
        if (authorize) expect(authorizations).toBeGreaterThanOrEqual(1);
        else expect(authorizations).toBe(0);
      }
    let authorizations = 0;
    const fetch = adminFunction(
      metadata,
      [
        {
          name: "closed",
          allows: () => false,
          query: () => {
            throw Error("query before requires");
          },
          page: async () => {
            throw Error("SQL before requires");
          },
        },
      ],
      [
        {
          name: "closed",
          allows: () => false,
          validate: () => ({}),
          run: async () => {
            throw Error("handler before requires");
          },
        },
      ],
      {
        db: () => {
          throw Error("provider before requires");
        },
        caller: () => admin,
        authorize: () => {
          authorizations++;
          return true;
        },
      },
    );
    for (const [path, method] of [
      ["/views/closed", "GET"],
      ["/operations/closed", "POST"],
    ])
      expect(
        (
          await fetch(
            new Request("https://app.test/admin/api" + path, {
              method,
              headers: { origin: "https://app.test" },
              body: method === "POST" ? "{}" : undefined,
            }),
            {},
          )
        )?.status,
      ).toBe(403);
    expect(authorizations).toBe(0);
  } finally {
    log.mockRestore();
  }
});

test("Admin navigation, bootstrap and developer metadata hide unauthorized targets", async () => {
  type Target = import("@aotter/mantle/contracts").Target;
  const collections = [{ name: "visible" }, { name: "hidden" }];
  const views = collections.map(d => ({
    ...d,
    allows: () => true,
    query: () => ({ input: {} }),
    page: async () => {
      throw Error("metadata SQL");
    },
  }));
  const operations = collections.map(d => ({
    ...d,
    allows: () => true,
    validate: () => ({}),
    run: async () => {
      throw Error("metadata handler");
    },
  }));
  const tools = collections.map(d => ({ name: d.name, target: { kind: "view", name: d.name }, description: d.name }));
  const data: Metadata = {
    collections,
    allCollections: Object.fromEntries(collections.map(d => [d.name, d])),
    views: collections,
    operations: collections,
    webmcp: { tools, routes: { visible: { path: "visible" }, hidden: { path: "hidden" } } },
    developerConsole: {
      dataModel: { schemas: collections, views: collections },
      logic: { procedures: collections, triggers: collections.map(({ name }) => ({ name, target: name })) },
      interfaces: { callable: tools.map(t => ({ ...t, kind: "view", target: t.name })), http: [] },
      graph: { atoms: [], relations: [] },
      operations: {
        schedules: collections.map(({ name }) => ({ id: name })),
        ttlPolicies: [],
        runs: collections.map(({ name }) => ({ scheduleId: name })),
        latestRuns: collections.map(({ name }) => ({ scheduleId: name })),
      },
    },
  };
  const seen: Target[] = [];
  const fetch = adminFunction(data, views, operations, {
    db: () => {
      throw Error("metadata provider");
    },
    caller: () => admin,
    authorize: async target => {
      seen.push(target);
      return target.name === "visible";
    },
  });
  const ask = async (path: string) => {
    const response = await fetch(new Request("https://app.test/admin/api" + path), {});
    expect(response?.status).toBe(200);
    return response!.json();
  };
  const bootstrap = await ask("/bootstrap");
  expect(bootstrap.collections).toEqual([{ name: "visible" }]);
  expect(Object.keys(bootstrap.allCollections)).toEqual(["visible"]);
  expect(bootstrap.views).toEqual([{ name: "visible" }]);
  expect(bootstrap.operations).toEqual([{ name: "visible" }]);
  expect(bootstrap.webmcp.tools.map((t: { name: string }) => t.name)).toEqual(["visible"]);
  expect(Object.keys(bootstrap.webmcp.routes)).toEqual(["visible"]);
  expect((await ask("/collections")).collections).toEqual(bootstrap.collections);
  expect((await ask("/views-manifest")).views).toEqual(bootstrap.views);
  expect((await ask("/operations")).operations).toEqual(bootstrap.operations);
  expect((await ask("/webmcp")).tools).toEqual(bootstrap.webmcp.tools);
  const developer = await ask("/developer-console");
  expect(developer.dataModel.schemas).toEqual([{ name: "visible" }]);
  expect(developer.dataModel.views).toEqual([{ name: "visible" }]);
  expect(developer.logic.procedures).toEqual([{ name: "visible" }]);
  expect(developer.operations.runs).toEqual([{ scheduleId: "visible" }]);
  expect(developer.operations.latestRuns).toEqual([{ scheduleId: "visible" }]);
  expect(seen.some(t => t.kind === "schema" && t.action === "read")).toBe(true);
  const omitted = adminFunction(data, views, operations, {
    db: () => {
      throw Error("metadata provider");
    },
    caller: () => admin,
  });
  expect(
    (await (await omitted(new Request("https://app.test/admin/api/collections"), {}))!.json()).collections,
  ).toEqual(collections);
  // generated output loads the snapshot on the developer-console request only; the response is the same
  let loads = 0;
  const lazy = {
    ...data,
    developerConsole: async () => {
      loads++;
      return data.developerConsole;
    },
  };
  for (const options of [{ authorize: async (target: Target) => target.name === "visible" }, {}]) {
    const f = adminFunction(lazy, views, operations, {
        db: () => {
          throw Error("metadata provider");
        },
        caller: () => admin,
        ...options,
      }),
      get = async (path: string) => (await f(new Request("https://app.test/admin/api" + path), {}))!.json();
    await get("/bootstrap");
    await get("/collections");
    expect(loads).toBe(0);
    expect(await get("/developer-console")).toEqual(options.authorize ? developer : data.developerConsole);
    expect(loads).toBe(1);
    loads = 0;
  }
});

test("entry editor and translation badges do not query denied related collections", async () => {
  let reads = 0;
  const row = { id: "a", version: 1, title: "A", created_at: 0, updated_at: 0 };
  const schema: EntrySchema = {
    binding: compiled,
    name: "posts",
    descriptor: { name: "posts", parent: { collection: "hidden", parentField: "id", childField: "id" } },
    publishing: false,
    readOnly: false,
    fields: { title: "title" },
    defaults: {},
    query: () => ({ input: {}, order: "id:asc" }),
    validate: d => d,
    values: d => d,
    row: r => r,
    store: noWrites,
  };
  const hidden = {
    ...schema,
    name: "hidden",
    descriptor: { name: "hidden", localized: true, translates: { parent: "posts", on: "id" } },
  };
  const adapter: NativeAdapter<{}> = {
    ...unused,
    read: () => {
      reads++;
      return [row];
    },
  };
  const fetch = adminFunction(metadata, [], [], {
    db: () => ({}),
    caller: () => admin,
    routes: entries([schema, hidden], adapter),
    authorize: target => target.name !== "hidden",
  });
  const editor = await (await fetch(new Request("https://app.test/admin/api/entries/a?collection=posts"), {}))!.json();
  expect(editor.parentEntryId).toBeNull();
  expect(editor.related).toEqual([]);
  expect(reads).toBe(1);
  const list = await (await fetch(new Request("https://app.test/admin/api/entries?collection=posts"), {}))!.json();
  expect(list.items[0].translation_locales).toEqual([]);
  expect(reads).toBe(2);
});

test("a 429 from authorize keeps its status and retryAfter on Admin routes; lists hide the target and never fail (#2126)", async () => {
  let reads = 0;
  const row = { id: "a", version: 1, title: "A", created_at: 0, updated_at: 0 };
  const schema = (name: string): EntrySchema => ({
    binding: compiled,
    name,
    descriptor: { name },
    publishing: false,
    readOnly: false,
    fields: { title: "title" },
    defaults: {},
    query: () => ({ input: {}, order: "id:asc" }),
    validate: d => d,
    values: d => d,
    row: r => r,
    store: noWrites,
  });
  const view = (name: string): any => ({
    name,
    allows: () => true,
    query: () => ({ input: {} }),
    page: async () => {
      reads++;
      return { rows: [{ n: 1 }] };
    },
  });
  const error = { code: "RATE_LIMITED", message: "Slow down.", path: "admin", retryAfter: 9 };
  const fetch = adminFunction(
    {
      ...metadata,
      collections: [{ name: "posts" }, { name: "notes" }],
      views: [{ name: "busy" }, { name: "calm" }],
    },
    [view("busy"), view("calm")],
    [],
    {
      db: () => ({}),
      caller: () => admin,
      routes: entries([schema("posts"), schema("notes")], {
        ...unused,
        read: () => {
          reads++;
          return [row];
        },
      }),
      authorize: async target =>
        target.name === "posts" || target.name === "busy"
          ? Promise.reject(
              new ContractError(error.code, error.message, error.path, { status: 429, fields: { retryAfter: 9 } }),
            )
          : true,
    },
  );
  const ask = async (path: string) => {
    const response = (await fetch(new Request("https://app.test/admin/api" + path), {}))!;
    return [response.status, await response.json()];
  };
  // The route's own target: 429 and the error as thrown, before any read.
  for (const path of ["/entries?collection=posts", "/entries/a?collection=posts", "/views/busy"])
    expect(await ask(path)).toEqual([429, { error }]);
  expect(reads).toBe(0);
  // Lists and aggregates leave it out: navigation metadata, bootstrap's first page, a View batch.
  const [status, bootstrap] = await ask("/bootstrap?collection=posts");
  expect([status, bootstrap.collections, bootstrap.views, "entries" in bootstrap]).toEqual([
    200,
    [{ name: "notes" }],
    [{ name: "calm" }],
    false,
  ]);
  expect(await ask("/view-batch?names=busy,calm")).toEqual([
    200,
    { views: { busy: { error: true }, calm: { rows: [{ n: 1 }] } } },
  ]);
  expect((await ask("/entries?collection=notes"))[0]).toBe(200);
});

test("an entry read is authorized once by its route; a committed write whose read check answers 429 still answers 200 (#2126)", async () => {
  const row = { id: "a", version: 1, title: "A", created_at: 0, updated_at: 0 };
  const schema: EntrySchema = {
    binding: compiled,
    name: "posts",
    descriptor: { name: "posts" },
    publishing: false,
    readOnly: false,
    fields: { title: "title" },
    defaults: {},
    query: () => ({ input: {}, order: "id:asc" }),
    validate: d => d,
    values: d => d,
    row: r => r,
    store: storeOf(() => (writes++, { ...row, title: "B", version: 2 })),
  };
  let writes = 0,
    reads = 0;
  const seen: string[] = [];
  const limited = () =>
    Promise.reject(
      new ContractError("RATE_LIMITED", "Slow down.", "admin", { status: 429, fields: { retryAfter: 9 } }),
    );
  const fetch = (authorize: (target: Target) => Promise<boolean>) =>
    adminFunction(metadata, [], [], {
      db: () => ({}),
      caller: () => admin,
      routes: entries([schema], {
        ...unused,
        read: () => (reads++, [row]),
      }),
      authorize: async target => {
        seen.push(`${target.name}:${target.action}`);
        return authorize(target);
      },
    });
  const ask = async (f: ReturnType<typeof fetch>, path: string, method = "GET", body?: unknown) => {
    const response = (await f(
      new Request("https://app.test/admin/api" + path, {
        method,
        headers: { origin: "https://app.test" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      {},
    ))!;
    return [response.status, await response.json()] as const;
  };
  // A read: the route's target is the Schema's read, asked once; a limiter that answers 429 on a second ask cannot
  // turn the 200 into one without data.
  let asked = 0;
  const once = fetch(async () => (++asked > 1 ? limited() : true));
  const [status, read] = await ask(once, "/entries/a?collection=posts");
  expect([status, read.entry.data, seen]).toEqual([200, { title: "A" }, ["posts:read"]]);
  // A write: create and update are allowed, the read check of the response answers 429. The write committed, so the
  // response is 200 with the row's id and version and no data, as for a caller who may write but not read.
  seen.length = 0;
  const writeOnly = fetch(async target => (target.action === "read" ? limited() : true));
  for (const [path, method, body] of [
    ["/entries", "POST", { collection: "posts", data: { title: "B" } }],
    ["/entries/a?collection=posts", "PATCH", { expectedVersion: 1, data: { title: "B" } }],
  ] as const) {
    const before = writes;
    const [code, written] = await ask(writeOnly, path, method, body);
    expect([code, written.entry, writes - before]).toEqual([200, { id: "a", version: 2 }, 1]);
  }
  expect(seen).toEqual(["posts:create", "posts:read", "posts:update", "posts:read"]);
  expect(reads).toBe(2);
});

test("view-batch runs each View as the caller; a refused, missing or authorize-denied View is the same unavailable and cannot fail the batch", async () => {
  const seen: string[] = [];
  const view = (
    name: string,
    allows: (c: Caller) => boolean,
    rows: Record<string, unknown>[] = [{ count: 3 }],
  ): any => ({
    name,
    allows,
    query: (p: URLSearchParams) => ({ input: {}, limit: Number(p.get("limit")) }),
    page: async (_db: unknown, c: Caller, _i: unknown, paging: { limit?: number }) => {
      seen.push(`${name}:${"subject" in c ? c.subject : ""}:${paging.limit}`);
      return { rows };
    },
    row: (r: Record<string, unknown>) => ({ ...r, count: Number(r.count) }),
  });
  const needsInput: any = {
    ...view("needs-input", () => true),
    query: () => {
      throw new ContractError("INPUT_VALIDATION_FAILED", "Needs input.", "views/needs-input");
    },
  };
  // a refused View whose user binding would throw must still read as unavailable, never as an error
  const refusedBound: any = {
    ...view("refused-bound", () => false),
    check: () => {
      throw new ContractError("HOST_CONTRACT", "The target needs user field 'dept'.", "", { status: 412 });
    },
  };
  const views = [
    view("pending-count", () => true, [{ count: "3" }]),
    view("admins-only", () => false),
    refusedBound,
    view("blocked", () => true),
    needsInput,
  ];
  const authorize: any = async (target: { name: string }) => target.name !== "blocked";
  const build = (extra = {}) => {
    let providers = 0;
    const f = adminFunction(metadata, views, [], {
      db: () => {
        providers++;
        return {};
      },
      caller: () => admin,
      ...extra,
    });
    return {
      providers: () => providers,
      ask: (names: string) =>
        f(
          new Request("https://app.test/admin/api/view-batch" + names, { headers: { origin: "https://app.test" } }),
          {},
        ),
    };
  };
  const f = build(),
    res = await f.ask("?names=pending-count,admins-only,nope,needs-input,pending-count");
  expect(res!.status).toBe(200);
  expect(res!.headers.get("cache-control")).toBe("private, no-store");
  const body = await res!.json();
  expect(body).toEqual({
    views: {
      "pending-count": { rows: [{ count: 3 }] },
      "admins-only": { unavailable: true },
      nope: { unavailable: true },
      "needs-input": { error: true },
    },
  });
  // one read per named View, one row each, as the caller
  expect(seen).toEqual(["pending-count:a:1"]);
  expect(JSON.stringify(body.views["admins-only"])).toBe(JSON.stringify(body.views.nope));
  expect((await (await build().ask("?names=refused-bound,nope"))!.json()).views).toEqual({
    "refused-bound": { unavailable: true },
    nope: { unavailable: true },
  });
  const denied = await build({ authorize }).ask("?names=blocked,pending-count");
  expect(await denied!.json()).toEqual({
    views: { blocked: { unavailable: true }, "pending-count": { rows: [{ count: 3 }] } },
  });
  const many = build();
  for (const names of ["", "?names=", "?names=" + Array.from({ length: 21 }, (_, i) => "v" + i).join(",")])
    expect((await many.ask(names))!.status).toBe(400);
  expect(many.providers()).toBe(0);
  expect((await many.ask("?names=" + Array.from({ length: 20 }, (_, i) => "v" + i).join(",")))!.status).toBe(200);
});
test("reference titles resolve as the caller with one query per referenced collection; missing, deleted and denied targets look alike", async () => {
  const customers = [{ id: "c1", version: 1, name: "Acme", created_at: 0, updated_at: 0 }],
    orders = [
      { id: "o1", version: 1, customer: "c1", created_at: 0, updated_at: 0 },
      { id: "o2", version: 1, customer: "c1", created_at: 0, updated_at: 0 },
      { id: "o3", version: 1, customer: "gone", created_at: 0, updated_at: 0 },
    ];
  let reads: string[] = [];
  const query = (params: URLSearchParams) => {
    const ids = params.get("filter_values");
    return { input: {}, order: "id:asc", ...(ids ? { match: { filters: { id: { in: JSON.parse(ids) } } } } : {}) };
  };
  const base = {
    binding: compiled,
    publishing: false,
    readOnly: false,
    fields: {},
    defaults: {},
    query,
    validate: (d: any) => d,
    values: (d: any) => d,
    row: (r: any) => r,
  };
  const order: EntrySchema = {
    ...base,
    name: "orders",
    descriptor: {
      name: "orders",
      list: { columns: ["customer"] },
      schema: { properties: { customer: { type: "string", "x-mantle-ref": "customers" } } },
    },
  };
  const customer: EntrySchema = {
    ...base,
    name: "customers",
    descriptor: { name: "customers", schema: { properties: { name: { type: "string" } }, required: ["name"] } },
  };
  const adapter = (found: object[]): NativeAdapter<{}> => ({
    ...unused,
    read: (_db, _sql, values) => {
      const customersRead = values.some(value => value === "c1");
      reads.push(customersRead ? "customers" : "orders");
      return customersRead ? found : orders;
    },
  });
  const ask = async (found: object[], authorize?: (t: Target) => boolean, path = "/entries?collection=orders") => {
    reads = [];
    const fetch = adminFunction(metadata, [], [], {
      db: () => ({}),
      caller: () => admin,
      routes: entries([order, customer], adapter(found)),
      ...(authorize ? { authorize } : {}),
    });
    return (await fetch(new Request("https://app.test/admin/api" + path), {}))!.json();
  };
  const resolved = await ask(customers);
  expect(resolved.ref_titles).toEqual({ customer: { c1: { collection: "customers", id: "c1", title: "Acme" } } });
  expect(reads).toEqual(["orders", "customers"]);
  const missing = await ask([]),
    denied = await ask(customers, target => !(target.kind === "schema" && target.name === "customers"));
  expect(missing).not.toHaveProperty("ref_titles");
  expect(denied).toEqual(missing);
  expect(JSON.stringify(denied)).not.toContain("Acme");
  expect(reads).toEqual(["orders"]);
  const editor = await ask(customers, undefined, "/entries/o1?collection=orders");
  expect(editor.refTitles.customer.c1.title).toBe("Acme");
});
test("identity capability: only with a directory and never for a host caller, whose identities the host manages", async () => {
  const { hostCaller } = await import("@aotter/mantle/host-caller");
  const site = async (caller: Caller, identity?: object) => {
    const fetch = adminFunction(metadata, [], [], {
      db: () => ({}),
      caller: () => caller,
      ...(identity ? { identity: identity as never } : {}),
    });
    return (
      await (await fetch(
        new Request("https://app.test/admin/api/site", { headers: { origin: "https://app.test" } }),
        {},
      ))!.json()
    ).capabilities.identity;
  };
  const directory = { directory: () => ({ listMembers: async () => [] }) };
  const host = hostCaller(
    {
      v: 1,
      tenant: "t",
      layer: "admin",
      user: { id: "u" },
      authenticatedAs: "snapshot",
      credential: "session",
      requestId: "r",
      target: "x",
      targetHash: "h",
    },
    { tenant: "t" },
  );
  expect([await site(admin), await site(admin, directory), await site(host, directory)]).toEqual([false, true, false]);
});

test("developer metadata keeps a GET View Trigger only while its View is visible", async () => {
  const { visibleMetadata } = await import("../../src/server/authorization.js");
  const trigger = (name: string, target: string, view?: true) => ({
    name,
    target,
    ...(view ? { targetKind: "view" } : {}),
  });
  const snapshot = {
    dataModel: { schemas: [], views: [{ name: "report" }, { name: "secret" }] },
    logic: {
      procedures: [{ name: "rename" }],
      triggers: [
        trigger("rename-http", "rename"),
        trigger("report-get", "report", true),
        trigger("secret-get", "secret", true),
        // a View Trigger never borrows a visible Procedure's name
        trigger("rename-get", "rename", true),
      ],
    },
    interfaces: { http: [], callable: [] },
    graph: { atoms: [], relations: [] },
    operations: { schedules: [], ttlPolicies: [] },
  };
  const route = (name: string) => ({ name, allows: () => true });
  const visible = await visibleMetadata(
    { collections: [], views: [], operations: [], webmcp: {} } as unknown as Metadata,
    {},
    [],
    [route("rename")] as never,
    [route("report"), route("secret")] as never,
    async target => target.name !== "secret",
    admin,
    snapshot,
  );
  const names = (visible.developerConsole as typeof snapshot).logic.triggers.map(t => t.name);
  expect(names).toEqual(["rename-http", "report-get"]);
});

test("developer metadata filters scheduled Triggers and operations.schedules by Procedure and TTL Schema visibility", async () => {
  const { visibleMetadata } = await import("../../src/server/authorization.js");
  const snapshot = {
    dataModel: { schemas: [{ name: "login_codes" }, { name: "secret_tokens" }, { name: "notes" }], views: [] },
    logic: {
      procedures: [{ name: "close-stale" }, { name: "hidden-job" }, { name: "notes.sweepExpired" }],
      triggers: [
        { name: "sched-close", target: "close-stale", source: { kind: "schedule", cron: "0 3 * * 1" } },
        { name: "sched-hidden", target: "hidden-job", source: { kind: "schedule", cron: "0 3 * * 1" } },
        // Authored Procedure named notes.sweepExpired on non-TTL Schema notes: denied Procedure must stay hidden even though Schema notes is visible
        { name: "sched-denied-suffix", target: "notes.sweepExpired", source: { kind: "schedule", cron: "0 3 * * 1" } },
        {
          name: "sched-sweep-visible",
          target: "login_codes",
          targetKind: "schema",
          source: { kind: "schedule", cron: "*/15 * * * *" },
        },
        {
          name: "sched-sweep-hidden",
          target: "secret_tokens",
          targetKind: "schema",
          source: { kind: "schedule", cron: "*/15 * * * *" },
        },
      ],
    },
    interfaces: { http: [], callable: [] },
    graph: { atoms: [], relations: [] },
    operations: {
      schedules: [
        {
          id: "sched-close",
          cron: "0 3 * * 1",
          procedure: "close-stale",
          hasInput: false,
          enabled: true,
          registration: "not-observed",
        },
        {
          id: "sched-hidden",
          cron: "0 3 * * 1",
          procedure: "hidden-job",
          hasInput: false,
          enabled: true,
          registration: "not-observed",
        },
        {
          id: "sched-denied-suffix",
          cron: "0 3 * * 1",
          procedure: "notes.sweepExpired",
          hasInput: false,
          enabled: true,
          registration: "not-observed",
        },
        {
          id: "sched-sweep-visible",
          cron: "*/15 * * * *",
          procedure: "login_codes.sweepExpired",
          hasInput: true,
          enabled: true,
          registration: "not-observed",
          targetKind: "schema",
          schema: "login_codes",
        },
        {
          id: "sched-sweep-hidden",
          cron: "*/15 * * * *",
          procedure: "secret_tokens.sweepExpired",
          hasInput: false,
          enabled: true,
          registration: "not-observed",
          targetKind: "schema",
          schema: "secret_tokens",
        },
      ],
      ttlPolicies: [],
    },
  };
  const route = (name: string) => ({ name, allows: () => true });
  const visible = await visibleMetadata(
    { collections: [], views: [], operations: [], webmcp: {} } as unknown as Metadata,
    {},
    [],
    [route("close-stale"), route("hidden-job"), route("notes.sweepExpired")] as never,
    [],
    async target =>
      target.name !== "hidden-job" && target.name !== "secret_tokens" && target.name !== "notes.sweepExpired",
    admin,
    snapshot,
  );
  const dc = visible.developerConsole as typeof snapshot;
  expect(dc.logic.triggers.map(t => t.name)).toEqual(["sched-close", "sched-sweep-visible"]);
  expect(dc.operations.schedules.map(s => s.id)).toEqual(["sched-close", "sched-sweep-visible"]);
});

test("#2198: siteRoutes() enforces authorize on settings, media, and identity reads and mutations", async () => {
  const { siteRoutes } = await import("../../src/server/site.js");
  let dbCalls = 0;
  let mutations = 0;
  const seen: string[] = [];
  const item = {
    id: "m1",
    purpose: "cover",
    status: "committed",
    mimeType: "image/png",
    bytes: 10,
    width: 10,
    height: 10,
    url: "https://cdn.example.test/m1.png",
    alt: null,
    caption: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    variants: [],
  };
  const baseOptions = {
    db: () => {
      dbCalls++;
      return {};
    },
    caller: () => admin,
    site: () =>
      ({
        read: async () => ({ brand: "B", title: "T", description: "D" }),
        updateSettings: async () => {
          mutations++;
          return { brand: "B2", title: "T2", description: "D2" };
        },
        media: () => ({
          createUpload: async () => {
            mutations++;
            return { uploadId: "g1" };
          },
          commitUpload: async () => {
            mutations++;
            return item;
          },
          list: async () => ({ rows: [item], nextCursor: null }),
          get: async () => item,
          update: async () => {
            mutations++;
            return item;
          },
          delete: async () => {
            mutations++;
            return { ok: true };
          },
        }),
      }) as never,
    media: {} as never,
    identity: {
      directory: () => ({
        adminRoles: ["admin"],
        listUsers: async () => [],
        listMembers: async () => ({ items: [], previousCursor: null, nextCursor: null }),
        setUserRole: async () => {
          mutations++;
          return true;
        },
        inviteUser: async () => {
          mutations++;
          return { kind: "created" as const, id: "u2" };
        },
        revokeInvite: async () => {
          mutations++;
          return true;
        },
      }),
    },
  };
  const makeFetch = (authorize?: (target: Target, caller: Caller) => boolean) => {
    const opts = { ...baseOptions, ...(authorize ? { authorize } : {}) };
    return adminFunction(metadata, [], [], { ...opts, routes: siteRoutes(opts) });
  };
  const readOnly = makeFetch(target => {
    seen.push(`${target.kind}:${target.name}:${target.action}`);
    return target.action === "read";
  });
  const call = (fetch: ReturnType<typeof makeFetch>, method: string, path: string, body?: object) =>
    fetch(
      new Request("https://app.test/admin/api" + path, {
        method,
        headers: { origin: "https://app.test", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      {},
    );

  // Read-only role can read settings, media, and identity.
  for (const [method, path] of [
    ["GET", "/site-settings"],
    ["GET", "/media"],
    ["GET", "/media/m1"],
    ["GET", "/admin"],
    ["GET", "/members"],
  ] as const) {
    expect((await call(readOnly, method, path))!.status).toBe(200);
  }
  const readsDbCalls = dbCalls;
  seen.length = 0;

  // Read-only role is refused 403 AUTH_DENIED on every siteRoutes() mutation before acquiring db.
  for (const [method, path, body, expectedTarget] of [
    ["PATCH", "/site-settings", { title: "New" }, "site:settings:update"],
    ["POST", "/media/uploads", { purpose: "cover" }, "site:media:create"],
    ["POST", "/media/uploads/g1/commit", {}, "site:media:create"],
    ["PATCH", "/media/m1", { alt: "x" }, "site:media:update"],
    ["DELETE", "/media/m1", undefined, "site:media:delete"],
    ["PATCH", "/admin/u1/role", { role: "admin" }, "site:identity:update"],
    ["POST", "/admin/invitations", { email: "a@b.test", role: "admin" }, "site:identity:create"],
    ["DELETE", "/admin/invitations/i1", undefined, "site:identity:delete"],
  ] as const) {
    const res = (await call(readOnly, method, path, body))!;
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("AUTH_DENIED");
    expect(seen.at(-1)).toBe(expectedTarget);
  }
  expect(mutations).toBe(0);
  expect(dbCalls).toBe(readsDbCalls);

  // Without authorize, mutations remain unchanged.
  const open = makeFetch();
  const patchSettings = (await call(open, "PATCH", "/site-settings", { title: "New" }))!;
  expect(patchSettings.status).toBe(200);
  expect(await patchSettings.json()).toEqual({ brand: "B2", title: "T2", description: "D2" });
  expect((await call(open, "DELETE", "/media/m1"))!.status).toBe(200);
  expect(mutations).toBe(2);

  // Denied reads hide capabilities and omit settings and media details from mutation responses.
  const dbBeforeDeniedSite = dbCalls;
  const denyReads = makeFetch(target => target.action !== "read");
  const siteJson = await (await call(denyReads, "GET", "/site"))!.json();
  expect(siteJson.capabilities).toMatchObject({ siteSettings: false, media: false, identity: false });
  expect(dbCalls).toBe(dbBeforeDeniedSite);
  for (const [method, path, body] of [
    ["PATCH", "/site-settings", { ok: true }],
    ["PATCH", "/media/m1", { id: "m1" }],
    // an already committed id returns its asset: write-only callers get just the id
    ["POST", "/media/uploads/m1/commit", { id: "m1" }],
  ] as const) {
    const response = (await call(denyReads, method, path, {}))!;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(body);
  }
  expect(mutations).toBe(5);

  const dbBeforePolicyError = dbCalls;
  const brokenReadPolicy = makeFetch(target => {
    if (target.action === "read") throw new Error("Policy unavailable");
    return true;
  });
  for (const [method, path] of [
    ["PATCH", "/site-settings"],
    ["PATCH", "/media/m1"],
    ["POST", "/media/uploads/m1/commit"],
  ] as const)
    expect((await call(brokenReadPolicy, method, path, {}))!.status).toBe(500);
  expect(mutations).toBe(5);
  expect(dbCalls).toBe(dbBeforePolicyError);
});

test("GET /bootstrap synthesizes allCollections fallback matching GET /collections with and without authorize (#2140)", async () => {
  const { allCollections: _, ...withoutAll } = metadata;
  const fetch = adminFunction(withoutAll, [], [], { db: () => ({}), caller: () => admin });
  const bootstrap = await (await fetch(new Request("https://app.test/admin/api/bootstrap"), {}))!.json();
  const collections = await (await fetch(new Request("https://app.test/admin/api/collections"), {}))!.json();
  expect(bootstrap.allCollections).toEqual(collections.allCollections);
  expect(Object.keys(bootstrap.allCollections)).toEqual(metadata.collections.map(c => c.name));

  // With authorize filtering out collections, both endpoints still synthesize and filter identically.
  const filteredFetch = adminFunction(withoutAll, [], [], {
    db: () => ({}),
    caller: () => admin,
    authorize: target => target.kind !== "schema",
  });
  const authBootstrap = await (await filteredFetch(new Request("https://app.test/admin/api/bootstrap"), {}))!.json();
  const authCollections = await (await filteredFetch(
    new Request("https://app.test/admin/api/collections"),
    {},
  ))!.json();
  expect(authBootstrap.allCollections).toEqual({});
  expect(authBootstrap.allCollections).toEqual(authCollections.allCollections);
});

test("GET /admin and GET /members resolve options.identity.directory once per request (#2141)", async () => {
  const { siteRoutes } = await import("../../src/server/site.js");
  let directoryCalls = 0;
  const opts = {
    db: () => ({}),
    caller: () => admin,
    identity: {
      directory: () => {
        directoryCalls++;
        return {
          adminRoles: ["owner", "admin"],
          async listUsers() {
            expect(this.adminRoles).toEqual(["owner", "admin"]);
            return [];
          },
          async listMembers() {
            expect(this.adminRoles).toEqual(["owner", "admin"]);
            return { items: [], previousCursor: null, nextCursor: null };
          },
          setUserRole: async () => true,
          inviteUser: async () => ({ kind: "created" as const, id: "u1" }),
          revokeInvite: async () => true,
        };
      },
    },
  };
  const fetch = adminFunction(metadata, [], [], { ...opts, routes: siteRoutes(opts) });
  const usersRes = await (await fetch(new Request("https://app.test/admin/api/admin"), {}))!.json();
  expect(usersRes).toEqual({ users: [], adminRoles: ["owner", "admin"] });
  expect(directoryCalls).toBe(1);

  const membersRes = await (await fetch(new Request("https://app.test/admin/api/members"), {}))!.json();
  expect(membersRes).toEqual({ items: [], adminRoles: ["owner", "admin"], previous_cursor: null, next_cursor: null });
  expect(directoryCalls).toBe(2);

  // Denied authorize rejects before resolving identity.directory.
  const deniedOpts = { ...opts, authorize: () => false };
  const deniedFetch = adminFunction(metadata, [], [], { ...deniedOpts, routes: siteRoutes(deniedOpts) });
  expect((await deniedFetch(new Request("https://app.test/admin/api/admin"), {}))!.status).toBe(403);
  expect((await deniedFetch(new Request("https://app.test/admin/api/members"), {}))!.status).toBe(403);
  expect(directoryCalls).toBe(2);
});

test("the site theme stylesheet is public, read as an anonymous caller, and revalidated by ETag (ADR-0050)", async () => {
  const callers: Caller[] = [];
  let fail = false;
  const fetch = adminFunction(metadata, [], [], {
    db: () => ({}),
    caller: () => {
      throw Error("the stylesheet resolves no caller");
    },
    site: (_db, caller) => {
      callers.push(caller);
      return {
        read: async () => {
          if (fail) throw Error("down");
          return { theme: { light: { primary: "#0f766e" }, radius: "0.5rem" } };
        },
      } as never;
    },
  });
  const get = (headers: Record<string, string> = {}, method = "GET") =>
    fetch(new Request("https://app.test/admin/api/site-theme.css", { method, headers }), {});
  const res = (await get())!;
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(res.headers.get("cache-control")).toBe("no-cache");
  expect(await res.text()).toBe(
    ':root:not(.dark):not([data-theme="dark"]){--primary:#0f766e;}\n:root:root{--radius:0.5rem;}',
  );
  expect(callers).toEqual([{ kind: "anonymous" }]);
  expect((await get({ "if-none-match": res.headers.get("etag")! }))!.status).toBe(304);
  expect((await get({}, "POST"))!.status).toBe(405);
  fail = true;
  const down = (await get())!;
  expect(down.status).toBe(503);
  expect(await down.text()).toBe("");
  // a service without the site capability answers an empty sheet
  const bare = adminFunction(metadata, [], [], { db: () => ({}), caller: () => admin });
  const empty = (await bare(new Request("https://app.test/admin/api/site-theme.css"), {}))!;
  expect(empty.status).toBe(200);
  expect(await empty.text()).toBe("");
});

test("the site brand is public: the stored name and the site's icon, for the pages before sign-in (ADR-0050)", async () => {
  const callers: Caller[] = [];
  let read: () => Promise<unknown> = async () => ({
    brand: "Recipes",
    logo: { asset: "a", url: "https://media.app.test/logo.png" },
    icons: [{ src: "/brand/icon.svg" }],
  });
  const fetch = adminFunction(metadata, [], [], {
    db: () => ({}),
    caller: () => {
      throw Error("the brand resolves no caller");
    },
    site: (_db, caller) => {
      callers.push(caller);
      return { read: () => read() } as never;
    },
  });
  const get = (method = "GET") => fetch(new Request("https://app.test/admin/api/site-brand", { method }), {});
  const res = (await get())!;
  expect([res.status, res.headers.get("cache-control"), await res.json()]).toEqual([
    200,
    "no-cache",
    { name: "Recipes", icon: "https://media.app.test/logo.png" },
  ]);
  expect(callers).toEqual([{ kind: "anonymous" }]);
  expect(await (await get("HEAD"))!.text()).toBe("");
  expect((await get("POST"))!.status).toBe(405);
  read = async () => ({ brand: "Recipes", logo: null, icons: [{ src: "/brand/dark.png", theme: "dark" }] });
  expect(await (await get())!.json()).toEqual({ name: "Recipes", icon: null });
  read = async () => {
    throw Error("down");
  };
  const failed = (await get())!;
  expect([failed.status, failed.headers.get("cache-control"), await failed.json()]).toEqual([
    503,
    "no-store",
    { name: null, icon: null },
  ]);
  const bare = adminFunction(metadata, [], [], { db: () => ({}), caller: () => admin });
  expect(await (await bare(new Request("https://app.test/admin/api/site-brand"), {}))!.json()).toEqual({
    name: null,
    icon: null,
  });
});
test("the site icon is public: the stored logo, else the deployment's icon, else Admin's (ADR-0050)", async () => {
  const callers: Caller[] = [];
  let logo: { asset: string; url: string } | null = { asset: "a", url: "https://media.app.test/logo.png" },
    icons: { src: string; sizes?: string[]; theme?: string }[] = [
      { src: "/brand/dark.png", sizes: ["64x64"], theme: "dark" },
      { src: "/brand/icon.svg", sizes: ["any"] },
      { src: "/brand/icon-64.png", sizes: ["64x64"] },
    ],
    fail = false;
  const fetch = adminFunction(metadata, [], [], {
    db: () => ({}),
    caller: () => {
      throw Error("the icon resolves no caller");
    },
    site: (_db, caller) => {
      callers.push(caller);
      return {
        read: async () => {
          if (fail) throw Error("down");
          return { logo, icons };
        },
      } as never;
    },
  });
  const get = (method = "GET") => fetch(new Request("https://app.test/admin/api/site-icon", { method }), {});
  const res = (await get())!;
  expect([res.status, res.headers.get("location"), res.headers.get("cache-control")]).toEqual([
    302,
    "https://media.app.test/logo.png",
    "no-cache",
  ]);
  expect(callers).toEqual([{ kind: "anonymous" }]);
  expect((await get("HEAD"))!.status).toBe(302);
  expect((await get("POST"))!.status).toBe(405);
  // without a logo: the deployment's 64×64 icon without a colour scheme, else its first without one
  logo = null;
  expect((await get())!.headers.get("location")).toBe("/brand/icon-64.png");
  icons = icons.slice(0, 2);
  expect((await get())!.headers.get("location")).toBe("/brand/icon.svg");
  fail = true;
  expect((await get())!.headers.get("location")).toBe("/admin/favicon.svg");
  const bare = adminFunction(metadata, [], [], { db: () => ({}), caller: () => admin });
  expect((await bare(new Request("https://app.test/admin/api/site-icon"), {}))!.headers.get("location")).toBe(
    "/admin/favicon.svg",
  );
});
