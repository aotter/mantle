import { test, expect } from "bun:test";
import { generateFromSources } from "../src/infrastructure/generate.js";
import { loadGenerated } from "./apps/link.js";

const schema = (name: string, nav?: object) =>
  JSON.stringify({
    apiVersion: "cms.mantle.aotter.net/v2",
    kind: "Schema",
    metadata: { name },
    spec: {
      title: name,
      lifecycle: "operational",
      ...(nav ? { uiSchema: { nav } } : {}),
      schema: { type: "object", readOnly: true, required: ["label"], properties: { label: { type: "string" } } },
    },
  });
const view = (name: string, nav?: object) =>
  JSON.stringify({
    apiVersion: "cms.mantle.aotter.net/v2",
    kind: "View",
    metadata: { name },
    spec: { surface: "admin", sql: "SELECT id, label FROM quotes ORDER BY id", ...(nav ? { uiSchema: { nav } } : {}) },
  });
const run = (docs: string[], admin = true) =>
  generateFromSources({
    target: "bun-sqlite",
    admin,
    sources: { sources: [{ sourceId: "a.yaml", text: docs.join("\n---\n") }] },
  });
const codes = (r: Awaited<ReturnType<typeof run>>) => (r.ok ? [] : r.diagnostics.map(d => `${d.code} ${d.path}`));

test("uiSchema.nav places Schemas and admin Views in built-in or project groups; Admin metadata carries the placement, not the groups", async () => {
  const ok = await run([
    schema("quotes", { group: "sales", order: 2 }),
    schema("audit", { hidden: true }),
    schema("customers", { group: "operations", order: 1 }),
    view("pipeline", { group: "sales", order: 1 }),
  ]);
  if (!ok.ok) throw Error(JSON.stringify(ok.diagnostics));
  const metadata = ok.files["admin-descriptors.ts"]!;
  expect(metadata).toContain('"nav":{"group":"sales","order":1}');
  // project groups are declared in defineAdmin (typed by admin-client.ts), no longer by a generate-time module
  expect(metadata).not.toContain("navGroups");
});

test("a group defineAdmin does not declare is checked by tsc, not by generate: admin-client.ts types the groups defineAdmin must declare", async () => {
  const client = async (docs: string[]) => {
    const r = await run(docs);
    if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
    return r.files["admin-client.ts"]!;
  };
  const undeclared = await client([
    schema("quotes", { group: "sales" }),
    view("pipeline", { group: "approvals" }),
    schema("audit", { group: "operations" }),
  ]);
  expect(undeclared).toContain('export type ManifestNavGroup = "approvals" | "operations" | "sales";');
  expect(undeclared).toContain('readonly navGroups: "approvals" | "sales";');
  expect(undeclared).not.toContain("requiredNavGroups");
  const none = await client([schema("quotes", { group: "reports" })]);
  expect(none).toContain('export type ManifestNavGroup = "reports";');
  expect(none).toContain("readonly navGroups: never;");
});

test("generate refuses bad placement values", async () => {
  for (const nav of [{ order: 1.5 }, { hidden: "yes" }, { group: "Sales" }, { colour: "red" }])
    expect((await run([schema("quotes", nav)])).ok).toBe(false);
  expect((await run([schema("quotes"), view("pipeline", { order: "1" })])).ok).toBe(false);
});

const doc = (name: string, spec: object) =>
  JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind: "Schema", metadata: { name }, spec });
const child = (nav: object) =>
  doc("lines", {
    title: "Lines",
    lifecycle: "operational",
    uiSchema: { nav },
    schema: {
      type: "object",
      required: ["quoteId"],
      properties: { quoteId: { type: "string", "x-mantle-ref": "quotes" } },
    },
  });
const posts = doc("posts", {
  title: "Posts",
  lifecycle: "publishing",
  indexes: [["slug"]],
  schema: {
    type: "object",
    required: ["slug", "title"],
    properties: { slug: { type: "string" }, title: { type: "string" } },
  },
});
const locales = (nav: object) =>
  doc("postlocales", {
    title: "Post locales",
    lifecycle: "publishing",
    localized: true,
    translates: { parent: "posts", on: "slug" },
    indexes: [["slug"]],
    uiSchema: { nav },
    schema: {
      type: "object",
      required: ["slug", "locale", "title"],
      properties: { slug: { type: "string" }, locale: { type: "string" }, title: { type: "string" } },
    },
  });

