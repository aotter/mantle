import { test, expect } from "bun:test";
import { SQL } from "bun";
import postgres from "postgres";
import { Database } from "bun:sqlite";
import { generateFromSources } from "../src/infrastructure/generate.js";
import { loadGenerated } from "./apps/link.js";
import { d1Shim } from "./apps/d1-shim.js";
import { user } from "./apps/fixtures.js";

const doc = (kind: string, name: string, spec: object) =>
  JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind, metadata: { name }, spec });
const sources = (extra: object = {}) => [
  {
    sourceId: "settings.yaml",
    text: [
      doc("Schema", "settings", {
        title: "Settings",
        lifecycle: "operational",
        singleton: true,
        schema: { type: "object", required: ["title"], properties: { title: { type: "string" } } },
        ...extra,
      }),
      doc("View", "homepage", { surface: "public", sql: "SELECT title FROM settings" }),
    ].join("\n---\n"),
  },
];

for (const target of ["bun-sqlite", "cloudflare-d1", "bun-postgres", "cloudflare-postgres"] as const)
  test(target + " singleton enforces one row and keeps version checks", async () => {
    const result = await generateFromSources({ target, admin: true, sources: { sources: sources() } });
    if (!result.ok) throw Error(JSON.stringify(result.diagnostics));
    expect(result.warnings?.join(" ") ?? "").not.toMatch(/no searchableFields|no Procedure places/);
    const files = result.files;
    expect(files["schema.sql"]).toContain('ON "settings" ((1))');
    expect(files["generated.ts"]).toContain("singleton: true");
    const url = target === "bun-postgres" ? process.env.MANTLE_NEXT_BUN_PG_URL : process.env.MANTLE_NEXT_WORKER_PG_URL;
    if (target.endsWith("postgres") && !url) return;
    const app = await loadGenerated(files["generated.ts"]!);
    const schema = "singleton_" + crypto.randomUUID().replaceAll("-", "");
    const sqlite = target.endsWith("postgres") ? null : new Database(":memory:");
    const connect = () =>
      target === "bun-postgres" ? new SQL(url!, { max: 1 }) : postgres(url!, { max: 1, onnotice: () => {} });
    const database: any = sqlite ? (target === "bun-sqlite" ? sqlite : d1Shim(sqlite)) : connect();
    const peer: any = sqlite ? database : connect();
    try {
      if (sqlite) sqlite.exec(files["schema.sql"]!);
      else {
        await database.unsafe("CREATE SCHEMA " + schema);
        await database.unsafe("SET search_path TO " + schema);
        await peer.unsafe("SET search_path TO " + schema);
        await database.unsafe(files["schema.sql"]!);
      }
      const settings = app.store(database, user("writer")).collection("settings");
      expect(await settings.get()).toBeNull();
      expect(
        sqlite ? sqlite.query("SELECT * FROM settings").all() : await database.unsafe("SELECT * FROM settings"),
      ).toHaveLength(0);
      const competing = app.store(peer, user("other")).collection("settings");
      const writes = await Promise.allSettled([
        settings.update({ title: "a" }, { lock: null }),
        competing.update({ title: "b" }, { lock: null }),
      ]);
      expect(writes.filter(x => x.status === "fulfilled")).toHaveLength(1);
      expect(writes.find(x => x.status === "rejected")?.reason.code).toBe("CONFLICT");
      const first = await settings.get();
      expect(first.version).toBe(1);
      const changed = await settings.update({ title: "new" }, { lock: first.version });
      expect(changed).toMatchObject({ id: first.id, title: "new", version: 2 });
      await expect(Promise.resolve(settings.update({ title: "stale" }, { lock: first.version }))).rejects.toMatchObject(
        { code: "CONFLICT" },
      );
      expect((await settings.get()).title).toBe("new");
    } finally {
      if (sqlite) sqlite.close();
      else {
        await database.unsafe("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
        await Promise.all(
          [database, peer].map(connection => (target === "bun-postgres" ? connection.close() : connection.end())),
        );
      }
    }
  });
test("a singleton cannot be scoped or a translation child", async () => {
  for (const extra of [
    { scope: "owner = auth.uid()" },
    { translates: { parent: "other", on: "key" } },
    { singleton: "true" },
  ]) {
    const result = await generateFromSources({ target: "bun-sqlite", sources: { sources: sources(extra) } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(JSON.stringify(result.diagnostics)).toContain("singleton");
  }
});

test("a publishing singleton requires an intentional live edit and keeps the version guard", async () => {
  const result = await generateFromSources({
    target: "bun-sqlite",
    sources: { sources: sources({ lifecycle: "publishing" }) },
  });
  if (!result.ok) throw Error(JSON.stringify(result.diagnostics));
  const app = await loadGenerated(result.files["generated.ts"]!);
  const db = new Database(":memory:");
  try {
    db.exec(result.files["schema.sql"]!);
    const system = { kind: "system", reason: "test" };
    const settings = app.store(db, system).collection("settings");
    const draft = await settings.update({ title: "first" }, { lock: null });
    await app.procedures["settings.publish"](db, system, { id: draft.id, expectedVersion: draft.version });
    const published = await settings.get();
    await expect(
      Promise.resolve(settings.update({ title: "accidental" }, { lock: published.version })),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await settings.get()).title).toBe("first");
    await settings.update({ title: "approved" }, { lock: published.version, live: true });
    await expect(
      Promise.resolve(settings.update({ title: "stale" }, { lock: published.version, live: true })),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await settings.get()).title).toBe("approved");
  } finally {
    db.close();
  }
});

test("an object-shaped unique index gets a copyable field tuple", async () => {
  const result = await generateFromSources({
    target: "bun-sqlite",
    sources: { sources: sources({ uniqueIndexes: [{ name: "by_title", fields: ["title"] }] }) },
  });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.diagnostics[0]?.message).toContain('["title"]');
});

test("singleton tools resolve shared $defs and leave a same-named Procedure's input check alone", async () => {
  const input = { type: "object", required: ["note"], properties: { note: { type: "string" } } };
  const item = { type: "object", required: ["image"], properties: { image: { type: "string" } } };
  const [base] = sources({
    schema: {
      type: "object",
      $defs: { item },
      properties: { banners: { type: "array", items: { $ref: "#/$defs/item" } } },
    },
  });
  const procedures = ["settings.get", "settings.update"].map(name =>
    doc("Procedure", name, {
      description: name,
      requires: { auth: { all: ["ctx.admin"] } },
      input,
      output: { type: "object" },
      handler: { ref: name },
    }),
  );
  const text = [base!.text.split("\n---\n")[0], ...procedures].join("\n---\n");
  const result = await generateFromSources({
    target: "bun-sqlite",
    admin: true,
    sources: { sources: [{ sourceId: "settings.yaml", text }] },
  });
  if (!result.ok) throw Error(JSON.stringify(result.diagnostics));
  const check = async (path: string, raw: unknown) => (await loadGenerated(result.files[path]!)).validate(raw);
  for (const name of ["settings.get", "settings.update"])
    expect(await check(`validation/procedures/${name}.ts`, { note: "kept" })).toEqual({ note: "kept" });
  const update = "validation/singletons/settings.update.ts";
  const valid = { expectedVersion: null, data: { banners: [{ image: "/a.jpg" }] } };
  expect(await check(update, valid)).toEqual(valid);
  await expect(check(update, { expectedVersion: null, data: { banners: [{}] } })).rejects.toMatchObject({
    code: "INPUT_VALIDATION_FAILED",
  });
});
