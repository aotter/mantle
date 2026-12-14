import { beforeAll, describe, expect, it, vi } from "vitest";
import { api } from "../src/lib/api";
import { developerConsoleQueryOptions } from "../src/lib/queries";
import { loadLanguage } from "../src/app/i18n";
import { atomKindLabel, focusSlice, traceAtomIds, layoutComponents } from "../src/features/logic/atom-graph";
import { wideSystemGraph } from "./wide-system-graph";
import { developerDetailHref, developerSelectionHref } from "../src/features/logic/developer-route";
import { buildSchemaDiagram } from "../src/features/logic/schema-diagram";
import type { DeveloperConsoleSnapshot, DeveloperSchemaModel } from "../src/lib/types";
import { flattenSchemaFields, schemaFieldMarkers } from "../src/features/logic/data-model-view";
beforeAll(() => Promise.all([loadLanguage("zh-TW"), loadLanguage("ja")]));

const graph: DeveloperConsoleSnapshot["graph"] = {
  atoms: [
    { id: "Schema:orders", kind: "Schema", name: "orders", title: null },
    { id: "Schema:customers", kind: "Schema", name: "customers", title: null },
    { id: "Procedure:place-order", kind: "Procedure", name: "place-order", title: null },
    { id: "Trigger:place-order-http", kind: "Trigger", name: "place-order-http", title: null, transport: "http" },
  ],
  relations: [
    { id: "trigger", kind: "trigger-target", sourceId: "Trigger:place-order-http", targetId: "Procedure:place-order", pointer: "/spec/target/procedure", value: "place-order" },
    { id: "schema", kind: "procedure-schema", sourceId: "Procedure:place-order", targetId: "Schema:orders", pointer: "/spec/handler/schema", value: "orders" },
    { id: "reference", kind: "schema-reference", sourceId: "Schema:orders", targetId: "Schema:customers", pointer: "/spec/schema/properties/customerId/x-mantle-ref", value: "customers" },
  ],
};

it("retains the declared TTL on its schema without exposing legacy host observations to the UI", async () => {
  const get = vi.spyOn(api, "get").mockResolvedValueOnce({
    dataModel: { schemas: [{ name: "events" }, { name: "users" }] },
    logic: { triggers: [] },
    graph: { atoms: [], relations: [] },
    operations: {
      ttlPolicies: [{ schema: "events", field: "expiresAt", expireAfterSeconds: 0, sweepObservation: "unavailable" }],
      observationAvailability: "available", runs: [{ scheduleId: "expire" }], latestRuns: [],
    },
  });
  try {
    const snapshot = await developerConsoleQueryOptions().queryFn();
    expect(snapshot).not.toHaveProperty("operations");
    expect(snapshot.dataModel.schemas).toEqual([
      { name: "events", ttl: { field: "expiresAt", expireAfterSeconds: 0 } },
      { name: "users" },
    ]);
  } finally {
    get.mockRestore();
  }
});