test("generate refuses placement on a Schema with no sidebar entry of its own", async () => {
  // hidden: true keeps it out of a sidebar it is not in (#1977); every other placement would be silently ignored
  expect(codes(await run([schema("quotes"), child({ group: "operations", hidden: true })]))).toEqual([
    "SCHEMA_UI_INVALID schemas/lines/uiSchema/nav/group",
  ]);
  // hidden: false asks for a sidebar entry that cannot exist
  expect(codes(await run([schema("quotes"), child({ hidden: false })]))).toEqual([
    "SCHEMA_UI_INVALID schemas/lines/uiSchema/nav/hidden",
  ]);
  expect(codes(await run([posts, locales({ hidden: true, order: 1 })]))).toEqual([
    "SCHEMA_UI_INVALID schemas/postlocales/uiSchema/nav/order",
  ]);
  const folded = await run([schema("quotes"), child({ order: 1 })]);
  expect(folded.ok ? "" : folded.diagnostics[0]!.message).toContain("nav.standalone: true");
  expect((await run([schema("quotes"), child({ standalone: true, group: "operations", order: 1 })])).ok).toBe(true);
  expect(codes(await run([posts, locales({ order: 1 })]))).toEqual([
    "SCHEMA_UI_INVALID schemas/postlocales/uiSchema/nav/order",
  ]);
});

test("nav.hidden: true on a folded child or a translation is accepted and changes nothing but the echoed uiSchema (#1977)", async () => {
  const hidden = await run([
    schema("quotes", { hidden: true }),
    child({ hidden: true }),
    posts,
    locales({ hidden: true }),
  ]);
  const plain = await run([schema("quotes", { hidden: true }), child({}), posts, locales({})]);
  if (!hidden.ok || !plain.ok) throw Error(JSON.stringify([hidden, plain]));
  // the descriptors and the developer console echo the authored uiSchema; nothing else differs
  const echo = (files: Readonly<Record<string, string>>) =>
    Object.fromEntries(
      Object.entries(files).map(([file, code]) => [
        file,
        code
          .replaceAll('"uiSchema":{"nav":{"hidden":true}}', '"uiSchema":{"nav":{}}')
          .replace(/"targetHash":"[0-9a-f]{64}"/g, ""),
      ]),
    );
  expect(echo(hidden.files)).toEqual(echo(plain.files));
});

test("a child folded by a unique-field reference is not told to use standalone, which the checker refuses", async () => {
  const quotes = doc("quotes", {
    title: "Quotes",
    lifecycle: "operational",
    uniqueIndexes: [["code"]],
    schema: { type: "object", required: ["code"], properties: { code: { type: "string" } } },
  });
  const byCode = (nav: object) =>
    doc("lines", {
      title: "Lines",
      lifecycle: "operational",
      uiSchema: { nav },
      schema: {
        type: "object",
        required: ["quoteCode"],
        properties: { quoteCode: { type: "string", "x-mantle-ref": { schema: "quotes", field: "code" } } },
      },
    });
  const placed = await run([quotes, byCode({ order: 1 })]);
  expect(codes(placed)).toEqual(["SCHEMA_UI_INVALID schemas/lines/uiSchema/nav/order"]);
  const message = placed.ok ? "" : placed.diagnostics[0]!.message;
  expect(message).not.toContain("nav.standalone: true");
  expect(message).toContain("parent's workbench");
  expect((await run([quotes, byCode({ standalone: true })])).ok).toBe(false);
});

// #1667: two required id references are ambiguous; nav.parentField chooses the fold parent on its own
const twoRefs = (nav?: object, extra: object = {}) =>
  doc("lines", {
    title: "Lines",
    lifecycle: "operational",
    ...(nav ? { uiSchema: { nav } } : {}),
    schema: {
      type: "object",
      required: ["quoteId", "customerId", ...Object.keys(extra)],
      properties: {
        quoteId: { type: "string", "x-mantle-ref": "quotes" },
        customerId: { type: "string", "x-mantle-ref": "customers" },
        ...extra,
      },
    },
  });
