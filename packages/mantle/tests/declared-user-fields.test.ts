import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { compilePlan, d1Dialect } from "../src/build/compiler.js";
import { describeApp } from "../src/domain/describe/index.js";
import { hostCaller } from "../src/kernel/host-caller.js";
import { scopeInsert, userBinds } from "../src/kernel/user-fields.js";
import { userCaller } from "../src/kernel/user-caller.js";
import { fieldsOf } from "../src/kernel/caller-identity.js";
import type { Caller } from "../src/kernel/contracts.js";
import { generateOrThrow, writeGenerated } from "./apps/link.js";
import { mantleProps, pinned } from "./gateway-fixture.js";

const doc = (kind: string, name: string, spec: object) =>
  JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind, metadata: { name }, spec });
const orders = (scope?: string) =>
  doc("Schema", "orders", {
    title: "Orders",
    lifecycle: "operational",
    ...(scope ? { scope } : {}),
    indexes: [
      ["region", "id"],
      ["seats", "id"],
    ],
    schema: {
      type: "object",
      required: ["region", "seats"],
      properties: {
        region: { type: "string", enum: ["TW", "JP"] },
        seats: { type: "integer" },
        amount: { type: "number" },
      },
    },
  });
const list = doc("View", "list-orders", {
  surface: "public",
  sql: "SELECT id, region FROM orders ORDER BY region, id",
});
const duties = (spec: object = {}) =>
  doc("UserField", "duties", { type: "string", multiple: true, enum: ["orders", "refund_request"], ...spec });
const compile = (...docs: string[]) =>
  compilePlan({ sources: [{ sourceId: "app.yaml", text: docs.join("\n---\n") }] }, d1Dialect, "operational");
const failure = async (...docs: string[]) => {
  const r = await compile(...docs);
  if (r.ok) throw Error("expected a diagnostic");
  return r.diagnostics.map(d => `${d.code} ${d.message}`).join("\n");
};

test("a declared-only field reaches plan.access, typed, with the no-enum warning and its description for describe", async () => {
  const r = await compile(
    orders(),
    list,
    duties({ description: { en: "Duties", "zh-TW": "職責" } }),
    doc("UserField", "seats", { type: "integer" }),
    doc("UserField", "vip", { type: "boolean", description: "Very important" }),
  );
  if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
  expect(r.plan.access!.userFields).toEqual({
    duties: { type: "string", multiple: true, enum: ["orders", "refund_request"] },
    seats: { type: "number", integer: true, multiple: false },
    vip: { type: "boolean", multiple: false },
  });
  // Descriptions stay beside userFields: no target hash or runtime option carries them.
  expect(r.plan.access!.descriptions).toEqual({ duties: { en: "Duties", "zh-TW": "職責" }, vip: "Very important" });
  expect(r.plan.access!.warnings).toEqual([
    "USER_FIELD_VALUES_UNENUMERATED: 'seats' has no enum; no generated list of all values is available.",
  ]);
  const described = await describeApp(r.plan);
  expect(described.access).toEqual({
    duties: {
      type: "string",
      multiple: true,
      enum: ["orders", "refund_request"],
      description: { en: "Duties", "zh-TW": "職責" },
    },
    seats: { type: "number", integer: true, multiple: false },
    vip: { type: "boolean", multiple: false, description: "Very important" },
  });
  // A description edit leaves every pin unchanged.
  const reworded = await compile(
    orders(),
    list,
    duties({ description: "Other" }),
    doc("UserField", "seats", { type: "integer" }),
    doc("UserField", "vip", { type: "boolean" }),
  );
  if (!reworded.ok) throw Error(JSON.stringify(reworded.diagnostics));
  expect((await describeApp(reworded.plan)).targets.map(t => t._meta.targetHash)).toEqual(
    described.targets.map(t => t._meta.targetHash),
  );
  // Without declarations the plan has no access key.
  const plain = await compile(orders(), list);
  expect(plain.ok && plain.plan.access).toBeUndefined();
});