describe("manifest graph trace", () => {
  it("keeps the selected trigger path ordered for HUD navigation", () => {
    const slice = focusSlice(graph, "Trigger:place-order-http");
    expect(traceAtomIds(graph, slice)).toEqual([
      "Trigger:place-order-http",
      "Procedure:place-order",
      "Schema:orders",
    ]);
    expect([...slice.relationIds]).toEqual(["trigger", "schema"]);
  });

  it("traces a schema through its outgoing references", () => {
    const slice = focusSlice(graph, "Schema:orders");
    expect(traceAtomIds(graph, slice)).toEqual(["Trigger:place-order-http", "Procedure:place-order", "Schema:orders", "Schema:customers"]);
    expect([...slice.nodeIds]).toEqual(expect.arrayContaining(["Trigger:place-order-http", "Procedure:place-order", "Schema:orders", "Schema:customers"]));
    expect([...slice.relationIds]).toEqual(["reference", "schema", "trigger"]);
  });

  it("keeps graph and model selection in shareable URLs", () => {
    expect(developerSelectionHref("/admin/dev", "View:my requisitions")).toBe("/admin/dev?selected=View%3Amy+requisitions");
    expect(developerSelectionHref("/admin/dev/model", "Schema:orders", { tab: "manifest", pointer: "/spec/schema" })).toBe("/admin/dev/model?selected=Schema%3Aorders&tab=manifest&pointer=%2Fspec%2Fschema");
    expect(developerSelectionHref("/admin/dev/model", "View:open-orders", { tab: "raw" })).toBe("/admin/dev/model?selected=View%3Aopen-orders&tab=raw");
    expect(developerSelectionHref("/admin/dev/logic", "Trigger:place-order-http", { tab: "contract" })).toBe("/admin/dev/logic?selected=Trigger%3Aplace-order-http&tab=contract");
    expect(developerDetailHref("Procedure:place-order")).toBe("/admin/dev/logic/procedures?selected=Procedure%3Aplace-order");
    expect(developerDetailHref("View:open-orders")).toBe("/admin/dev/model/views?selected=View%3Aopen-orders");
  });

  it("builds schema relationships from manifest references", () => {
    const snapshot: DeveloperConsoleSnapshot = {
      dataModel: { schemas: [
        { name: "orders", title: "Orders", lifecycle: "operational", localized: false, translates: null, schema: { type: "object", properties: { id: { type: "string" }, customerId: { type: "string", "x-mantle-ref": "customers" } } }, uniqueIndexes: [], indexes: [], searchableFields: [], manifest: {} },
        { name: "customers", title: "Customers", lifecycle: "operational", localized: false, translates: null, schema: { type: "object", properties: { id: { type: "string" } } }, uniqueIndexes: [], indexes: [], searchableFields: [], manifest: {} },
      ], views: [] },
      logic: { triggers: [], procedures: [] },
      interfaces: { http: [], callable: [] },
      graph: { atoms: graph.atoms, relations: graph.relations },
    };
    const diagram = buildSchemaDiagram(snapshot, "en");
    expect(diagram.nodes.map(({ id }) => id)).toEqual(["Schema:orders", "Schema:customers"]);
    expect(diagram.edges).toHaveLength(1);
    expect(diagram.edges[0]?.data?.label).toContain("customerId");
  });

  it("localizes developer atom labels", () => {
    expect(atomKindLabel("en", "Procedure")).toBe("Procedure");
    expect(atomKindLabel("zh-TW", "Procedure")).toBe("程序");
    expect(atomKindLabel("ja", "Procedure")).toBe("プロシージャ");
  });
});

describe("flattenSchemaFields", () => {
  it("keeps nested paths, required flags, and exact constraints", () => {
    expect(flattenSchemaFields({
      type: "object",
      required: ["orderStatus", "items"],
      properties: {
        orderStatus: { type: "string", enum: ["draft", "paid"] },
        items: {
          type: "array",
          items: {
            type: "object",
            required: ["productSlug"],
            properties: {
              productSlug: { type: "string", "x-mantle-ref": "products.slug" },
            },
          },
        },
      },
    })).toEqual([
      { path: "orderStatus", pointer: "/spec/schema/properties/orderStatus", type: "string", required: true, nested: false, nullable: false, inputRules: true, constraints: ["enum: draft | paid"], reference: null },
      { path: "items", pointer: "/spec/schema/properties/items", type: "array", required: true, nested: false, nullable: false, inputRules: false, constraints: [], reference: null },
      { path: "items[].productSlug", pointer: "/spec/schema/properties/items/items/properties/productSlug", type: "string", required: true, nested: true, nullable: false, inputRules: false, constraints: [], reference: "products.slug" },
    ]);
  });

  it("projects translation and composite-key roles onto their fields", () => {
    const products = schemaModel("products", null, [["slug"]]);
    const translations = schemaModel("product-translations", { parent: "products", on: "slug" }, [["slug", "locale"]]);
    const [slug] = flattenSchemaFields(translations.schema);

    expect(schemaFieldMarkers(slug!, translations, [products, translations])).toEqual([
      { kind: "translation", target: "products.slug", direction: "outgoing", sourceId: "Schema:product-translations", pointer: "/spec/translates" },
      { kind: "unique", index: 0, fields: ["slug", "locale"], sourceId: "Schema:product-translations", pointer: "/spec/uniqueIndexes/0" },
    ]);
  });
});