const parentOf = (r: Awaited<ReturnType<typeof run>>) => {
  if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
  return /"name":"lines".*?"parent":(\{[^}]*\})/.exec(r.files["admin-descriptors.ts"]!)?.[1];
};

test("without Admin, keep both references and the MCP catalogue without choosing a workbench parent", async () => {
  const parents = [schema("quotes"), schema("customers")];
  const result = await run([...parents, twoRefs()], false);
  if (!result.ok) throw Error(JSON.stringify(result.diagnostics));
  const { allCollections, mcpAppCatalogues } = await loadGenerated(result.files["admin-descriptors.ts"]!);
  expect(allCollections.lines.parent).toBeNull();
  expect(allCollections.lines.schema.properties).toMatchObject({
    quoteId: { "x-mantle-ref": "quotes" },
    customerId: { "x-mantle-ref": "customers" },
  });
  expect(mcpAppCatalogues.public).toBeDefined();
  for (const nav of [{ standalone: true }, { parentField: "missing" }])
    expect(codes(await run([...parents, twoRefs(nav)], false))).toEqual([
      "SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField",
    ]);
  expect(parentOf(await run([...parents, twoRefs({ parentField: "customerId" })], false))).toBe(
    '{"collection":"customers","parentField":"id","childField":"customerId"}',
  );
});

test("generate refuses a Schema with two required id references and no nav.parentField, suggesting a parent", async () => {
  const r = await run([schema("quotes"), schema("customers"), twoRefs()]);
  expect(codes(r)).toEqual(["SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField"]);
  const message = r.ok ? "" : r.diagnostics[0]!.message;
  expect(message).toContain("Schema 'lines'");
  expect(message).toContain("quoteId, customerId");
  expect(message).toContain("nav: { parentField: quoteId }");
  // standalone without parentField gets the same diagnostic, with the line to add
  const standalone = await run([schema("quotes"), schema("customers"), twoRefs({ standalone: true })]);
  expect(codes(standalone)).toEqual(["SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField"]);
  expect(standalone.ok ? "" : standalone.diagnostics[0]!.message).toContain("nav: { parentField: quoteId }");
});

test("the suggested parent accounts for the reverse edge it would exclude", async () => {
  const linked = (name: string, ...refs: string[]) =>
    doc(name, {
      title: name,
      schema: {
        type: "object",
        required: refs,
        properties: Object.fromEntries(refs.map(ref => [ref, { type: "string", "x-mantle-ref": ref }])),
      },
    });
  // Choosing quotes would leave it folded under batches, which folds under lines.
  const parents = [linked("quotes", "lines", "batches"), linked("batches", "lines"), schema("customers")];
  const result = await run([...parents, twoRefs({ standalone: true })], false);
  expect(result.ok ? "" : result.diagnostics[0]!.message).toContain("nav: { parentField: customerId }");
  expect((await run([...parents, twoRefs({ standalone: true, parentField: "customerId" })], false)).ok).toBe(true);
  expect((await run([...parents, twoRefs({ standalone: true, parentField: "quoteId" })], false)).ok).toBe(false);
});

test("the suggested parent cannot strand another standalone collection", async () => {
  const quotes = doc("quotes", {
    title: "Quotes",
    uiSchema: { nav: { standalone: true } },
    schema: { type: "object", required: ["line"], properties: { line: { type: "string", "x-mantle-ref": "lines" } } },
  });
  const parents = [quotes, schema("customers")];
  const result = await run([...parents, twoRefs()]);
  expect(result.ok ? "" : result.diagnostics[0]!.message).toContain("nav: { parentField: customerId }");
  expect((await run([...parents, twoRefs({ parentField: "customerId" })])).ok).toBe(true);
});