test("a declaration merges with the fields scopes and restrict terms infer, and refuses a different type, arity or enum", async () => {
  const scoped = orders("region IN auth.user('region')");
  const merged = await compile(
    scoped,
    list,
    doc("UserField", "region", { type: "string", multiple: true, description: "Regions" }),
  );
  if (!merged.ok) throw Error(JSON.stringify(merged.diagnostics));
  // The column's enum is kept; the declaration adds its description only.
  expect(merged.plan.access!.userFields.region).toEqual({ type: "string", multiple: true, enum: ["TW", "JP"] });
  expect((await describeApp(merged.plan)).access.region!.description).toBe("Regions");
  const same = await compile(
    scoped,
    list,
    doc("UserField", "region", { type: "string", multiple: true, enum: ["JP", "TW"] }),
  );
  expect(same.ok).toBe(true);
  // An integer column narrows a declared number, as it narrows any field.
  const narrowed = await compile(
    orders("seats IN auth.user('seats')"),
    list,
    doc("UserField", "seats", { type: "number", multiple: true }),
  );
  if (!narrowed.ok) throw Error(JSON.stringify(narrowed.diagnostics));
  expect(narrowed.plan.access!.userFields.seats).toEqual({
    type: "number",
    integer: true,
    multiple: true,
  });
  expect(await failure(scoped, list, doc("UserField", "region", { type: "string" }))).toBe(
    'USER_FIELD_CONFLICT UserField \'region\' declares string, but a scope or restrict uses it as string multiple enum ["TW","JP"].',
  );
  expect(await failure(scoped, list, doc("UserField", "region", { type: "integer", multiple: true }))).toContain(
    "USER_FIELD_CONFLICT UserField 'region' declares integer multiple",
  );
  expect(
    await failure(scoped, list, doc("UserField", "region", { type: "string", multiple: true, enum: ["TW"] })),
  ).toContain("USER_FIELD_CONFLICT");
  // A bare restrict term infers a single boolean.
  const every = doc("View", "every", {
    surface: "public",
    restrict: { orders: "region IN auth.user('regions') OR auth.user('allRegions')" },
    sql: "SELECT id FROM orders ORDER BY region, id",
  });
  expect((await compile(orders(), every, doc("UserField", "allRegions", { type: "boolean" }))).ok).toBe(true);
  expect(await failure(orders(), every, doc("UserField", "allRegions", { type: "string" }))).toContain(
    "USER_FIELD_CONFLICT UserField 'allRegions' declares string, but a scope or restrict uses it as boolean.",
  );
});

test("merge details: integer agreement, the inferred definition kept, enum sets compared by exact value, source location", async () => {
  const amounts = doc("Schema", "amounts", {
    title: "Amounts",
    lifecycle: "operational",
    scope: "amount IN auth.user('amount')",
    indexes: [["amount", "id"]],
    schema: { type: "object", required: ["amount"], properties: { amount: { type: "number" } } },
  });
  // a. A declared integer against a number column.
  expect(await failure(amounts, doc("UserField", "amount", { type: "integer", multiple: true }))).toContain(
    "USER_FIELD_CONFLICT UserField 'amount' declares integer multiple, but a scope or restrict uses it as number multiple.",
  );
  // b. An integer column narrows a declared number, whose enum must then hold integers.
  const seats = orders("seats IN auth.user('seats')");
  expect(
    await failure(seats, list, doc("UserField", "seats", { type: "number", multiple: true, enum: [1, 2.5] })),
  ).toContain("USER_FIELD_CONFLICT UserField 'seats' lists a non-integer value");
  const seatsEnum = await compile(
    seats,
    list,
    doc("UserField", "seats", { type: "number", multiple: true, enum: [1, 2] }),
  );
  expect(seatsEnum.ok && seatsEnum.plan.access!.userFields.seats).toEqual({
    type: "number",
    integer: true,
    multiple: true,
    enum: [1, 2],
  });
  // c. Values are compared exactly: two normalizations of one letter are two values, in any order.
  const codes = (values: string[]) =>
    doc("Schema", "codes", {
      title: "Codes",
      lifecycle: "operational",
      scope: "code IN auth.user('code')",
      indexes: [["code", "id"]],
      schema: { type: "object", required: ["code"], properties: { code: { type: "string", enum: values } } },
    });
  const nfc = "\u00e9",
    nfd = "e\u0301";
  expect(
    (await compile(codes([nfc, nfd]), doc("UserField", "code", { type: "string", multiple: true, enum: [nfd, nfc] })))
      .ok,
  ).toBe(true);
  expect(
    await failure(codes([nfc, "x"]), doc("UserField", "code", { type: "string", multiple: true, enum: [nfd, "x"] })),
  ).toContain("USER_FIELD_CONFLICT");
  // d. A matching declaration keeps the inferred definition (its enum order too), so no pin changes.
  const scoped = orders("region IN auth.user('region')");
  const without = await compile(scoped, list),
    declared = await compile(
      scoped,
      list,
      doc("UserField", "region", { type: "string", multiple: true, enum: ["JP", "TW"], description: "Regions" }),
    );
  if (!without.ok || !declared.ok) throw Error("expected both to compile");
  expect(declared.plan.access!.userFields).toEqual(without.plan.access!.userFields);
  expect((await describeApp(declared.plan)).targets.map(t => t._meta.targetHash)).toEqual(
    (await describeApp(without.plan)).targets.map(t => t._meta.targetHash),
  );
  // The conflict points at the UserField document.
  const r = await compile(scoped, list, doc("UserField", "region", { type: "string" }));
  expect(!r.ok && r.diagnostics[0]!.source).toMatchObject({ sourceId: "app.yaml", documentIndex: 2, path: "/spec" });
});

