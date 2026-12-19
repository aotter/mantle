import { expect, test } from "bun:test";
import { generateFromSources } from "../src/infrastructure/generate.js";

const doc = (kind: string, name: string, spec: object) =>
  JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind, metadata: { name }, spec });
const schemas = [
  doc("Schema", "slots", {
    title: "Slots",
    lifecycle: "operational",
    schema: { type: "object", properties: { name: { type: "string" } } },
  }),
  doc("Schema", "bookings", {
    title: "Bookings",
    lifecycle: "operational",
    schema: { type: "object", properties: { slotId: { type: "string" }, n: { type: "integer" } } },
  }),
];
const procedure = (name: string, handler: object) =>
  doc("Procedure", name, {
    input: { type: "object", properties: { slot: { type: "string" }, n: { type: "integer" } } },
    output: { type: "object" },
    handler,
  });
const insertSelect = "INSERT INTO bookings (slotId, n) SELECT s.id, input.n FROM slots s WHERE s.name = input.slot";

async function warnings(...procedures: string[]) {
  const result = await generateFromSources({
    target: "bun-sqlite",
    sources: { sources: [{ sourceId: "app.yaml", text: [...schemas, ...procedures].join("\n---\n") }] },
  });
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return (result.warnings ?? []).filter(w => w.includes("INSERT … SELECT"));
}

test("a sql handler that starts with INSERT … SELECT over a table warns and points to onNoRows", async () => {
  expect(
    await warnings(procedure("book", { sql: `${insertSelect} RETURNING id; UPDATE slots SET name = name` })),
  ).toEqual([
    `Procedure 'book' starts with INSERT … SELECT: when the SELECT finds no row it writes nothing and the call still succeeds. If writing nothing means the request failed, write the handler as steps and give that step onNoRows: conflict; a handler written as steps does not get this warning (mantle help sql-patterns, "Create only if the parent exists").`,
  ]);
});

test("an INSERT … SELECT of inputs guarded by EXISTS over a table warns too", async () => {
  const exists =
    "INSERT INTO bookings (slotId, n) SELECT input.slot, input.n WHERE EXISTS (SELECT 1 FROM slots s WHERE s.name = input.slot)";
  expect(await warnings(procedure("exists", { sql: exists }))).toEqual([
    expect.stringMatching(/^Procedure 'exists' starts with INSERT … SELECT/),
  ]);
});

test("VALUES inserts, a SELECT of inputs only, a later INSERT … SELECT and steps do not warn", async () => {
  expect(
    await warnings(
      procedure("values", { sql: "INSERT INTO bookings (slotId, n) VALUES (input.slot, input.n)" }),
      procedure("inputs", { sql: "INSERT INTO bookings (slotId, n) SELECT input.slot, input.n" }),
      procedure("later", { sql: `UPDATE slots SET name = name; ${insertSelect}` }),
      procedure("steps", { steps: [{ sql: insertSelect }] }),
      procedure("guarded", { steps: [{ sql: insertSelect, onNoRows: "conflict" }] }),
    ),
  ).toEqual([]);
});