test("the ambiguity diagnostic only suggests a line that passes the cycle check", async () => {
  const folders = (nav?: object) =>
    doc("folders", {
      title: "Folders",
      lifecycle: "operational",
      ...(nav ? { uiSchema: { nav } } : {}),
      schema: {
        type: "object",
        required: ["parentId", "driveId"],
        properties: {
          parentId: { type: "string", "x-mantle-ref": "folders" },
          driveId: { type: "string", "x-mantle-ref": "drives" },
        },
      },
    });
  const r = await run([schema("drives"), folders()]);
  const message = r.ok ? "" : r.diagnostics[0]!.message;
  expect(codes(r)).toEqual(["SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField"]);
  expect(message).toContain("nav: { parentField: driveId }");
  expect(message).not.toContain("parentField: parentId }");
  expect((await run([schema("drives"), folders({ parentField: "driveId" })])).ok).toBe(true);
});

test("nav.parentField without standalone chooses the fold parent; the Schema stays folded", async () => {
  expect(parentOf(await run([schema("quotes"), schema("customers"), twoRefs({ parentField: "customerId" })]))).toBe(
    '{"collection":"customers","parentField":"id","childField":"customerId"}',
  );
  expect(parentOf(await run([schema("quotes"), schema("customers"), twoRefs({ parentField: "quoteId" })]))).toBe(
    '{"collection":"quotes","parentField":"id","childField":"quoteId"}',
  );
  // still folded: no sidebar entry of its own to place
  expect(
    codes(await run([schema("quotes"), schema("customers"), twoRefs({ parentField: "customerId", order: 1 })])),
  ).toEqual(["SCHEMA_UI_INVALID schemas/lines/uiSchema/nav/order"]);
  expect(
    (
      await run([
        schema("quotes"),
        schema("customers"),
        twoRefs({ standalone: true, parentField: "customerId", group: "operations" }),
      ])
    ).ok,
  ).toBe(true);
});

test("one id reference plus a unique-field reference is not ambiguous, and parentField may pick the unique-field one", async () => {
  const quotes = doc("quotes", {
    title: "Quotes",
    lifecycle: "operational",
    uniqueIndexes: [["code"]],
    schema: { type: "object", required: ["code"], properties: { code: { type: "string" } } },
  });
  const lines = (nav?: object) =>
    doc("lines", {
      title: "Lines",
      lifecycle: "operational",
      ...(nav ? { uiSchema: { nav } } : {}),
      schema: {
        type: "object",
        required: ["quoteCode", "customerId"],
        properties: {
          quoteCode: { type: "string", "x-mantle-ref": { schema: "quotes", field: "code" } },
          customerId: { type: "string", "x-mantle-ref": "customers" },
        },
      },
    });
  expect(parentOf(await run([quotes, schema("customers"), lines()]))).toBe(
    '{"collection":"customers","parentField":"id","childField":"customerId"}',
  );
  expect(parentOf(await run([quotes, schema("customers"), lines({ parentField: "quoteCode" })]))).toBe(
    '{"collection":"quotes","parentField":"code","childField":"quoteCode"}',
  );
  // only references to existing Schemas count: one quotes id reference plus one to a missing Schema is not ambiguous, standalone included
  const ghost = doc("lines", {
    title: "Lines",
    lifecycle: "operational",
    uiSchema: { nav: { standalone: true } },
    schema: {
      type: "object",
      required: ["quoteId", "ghostId"],
      properties: {
        quoteId: { type: "string", "x-mantle-ref": "quotes" },
        ghostId: { type: "string", "x-mantle-ref": "ghosts" },
      },
    },
  });
  expect(parentOf(await run([schema("quotes"), ghost]))).toBe(
    '{"collection":"quotes","parentField":"id","childField":"quoteId"}',
  );
  // folded by the unique-field reference: no standalone hint, since standalone would need an id reference
  const placed = await run([quotes, schema("customers"), lines({ parentField: "quoteCode", order: 1 })]);
  expect(codes(placed)).toEqual(["SCHEMA_UI_INVALID schemas/lines/uiSchema/nav/order"]);
  expect(placed.ok ? "" : placed.diagnostics[0]!.message).not.toContain("nav.standalone: true");
});