test("an inferred field named like an Object member gets no description in describe", async () => {
  for (const field of ["toString", "constructor"]) {
    const r = await compile(orders(`region IN auth.user('${field}')`), list);
    if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
    expect((await describeApp(r.plan)).access[field]).toEqual({
      type: "string",
      multiple: true,
      enum: ["TW", "JP"],
    });
  }
});

test("a boolean field refuses { all: true } for an application caller and a host caller", () => {
  const fields = { vip: { type: "boolean" as const, multiple: false } };
  expect(() => userCaller({ id: "u", vip: { all: true } }, { fields })).toThrow(
    expect.objectContaining({ code: "USER_FIELD_INVALID", message: "User field 'vip' must be true or false." }),
  );
  expect(() =>
    hostCaller(mantleProps({ layer: "member", user: { id: "h", vip: { all: true } } as never }), {
      tenant: "example",
      fields,
    }),
  ).toThrow(expect.objectContaining({ code: "HOST_CONTRACT", status: 412 }));
  // A set still takes it.
  expect(
    userCaller({ id: "u", duties: { all: true } }, { fields: { duties: { type: "string", multiple: true } } }).fields,
  ).toEqual({ duties: { all: true } });
});

test("the declaration grammar refuses reserved names, a multiple or enumerated boolean, and enum values of another type", async () => {
  for (const [spec, name, message] of [
    [{ type: "string" }, "email", "invalid or reserved user field 'email'"],
    [{ type: "string" }, "mantleTenant", "invalid or reserved user field 'mantleTenant'"],
    [{ type: "string" }, "Duties", "invalid or reserved user field 'Duties'"],
    [{ type: "boolean", multiple: true }, "vip", "a boolean field holds one value"],
    [{ type: "boolean", enum: [true] }, "vip", "a boolean field's values are true and false"],
    [{ type: "date" }, "since", "UserField.spec.type must be one of string, integer, number, boolean"],
    [{ type: "integer", enum: [1, 1.5] }, "seats", "non-empty list of distinct integer values"],
    [{ type: "number", enum: ["1"] }, "amount", "non-empty list of distinct number values"],
    [{ type: "string", enum: ["a", 1] }, "duties", "non-empty list of distinct strings"],
    [{ type: "string", enum: ["a", "a"] }, "duties", "non-empty list of distinct strings"],
    [{ type: "string", enum: [] }, "duties", "non-empty list of distinct strings"],
    [{ type: "string", multiple: "yes" }, "duties", "multiple must be true or false"],
    [{ type: "string", label: "x" }, "duties", "label"],
  ] as const)
    expect(await failure(orders(), list, doc("UserField", name, spec))).toContain(message);
  expect(await failure(orders(), list, duties(), duties())).toContain("UserField");
});

const properties = {
  unit: { type: "string" },
  duty: { type: "string" },
  level: { type: "integer" },
  rate: { type: "number" },
  active: { type: "boolean" },
} as const;
const assignmentSpec = { type: "object", multiple: true, properties };
const assignments = doc("UserField", "assignments", assignmentSpec);
const review = { unit: "east", duty: "review", level: 2, rate: 1.5, active: true };
const submit = { ...review, unit: "west", duty: "submit" };

