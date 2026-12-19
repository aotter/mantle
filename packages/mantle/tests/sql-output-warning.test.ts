import { expect, test } from "bun:test";
import { generateFromSources } from "../src/infrastructure/generate.js";

const doc = (kind: string, name: string, spec: object) =>
  JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind, metadata: { name }, spec });
const notes = doc("Schema", "notes", {
  title: "Notes",
  lifecycle: "operational",
  schema: { type: "object", properties: { body: { type: "string" } } },
});
const procedure = (
  name: string,
  output: object,
  handler: object = { sql: "INSERT INTO notes (body) VALUES (input.body) RETURNING id" },
) => doc("Procedure", name, { input: { type: "object", properties: { body: { type: "string" } } }, output, handler });

test("a SQL Procedure whose output names its own fields warns that output is not applied", async () => {
  const text = [
    notes,
    procedure("named", { type: "object", required: ["id"], properties: { id: { type: "string" } } }),
    procedure(
      "stepped",
      { type: "object", properties: { id: { type: "string" } } },
      {
        steps: [{ sql: "INSERT INTO notes (body) VALUES (input.body) RETURNING id" }],
      },
    ),
    procedure("plain", { type: "object" }),
    procedure("raw", { type: "object", required: ["results"], properties: { results: { type: "array" } } }),
    procedure("handled", { type: "object", properties: { id: { type: "string" } } }, { ref: "handled" }),
  ].join("\n---\n");
  const result = await generateFromSources({
    target: "bun-sqlite",
    sources: { sources: [{ sourceId: "app.yaml", text }] },
  });
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(result.warnings!.filter(w => w.includes("not applied"))).toEqual([
    "Procedure 'named' has a sql or steps handler, so it returns { results } (one array of RETURNING rows per statement) and the fields its output schema names are not applied; declare output: { type: object }. For a named result, read the row back through a View or use a ref handler (mantle help procedure).",
    expect.stringMatching(/^Procedure 'stepped' has a sql or steps handler/),
  ]);
});

test("an output that composes a schema ($ref, oneOf) names fields too", async () => {
  const outputs: Record<string, object> = {
    ref: { $defs: { row: { type: "object", properties: { id: { type: "string" } } } }, $ref: "#/$defs/row" },
    one: { oneOf: [{ type: "object", properties: { id: { type: "string" } } }] },
  };
  const text = [notes, ...Object.entries(outputs).map(([name, output]) => procedure(name, output))].join("\n---\n");
  const result = await generateFromSources({
    target: "bun-sqlite",
    sources: { sources: [{ sourceId: "app.yaml", text }] },
  });
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  expect(result.warnings!.filter(w => w.includes("not applied")).map(w => w.match(/'(\w+)'/)![1])).toEqual(
    Object.keys(outputs),
  );
});
