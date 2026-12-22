import { sdkFixtureCaller } from "../../../mantle/tests/apps/fixtures.js";
import { mcpInit } from "../../test/mcp-wire.js";
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { admin as createAdmin } from "../../src/server/index.js";
import { entries } from "../../src/server/entries.js";
import { generateAdmin, writeAdminFixture } from "./generated-fixture.js";
import { admin } from "./server-native-scenarios.js";
const singleton = `apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: {name: settings}
spec:
 title: Settings
 lifecycle: operational
 singleton: true
 schema:
  type: object
  required: [label]
  properties: {label: {type: string}, color: {type: string, default: blue}}
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: {name: posts}
spec:
 title: Posts
 singleton: true
 lifecycle: publishing
 schema:
  type: object
  required: [slug,title]
  properties: {slug: {type: string}, title: {type: string}, cover: {type: string}}
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: {name: translations}
spec:
 title: Translations
 lifecycle: publishing
 localized: true
 translates: {parent: posts, on: slug}
 uniqueIndexes: [[slug,locale]]
 schema:
  type: object
  required: [slug,locale,title]
  properties: {slug: {type: string}, locale: {type: string}, title: {type: string}}
---
apiVersion: cms.mantle.aotter.net/v2
kind: View
metadata: {name: homepage}
spec:
 surface: public
 input: {type: object, required: [locale], properties: {locale: {type: string}}}
 sql: SELECT COALESCE((SELECT t.title FROM translations t WHERE t.slug = p.slug AND t.locale = input.locale), p.title) AS title FROM posts p
`;
test("singleton editor and admin MCP share publishing, translation, and first-save semantics", async () => {
  const files = await generateAdmin("bun-sqlite", singleton),
    dir = await mkdtemp(join(import.meta.dir, ".admin-singleton-")),
    db = new Database(":memory:");
  try {
    await writeAdminFixture(dir, files);
    db.exec(files["schema.sql"]!);
    const { adminBindings } = await import(join(dir, "admin-bindings.ts")),
      bindings = adminBindings();
    const fetch = createAdmin(bindings.metadata, bindings.views, bindings.operations, {
      db: () => db,
      caller: () => admin,
      routes: entries(bindings.schemas, bindings.adapter),
    });
    const ask = async (path: string, method = "GET", body?: unknown) => {
      const response = (await fetch(
        new Request("https://app.test/admin/api" + path, {
          method,
          headers: { origin: "https://app.test" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        {},
      ))!;
      return { status: response.status, body: (await response.json()) as any };
    };

    const { default: page } = await import(join(dir, "paged/views/homepage.ts"));
    const publicRows = async (locale: string) => (await page(db, { kind: "anonymous" }, { locale }, {})).rows;
    expect((await ask("/bootstrap?collection=settings")).body.entries).toBeUndefined();
    const settings = "/collections/settings/singleton";
    expect((await ask(settings)).body).toMatchObject({ entry: null, defaults: { color: "blue" } });
    const initial = await ask("/entries", "POST", { collection: "settings", data: { label: "one" } });
    expect(initial.body.entry).toMatchObject({ version: 1, data: { label: "one", color: "blue" } });
    const path = "/entries/" + initial.body.entry.id + "?collection=settings";
    expect((await ask(path, "PATCH", { expectedVersion: 1, data: { label: "two" } })).status).toBe(200);
    expect((await ask(path, "PATCH", { expectedVersion: 1, data: { label: "old" } })).status).toBe(409);
    expect((await ask(settings)).body.entry).toMatchObject({ version: 2, data: { label: "two", color: "blue" } });
    const route = "/collections/posts/singleton";
    expect((await ask(route)).body).toMatchObject({ collection: { singleton: true }, entry: null });
    const { tools, mcp } = await import(join(dir, "mcp.ts"));
    const rpc = async (method: string, params: object = {}, allowWrite = true) => {
      const serve = mcp({
        caller: () => sdkFixtureCaller({ ...admin, credential: "oauth", scopes: ["mcp"] }),
        db: () => db,
        authorize: (target: { action?: string }) => allowWrite || target.action === "read",
      });
      const response = await serve(new Request("https://app.test/mcp/admin", mcpInit(method, { ...params })), {});
      const body = await response.text();
      if (!allowWrite && method === "tools/call") return response.status;
      expect(response.status).toBe(200);
      return JSON.parse(body.startsWith("event:") ? body.split("data: ")[1]!.split("\n")[0]! : body).result;
    };
    const filtered = (await rpc("tools/list", {}, false)).tools.map((t: any) => t.name);
    expect(filtered).toContain("get_posts");
    expect(filtered).not.toContain("update_posts");
    expect((await rpc("tools/call", { name: "get_posts", arguments: {} })).isError).not.toBe(true);
    expect(
      await rpc(
        "tools/call",
        { name: "update_posts", arguments: { expectedVersion: null, data: { title: "no" } } },
        false,
      ),
    ).toBe(403);
    const names = tools.map((tool: any) => tool.name);
    expect(names).toContain("get_settings");
    expect(names).toContain("update_settings");
    expect(names).not.toContain("publish_settings");
    expect(names).toContain("get_posts");
    expect(names).toContain("update_posts");
    expect(names).not.toContain("create_posts");
    expect(names).not.toContain("delete_posts");
    const call = async (name: string, raw: object = {}) => {
      const tool = tools.find((tool: any) => tool.name === name);
      expect(tool.surface).toBe("admin");
      return tool.run(db, admin, await tool.validate(raw));
    };
    expect(await call("get_posts")).toEqual({ entry: null });
    expect(db.query("SELECT * FROM posts").all()).toEqual([]);
    const data = { slug: "same", title: "parent", cover: "cover A" };
    const parent = await call("update_posts", { expectedVersion: null, data });
    expect(await publicRows("fr")).toEqual([]);
    expect(parent.version).toBe(1);
    expect((await ask("/entries", "POST", { collection: "posts", data })).status).toBe(409);
    expect((await ask(route)).body.entry).toMatchObject({ status: "draft", data });
    expect((await ask("/entries/" + parent.id + "?collection=posts", "DELETE")).status).toBe(403);
    const changed = await call("update_posts", { expectedVersion: 1, data: { title: "changed" } });
    expect(changed.version).toBe(2);
    await expect(call("update_posts", { expectedVersion: 1, data })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      (await ask("/entries/" + parent.id + "/publish?collection=posts", "POST", { expectedVersion: 2 })).status,
    ).toBe(200);
    const published = await call("get_posts");
    expect(published.entry.status).toBe("published");
    await expect(call("update_posts", { expectedVersion: published.entry.version, data })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    for (const locale of ["fr", "de"]) {
      const child = await ask("/entries", "POST", {
        collection: "translations",
        data: { slug: "same", locale, title: locale },
      });
      expect((await ask("/entries/" + child.body.entry.id + "?collection=translations")).body.entry.data.cover).toBe(
        "cover A",
      );
      expect(child.body.entry.status).toBe("draft");
      expect(await publicRows(locale)).toEqual([{ title: "changed" }]);
      if (locale === "fr") {
        expect(
          (
            await ask("/entries/" + child.body.entry.id + "/publish?collection=translations", "POST", {
              expectedVersion: 1,
            })
          ).status,
        ).toBe(200);
        expect(await publicRows(locale)).toEqual([{ title: "fr" }]);
      }
    }
    expect((await ask(route)).body.related[0].entries).toHaveLength(2);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