test("generate refuses a parentField that is not a required reference, sits on a translation, or closes a parent cycle", async () => {
  for (const parentField of ["label", "missing"])
    expect(
      codes(
        await run([schema("quotes"), schema("customers"), twoRefs({ parentField }, { label: { type: "string" } })]),
      ),
    ).toEqual(["SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField"]);
  expect(codes(await run([posts, locales({ parentField: "slug" })]))).toEqual([
    "SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField",
  ]);
  const ref = (name: string, to: string) =>
    doc(name, {
      title: name,
      lifecycle: "operational",
      uiSchema: { nav: { parentField: "up" } },
      schema: { type: "object", required: ["up"], properties: { up: { type: "string", "x-mantle-ref": to } } },
    });
  expect(codes(await run([ref("a", "b"), ref("b", "a")]))).toEqual([
    "SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField",
    "SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField",
  ]);
  expect(codes(await run([ref("a", "a")]))).toEqual(["SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField"]);
  expect((await run([schema("b"), ref("a", "b")])).ok).toBe(true);
  expect(codes(await run([posts, locales({}), ref("a", "postlocales")]))).toEqual([
    "SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField",
  ]);
});

// #1823: an explicit nav.parentField decides the fold direction; a required reference back from the parent is not an inferred fold
test("a parent's required reference back to a child that declares nav.parentField onto it does not fold the parent or close a cycle", async () => {
  const article = (required: string[]) =>
    doc("posts", {
      title: "Posts",
      lifecycle: "publishing",
      indexes: [["slug"]],
      schema: {
        type: "object",
        required,
        properties: {
          slug: { type: "string" },
          current_revision: { type: "string", "x-mantle-ref": "post_revisions" },
        },
      },
    });
  const revisions = (nav?: object) =>
    doc("post_revisions", {
      title: "Post revisions",
      lifecycle: "operational",
      ...(nav ? { uiSchema: { nav } } : {}),
      schema: {
        type: "object",
        required: ["post", "body"],
        properties: { post: { type: "string", "x-mantle-ref": "posts" }, body: { type: "string" } },
      },
    });
  const parent = (r: Awaited<ReturnType<typeof run>>, name: string) => {
    if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
    return new RegExp(`"name":"${name}".*?"parent":(null|\\{[^}]*\\})`).exec(r.files["admin-descriptors.ts"]!)?.[1];
  };
  const r = await run([article(["slug", "current_revision"]), revisions({ parentField: "post" })]);
  expect(parent(r, "post_revisions")).toBe('{"collection":"posts","parentField":"id","childField":"post"}');
  expect(parent(r, "posts")).toBe("null");
  // standalone on the parent has nothing left to fold under
  const standalone = doc("posts", {
    title: "Posts",
    lifecycle: "publishing",
    indexes: [["slug"]],
    uiSchema: { nav: { standalone: true } },
    schema: {
      type: "object",
      required: ["slug", "current_revision"],
      properties: { slug: { type: "string" }, current_revision: { type: "string", "x-mantle-ref": "post_revisions" } },
    },
  });
  expect(codes(await run([standalone, revisions({ parentField: "post" })]))).toEqual([
    "SCHEMA_UI_INVALID /spec/uiSchema/nav/standalone",
  ]);
  // without the explicit line both references are inferred folds, as before: a cycle neither side declared
  const inferred = await run([article(["slug", "current_revision"]), revisions()]);
  expect(parent(inferred, "posts")).toBe(
    '{"collection":"post_revisions","parentField":"id","childField":"current_revision"}',
  );
  // explicit against explicit is still refused
  const both = doc("posts", {
    title: "Posts",
    lifecycle: "publishing",
    indexes: [["slug"]],
    uiSchema: { nav: { parentField: "current_revision" } },
    schema: {
      type: "object",
      required: ["slug", "current_revision"],
      properties: { slug: { type: "string" }, current_revision: { type: "string", "x-mantle-ref": "post_revisions" } },
    },
  });
  expect(codes(await run([both, revisions({ parentField: "post" })]))).toEqual([
    "SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField",
    "SCHEMA_UI_INVALID /spec/uiSchema/nav/parentField",
  ]);
});