describe("layoutComponents", () => {
  it("places entry points, Procedures, Schemas and Views in columns left to right", () => {
    const graph: DeveloperConsoleSnapshot["graph"] = {
      atoms: [
        { id: "Trigger:start", kind: "Trigger", name: "start", title: null },
        { id: "Procedure:run", kind: "Procedure", name: "run", title: null },
        { id: "Schema:records", kind: "Schema", name: "records", title: null },
        { id: "View:standalone", kind: "View", name: "standalone", title: null },
      ],
      relations: [
        { id: "start-run", kind: "trigger-target", sourceId: "Trigger:start", targetId: "Procedure:run", pointer: "/spec/target", value: "run" },
        { id: "run-records", kind: "procedure-schema", sourceId: "Procedure:run", targetId: "Schema:records", pointer: "/spec/schema", value: "records" },
      ],
    };

    const positions = layoutComponents(graph);
    expect(positions.size).toBe(4);
    expect(positions.get("Trigger:start")!.x).toBeLessThan(positions.get("Procedure:run")!.x);
    expect(positions.get("Procedure:run")!.x).toBeLessThan(positions.get("Schema:records")!.x);
    expect(positions.get("Schema:records")!.x).toBeLessThan(positions.get("View:standalone")!.x);
  });

  it("groups entries, nests both events once and keeps a shared history and TTL sweep clear", () => {
    const graph: DeveloperConsoleSnapshot["graph"] = { atoms: [], relations: [] };
    for (const name of ["orders", "history", "codes"]) {
      graph.atoms.push({ id: "Schema:" + name, kind: "Schema", name, title: null });
    }
    graph.atoms.push({ id: "View:list", kind: "View", name: "list", title: null });
    for (const name of ["confirm", "internal"]) {
      graph.atoms.push({ id: "Procedure:" + name, kind: "Procedure", name, title: null });
    }
    const edge = (kind: "trigger-target" | "lifecycle-source", sourceId: string, targetId: string) =>
      graph.relations.push({ id: sourceId + targetId, sourceId, targetId, kind, pointer: "", value: "" });
    for (const [name, transport, target] of [
      ["clear", "schedule", "Schema:codes"], ["assistant", "mcp", "Procedure:confirm"],
      ["web", "http", "Procedure:confirm"], ["insert", "database", "Schema:history"],
      ["update", "database", "Schema:history"],
    ] as const) {
      const id = "Trigger:" + name;
      graph.atoms.push({ id, kind: "Trigger", name, title: null, transport });
      edge("trigger-target", id, target);
      if (transport === "database") edge("lifecycle-source", "Schema:orders", id);
    }
    const positions = layoutComponents(graph);
    const at = (id: string) => positions.get(id)!;
    expect(positions.size).toBe(graph.atoms.length);
    expect(at("Trigger:web").y).toBeLessThan(at("Trigger:assistant").y);
    expect(at("Trigger:assistant").y).toBeLessThan(at("Trigger:clear").y);
    expect(at("Trigger:clear").y).toBeGreaterThan(at("Procedure:internal").y);
    for (const name of ["insert", "update"]) {
      const event = at("Trigger:" + name);
      expect(event.x).toBeGreaterThan(at("Schema:orders").x);
      expect(event.x).toBeLessThan(at("View:list").x);
      expect(event.y).toBeGreaterThan(at("Schema:orders").y);
      expect(event.y).toBeLessThan(at("Schema:history").y);
    }
    const rows = ["Schema:orders", "Trigger:insert", "Trigger:update", "Schema:history", "Schema:codes"].map(id => at(id).y);
    for (let i = 1; i < rows.length; i++) expect(rows[i]! - rows[i - 1]!).toBeGreaterThanOrEqual(50);
  });

  it("keeps each chain on one row", () => {
    const graph: DeveloperConsoleSnapshot["graph"] = {
      atoms: [
        { id: "Trigger:first", kind: "Trigger", name: "first", title: null },
        { id: "Trigger:second", kind: "Trigger", name: "second", title: null },
        { id: "Procedure:first", kind: "Procedure", name: "first", title: null },
        { id: "Procedure:second", kind: "Procedure", name: "second", title: null },
        { id: "Schema:first", kind: "Schema", name: "first", title: null },
        { id: "Schema:second", kind: "Schema", name: "second", title: null },
      ],
      relations: [
        { id: "first-trigger", kind: "trigger-target", sourceId: "Trigger:first", targetId: "Procedure:first", pointer: "/spec/target", value: "first" },
        { id: "second-trigger", kind: "trigger-target", sourceId: "Trigger:second", targetId: "Procedure:second", pointer: "/spec/target", value: "second" },
        { id: "first-schema", kind: "procedure-schema", sourceId: "Procedure:first", targetId: "Schema:first", pointer: "/spec/schema", value: "first" },
        { id: "second-schema", kind: "procedure-schema", sourceId: "Procedure:second", targetId: "Schema:second", pointer: "/spec/schema", value: "second" },
      ],
    };

    const positions = layoutComponents(graph);
    expect(positions.get("Procedure:first")!.y).toBe(positions.get("Trigger:first")!.y);
    expect(positions.get("Schema:first")!.y).toBe(positions.get("Procedure:first")!.y);
    expect(positions.get("Procedure:second")!.y).toBe(positions.get("Trigger:second")!.y);
    expect(positions.get("Schema:second")!.y).toBe(positions.get("Procedure:second")!.y);
  });

  it("lays out a wide graph, internal Procedures included, without overlaps and one column per kind (#1666)", () => {
    const graph = wideSystemGraph();
    const positions = layoutComponents(graph);
    const rects = graph.atoms.map(({ id, kind }) => ({ id, kind, ...positions.get(id)! }));
    expect(rects.every(({ x, y }) => Number.isFinite(x) && Number.isFinite(y))).toBe(true);
    for (const a of rects) for (const b of rects) {
      if (a.id < b.id) expect(Math.abs(a.x - b.x) < 220 && Math.abs(a.y - b.y) < 44, `${a.id} overlaps ${b.id}`).toBe(false);
    }
    for (const kind of ["Trigger", "Procedure", "Schema", "View"] as const) expect(new Set(rects.filter((rect) => rect.kind === kind).map(({ x }) => x)).size, kind).toBe(1);
  });

  it("traces a schema through its command upstream", () => {
    const graph: DeveloperConsoleSnapshot["graph"] = {
      atoms: [
        { id: "Trigger:start", kind: "Trigger", name: "start", title: null },
        { id: "Procedure:run", kind: "Procedure", name: "run", title: null },
        { id: "Schema:records", kind: "Schema", name: "records", title: null },
        { id: "View:list", kind: "View", name: "list", title: null },
      ],
      relations: [
        { id: "start-run", kind: "trigger-target", sourceId: "Trigger:start", targetId: "Procedure:run", pointer: "/spec/target", value: "run" },
        { id: "run-records", kind: "procedure-schema", sourceId: "Procedure:run", targetId: "Schema:records", pointer: "/spec/schema", value: "records" },
        { id: "run-reference", kind: "schema-reference", sourceId: "Procedure:run", targetId: "Schema:other", pointer: "/spec/input", value: "other" },
        { id: "list-records", kind: "view-source", sourceId: "View:list", targetId: "Schema:records", pointer: "/spec/from", value: "records" },
      ],
    };

    const focus = focusSlice(graph, "Trigger:start");
    expect([...focus.nodeIds]).toEqual(["Trigger:start", "Procedure:run", "Schema:records"]);
    expect([...focus.relationIds]).toEqual(["start-run", "run-records"]);
    const schemaFocus = focusSlice(graph, "Schema:records");
    expect([...schemaFocus.nodeIds]).toEqual(["Schema:records", "Procedure:run", "Trigger:start"]);
    expect([...schemaFocus.relationIds]).toEqual(["run-records", "start-run"]);
  });

  it("traces a database-event Trigger between its source and target Schemas (ADR-0048)", () => {
    const graph: DeveloperConsoleSnapshot["graph"] = {
      atoms: [
        { id: "Schema:orders", kind: "Schema", name: "orders", title: null },
        { id: "Trigger:enqueue-outbox", kind: "Trigger", name: "enqueue-outbox", title: null, transport: "database" },
        { id: "Schema:outbox_events", kind: "Schema", name: "outbox_events", title: null },
      ],
      relations: [
        { id: "src", kind: "lifecycle-source", sourceId: "Schema:orders", targetId: "Trigger:enqueue-outbox", pointer: "/spec/on/schema", value: "orders" },
        { id: "dst", kind: "trigger-target", sourceId: "Trigger:enqueue-outbox", targetId: "Schema:outbox_events", pointer: "/spec/insert/schema", value: "outbox_events" },
      ],
    };
    expect([...focusSlice(graph, "Trigger:enqueue-outbox").nodeIds].sort()).toEqual([
      "Schema:orders",
      "Schema:outbox_events",
      "Trigger:enqueue-outbox",
    ]);
    expect([...focusSlice(graph, "Schema:orders").relationIds]).toEqual(["src"]);
    expect([...focusSlice(graph, "Schema:outbox_events").relationIds]).toEqual(["dst"]);
  });
});