test("record declarations are closed, bounded and ineligible for row policy", async () => {
  for (const overrides of [
    { multiple: undefined },
    { multiple: false },
    { enum: [] },
    { type: "string" },
    { properties: undefined },
    { properties: null },
    { properties: [] },
    { properties: {} },
    { properties: Object.fromEntries(Array.from({ length: 9 }, (_, i) => ["key" + i, { type: "number" }])) },
    { properties: { ["__proto__"]: { type: "string" } } },
    ...[
      null,
      [],
      "string",
      {},
      { type: "array" },
      { type: "object" },
      { type: "string", enum: ["a"] },
      { type: "string", optional: true },
    ].map(unit => ({ properties: { unit } })),
  ]) {
    expect(await failure(doc("UserField", "assignments", { ...assignmentSpec, ...overrides }))).toContain(
      "INVALID_MANIFEST_ENVELOPE",
    );
  }
  expect(await failure(orders("region IN auth.user('assignments')"), assignments)).toContain("USER_FIELD_CONFLICT");
  const either = doc("View", "either", {
    surface: "public",
    restrict: { orders: "region IN auth.user('regions') OR auth.user('allRegions')" },
    sql: "SELECT id FROM orders ORDER BY region, id",
  });
  expect(await failure(orders(), either, doc("UserField", "allRegions", assignmentSpec))).toContain(
    "USER_FIELD_CONFLICT",
  );
  for (const view of [list, either]) {
    const files = await generateOrThrow("bun-sqlite", [
      { sourceId: "records.yaml", text: [orders(), view, assignments].join("\n---\n") },
    ]);
    expect(files["generated.ts"]).toContain("USER.userRefs(true, 3)");
  }
});

test("record properties are described and pinned, and caller construction validates and freezes every row", async () => {
  const compiled = await compile(orders(), list, assignments);
  const changed = await compile(
    orders(),
    list,
    doc("UserField", "assignments", { ...assignmentSpec, properties: { ...properties, level: { type: "number" } } }),
  );
  if (!compiled.ok || !changed.ok) throw Error("expected valid declarations");
  const { userFields: fields, warnings } = compiled.plan.access!;
  expect(warnings).toEqual([]);
  const described = await describeApp(compiled.plan);
  expect(described.access.assignments).toEqual({
    type: "record",
    multiple: true,
    properties: { ...properties, level: { type: "number", integer: true } },
  });
  expect(described.targets.map(t => t._meta.targetHash)).not.toEqual(
    (await describeApp(changed.plan)).targets.map(t => t._meta.targetHash),
  );
  const caller = (assignments: unknown) => userCaller({ id: "u", assignments }, { fields });
  const first = { ...review };
  const input = [first, submit, first];
  const result = fieldsOf(caller(input)).assignments;
  first.unit = "west";
  input.pop();
  expect(result).toEqual([review, submit, review]);
  expect(Object.isFrozen(result)).toBe(true);
  expect(Array.isArray(result) && result.every(Object.isFrozen)).toBe(true);
  expect(fieldsOf(caller([])).assignments).toEqual([]);
  expect(fieldsOf(caller(Array(64).fill(review))).assignments).toHaveLength(64);
  expect(fieldsOf(caller(undefined))).toEqual({});
  expect(fieldsOf(caller(null))).toEqual({});
  for (const bad of [
    review,
    { all: true },
    [null],
    [[]],
    Array(1),
    Array(65).fill(review),
    [Object.create(review)],
    [{ ...review, extra: true }],
    [{ ...review, active: 1 }],
    [{ ...review, rate: Infinity }],
    [{ ...review, level: 1.2 }],
    [{ unit: "east", duty: "review", level: 2, active: true }],
    ...[null, undefined, [], { all: true }, "", "\0", "\ud800", "é".repeat(129)].map(unit => [
      review,
      { ...review, unit },
    ]),
  ])
    expect(() => caller(bad)).toThrow(expect.objectContaining({ code: "USER_FIELD_INVALID", status: 400 }));
  // A caller from an app with a different declaration cannot bind records into SQL.
  for (const sqlite of [true, false])
    expect(() =>
      userBinds(sqlite)({ k: "user", type: "string", multiple: true, field: "assignments" }, caller([review])),
    ).toThrow("scalar");
  expect(() => scopeInsert([{ column: "unit", field: "assignments", type: "string" }], caller([review]), {})).toThrow(
    "scalar",
  );
});

