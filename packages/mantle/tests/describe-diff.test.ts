/** Diff directions and hash stability found by review. */
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
const { describeApp, diffApp } = await import("../src/domain/describe/index.js");
const { compilePlan, d1Dialect } = await import("../src/build/compiler.js");
const H = "apiVersion: cms.mantle.aotter.net/v2\n";
async function compile(text: string) {
  const r = await compilePlan({ sources: [{ sourceId: "x", text }] }, d1Dialect, "operational");
  if (!r.ok) throw Error(JSON.stringify(r.diagnostics.filter((d: any) => d.severity === "error")));
  return r.plan;
}
const base = await readFile(new URL("apps/user-fields.yaml", import.meta.url), "utf8");
const meta = (r: any, id: string) => r.targets.find((t: any) => t._meta.id === id)?._meta;
const copy = (p: any) => JSON.parse(JSON.stringify(p));
const targetHash = async (p: any, id: string) => meta(await describeApp(p), id).targetHash;
const dirs = (c: any[], id: string) => c.filter(x => x.id === id).map(x => [x.field, x.direction]);

test("diff: swapping a restrict term (region for tier) is widened", async () => {
  const a = await compile(base);
  const b = await compile(
    base.replace(
      `restrict: {orders: "region IN auth.user('region')"}\n  sql: SELECT id, title, region`,
      `restrict: {orders: "tier IN auth.user('tier')"}\n  sql: SELECT id, title, region`,
    ),
  );
  const c = diffApp(await describeApp(a), await describeApp(b));
  expect(dirs(c, "view:regional-orders").some(([, d]: any) => d === "widened")).toBe(true);
});

test("targetHash does not depend on the process locale", async () => {
  const p = await compile(
    base +
      `---\n${H}kind: Trigger\nmetadata: {name: rename-y}\nspec: {source: {kind: http, method: POST, path: /api/y}, target: {procedure: rename-order}}\n---\n${H}kind: Trigger\nmetadata: {name: rename-j}\nspec: {source: {kind: http, method: POST, path: /api/j}, target: {procedure: rename-order}}\n`,
  );
  const en = await targetHash(p, "procedure:rename-order");
  const orig = String.prototype.localeCompare;
  String.prototype.localeCompare = function (this: string, that: string) {
    return orig.call(this, that, "lt");
  } as any;
  try {
    const lt = await targetHash(p, "procedure:rename-order");
    expect(lt).toBe(en);
  } finally {
    String.prototype.localeCompare = orig;
  }
});

// A GET View Trigger's `rest:GET` entry is pinned by the same targetHash as every other target (ADR-0047).
const getDoc = `---\n${H}kind: Trigger\nmetadata: {name: doc-get}\nspec: {source: {kind: http, method: GET, path: "/api/docs/{id}"}, target: {view: my-doc}}\n`;
const withGet = base + getDoc;
const renamedParam = withGet
  .replace('path: "/api/docs/{id}"', 'path: "/api/docs/{doc}"')
  .replace("required: [id], properties: {id: {type: string}}}", "required: [doc], properties: {doc: {type: string}}}")
  .replace(
    "WHERE id = input.id ORDER BY id\n---\n" + H + "kind: View\nmetadata: {name: member-docs}",
    "WHERE id = input.doc ORDER BY id\n---\n" + H + "kind: View\nmetadata: {name: member-docs}",
  );

test("a GET View Trigger's rest:GET pin moves with its template, path parameter, View SQL, requires and restrict", async () => {
  const plan = await compile(withGet),
    get = "rest:GET /api/docs/:id",
    pin = meta(await describeApp(plan), get).targetHash;
  expect(pin).toMatch(/^[0-9a-f]{64}$/);
  const edited = (mutate: (p: any) => void) => {
    const p = copy(plan);
    mutate(p);
    return p;
  };
  const rows: [string, any, string][] = [
    [
      "path template",
      await compile(withGet.replace("/api/docs/{id}", "/api/documents/{id}")),
      "rest:GET /api/documents/:id",
    ],
    ["renamed {id}", await compile(renamedParam), "rest:GET /api/docs/:doc"],
    ["retyped {id}", edited(p => (p.views["my-doc"].input.properties.id.type = "integer")), get],
    [
      "View SQL",
      edited(p => {
        const v = p.views["my-doc"];
        v.source = v.source.replace("SELECT id, title", "SELECT id, title, org");
        v.stmts[0].SelectStmt.targetList.push(structuredClone(v.stmts[0].SelectStmt.targetList[0]));
      }),
      get,
    ],
    ["requires", edited(p => (p.views["my-doc"].requires = { auth: { all: ["ctx.user"] } })), get],
    ["restrict", edited(p => (p.views["my-doc"].restrict.documents.or = undefined)), get],
  ];
  for (const [name, after, id] of rows) {
    const described = await describeApp(after),
      moved = meta(described, id)?.targetHash;
    expect([name, typeof moved, moved === pin]).toEqual([name, "string", false]);
    // A new template is a new target id, so its pin differs by construction; what matters is that the old one is gone.
    if (id !== get) expect([name, meta(described, get)]).toEqual([name, undefined]);
  }
});

test("adding or moving a GET View Trigger diffs through the existing rules", async () => {
  const lines = async (a: string, b: string) =>
    diffApp(await describeApp(await compile(a)), await describeApp(await compile(b))).map(c => [
      c.id,
      c.field,
      c.direction,
    ]);
  expect(await lines(base, withGet)).toEqual([
    ["admin:GET /developer/views/:name", "triggers", "widened"],
    ["rest:GET /api/docs/:id", "target", "widened"],
    ["rest:GET /api/views/my-doc", "triggers", "widened"],
    ["view:my-doc", "triggers", "widened"],
  ]);
  // A path move is a removed and an added entry; the moved Trigger reads as widened on every entry that lists it.
  expect(await lines(withGet, withGet.replace("/api/docs/{id}", "/api/documents/{id}"))).toEqual([
    ["admin:GET /developer/views/:name", "triggers", "widened"],
    ["rest:GET /api/docs/:id", "target", "narrowed"],
    ["rest:GET /api/documents/:id", "target", "widened"],
    ["rest:GET /api/views/my-doc", "triggers", "widened"],
    ["view:my-doc", "triggers", "widened"],
  ]);
});