function schemaModel(name: string, translates: DeveloperSchemaModel["translates"], uniqueIndexes: string[][]): DeveloperSchemaModel {
  return {
    name,
    title: name,
    lifecycle: "publishing",
    localized: translates !== null,
    translates,
    schema: {
      type: "object",
      required: ["slug", "locale"],
      properties: { slug: { type: "string" }, locale: { type: "string" } },
    },
    uniqueIndexes,
    indexes: [],
    searchableFields: [],
    manifest: {},
  };
}

it("follows a scheduled status update into its conditional database event, excluding other writes", () => {
  const event = {
    name: "record", audience: "system" as const, target: "ledger", targetKind: "schema" as const,
    source: { kind: "database" as const, schema: "orders", events: ["update"], of: ["state"] },
    manifest: { when: "OLD.state IS DISTINCT FROM NEW.state" },
  };
  const step = {
    index: 0, operation: "UPDATE", table: "orders", mode: "set" as const, reads: [], writes: ["orders"],
    returns: [], filter: null, cases: [],
    logic: { kind: "statement", label: "UPDATE", children: [
      { kind: "clause", label: "SET", children: [{ kind: "field", label: "state", children: [] }] },
    ] },
  };
  const wiring: DeveloperConsoleSnapshot["graph"] = {
    atoms: [
      { id: "Trigger:expire", kind: "Trigger", name: "expire", title: null, transport: "schedule" },
      { id: "Procedure:expire", kind: "Procedure", name: "expire", title: null, handler: { kind: "sql", statement: "", flow: [step] } },
      { id: "Schema:orders", kind: "Schema", name: "orders", title: null },
      { id: "Trigger:record", kind: "Trigger", name: "record", title: null, transport: "database", trigger: event },
      { id: "Schema:ledger", kind: "Schema", name: "ledger", title: null },
    ],
    relations: [
      { id: "a", kind: "trigger-target", sourceId: "Trigger:expire", targetId: "Procedure:expire", pointer: "", value: "" },
      { id: "b", kind: "procedure-schema", sourceId: "Procedure:expire", targetId: "Schema:orders", pointer: "", value: "" },
      { id: "c", kind: "lifecycle-source", sourceId: "Schema:orders", targetId: "Trigger:record", pointer: "", value: "" },
      { id: "d", kind: "trigger-target", sourceId: "Trigger:record", targetId: "Schema:ledger", pointer: "", value: "" },
    ],
  };
  const trace = () => traceAtomIds(wiring, focusSlice(wiring, "Trigger:expire"));
  expect(trace()).toEqual(wiring.atoms.map(atom => atom.id));
  step.operation = "INSERT";
  expect(trace()).not.toContain("Trigger:record");
  step.operation = "UPDATE";
  event.source.of = ["note"];
  expect(trace()).not.toContain("Schema:ledger");
  event.source.of = ["STATE"];
  wiring.atoms.push({ id: "Trigger:notify", kind: "Trigger", name: "notify", title: null, transport: "database", trigger: { ...event, name: "notify" } });
  wiring.relations.push({ id: "parallel", kind: "lifecycle-source", sourceId: "Schema:orders", targetId: "Trigger:notify", pointer: "", value: "" });
  const branches = focusSlice(wiring, "Trigger:expire");
  expect(branches.nodeIds.has("Trigger:notify")).toBe(true);
  expect(branches.nodeIds.has("Trigger:record")).toBe(true);
  expect(traceAtomIds(wiring, branches)).toEqual([]);
});