test("generated boundaries validate a declared-only field and expose it on caller.fields to authorize", async () => {
  const files = await generateOrThrow("bun-sqlite", [
    {
      sourceId: "declared.yaml",
      text: [
        orders(),
        list,
        duties({ description: "Duties" }),
        assignments,
        doc("UserField", "seats", { type: "integer" }),
        doc("UserField", "vip", { type: "boolean" }),
      ].join("\n---\n"),
    },
  ]);
  // The description is describe metadata only: no runtime output carries it.
  for (const name of ["generated.ts", "rest.ts", "mcp.ts"]) expect(files[name]).not.toContain('"description":"Duties"');
  await mkdir(resolve(import.meta.dir, "apps/.generated"), { recursive: true });
  const dir = await mkdtemp(resolve(import.meta.dir, "apps/.generated/declared-fields-")),
    db = new Database(":memory:");
  try {
    await writeGenerated(dir, files);
    db.exec(files["schema.sql"]!);
    const app = await import(resolve(dir, "generated.ts"));
    expect(app.userFields).toEqual({
      assignments: {
        type: "record",
        multiple: true,
        properties: { ...properties, level: { type: "number", integer: true } },
      },
      duties: { type: "string", multiple: true, enum: ["orders", "refund_request"] },
      seats: { type: "number", integer: true, multiple: false },
      vip: { type: "boolean", multiple: false },
    });
    const { targets } = await import(resolve(dir, "access-targets.ts"));
    const { rest } = await import(resolve(dir, "rest.ts"));
    let seen: ReturnType<typeof fieldsOf> | undefined;
    const api = rest({
      gateway: { tenant: "example" },
      db: () => db,
      caller: () => {
        throw Error("Local auth must not load");
      },
      authorize: (_target: unknown, caller: Caller) => {
        seen = fieldsOf(caller);
        if (Array.isArray(seen.assignments))
          return seen.assignments.some(a => a.unit === "west" && a.duty === "review" && a.active === true);
        return !!(seen.duties as readonly string[] | undefined)?.includes("orders");
      },
    });
    const call = async (user: Record<string, unknown>) => {
      seen = undefined;
      const props = mantleProps({ layer: "member", user: { id: "person", ...user } as never });
      return api(
        new Request("https://app.test/api/views/list-orders"),
        {},
        {
          props: { mantle: await pinned(props, targets, "rest:GET /api/views/list-orders") },
        },
      );
    };
    expect((await call({ duties: ["orders"], seats: 2, vip: true })).status).toBe(200);
    expect(seen).toEqual({ duties: ["orders"], seats: 2, vip: true });
    expect((await call({ duties: ["refund_request"] })).status).toBe(403);
    expect((await call({ assignments: [review, submit] })).status).toBe(403);
    expect((await call({ assignments: [{ ...review, unit: "west" }, submit] })).status).toBe(200);
    for (const user of [
      { assignments: [{ ...review, active: "true" }] },
      { assignments: { all: true } },
      { duties: ["other"] },
      { duties: "orders,refund_request" },
      { seats: 1.5 },
      { vip: "true" },
    ]) {
      const response = await call({ duties: ["orders"], ...user });
      expect(response.status).toBe(412);
      expect((await response.json()).error.code).toBe("HOST_CONTRACT");
      expect(seen).toBeUndefined();
    }
    // The same field types, for a host caller built directly and an application's own verified user.
    expect(
      hostCaller(mantleProps({ layer: "member", user: { id: "h", duties: ["orders"] } as never }), {
        tenant: "example",
        fields: app.userFields,
      }),
    ).toMatchObject({ fields: { duties: ["orders"] } });
    expect(userCaller({ id: "u", duties: ["refund_request"], vip: false }, { fields: app.userFields }).fields).toEqual({
      duties: ["refund_request"],
      vip: false,
    });
    expect(() => userCaller({ id: "u", seats: [2] }, { fields: app.userFields })).toThrow("holds one value");
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
