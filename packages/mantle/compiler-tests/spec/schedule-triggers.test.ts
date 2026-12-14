import { describe, expect, it } from "vitest";
import { transformSync } from "esbuild";
import { d1Dialect } from "../../src/build/d1/dialect.js";
import { developerConsole } from "../../src/build/admin/developerConsole.js";
import { compilePlan } from "../../src/build/spec/infrastructure/sql/compilePlan.js";
import { validateProcedureScheduleInput } from "../../src/build/spec/domain/service/ScheduleInputCheck.js";
import { describeApp, diffApp } from "../../src/domain/describe/index.js";
import { hash } from "../../src/domain/describe/target-hash.js";
import { emitValidation } from "../../src/usecase/validation.js";
import { bytes, equal, fail, text } from "../../src/kernel/validation.js";
import { encodeDate, encodeTimestamptz } from "../../src/kernel/scalars.js";
import type { JsonSchema } from "../../src/build/spec/domain/model/ManifestGrammar.js";

const BASE_MANIFEST = `
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: login_codes }
spec:
  title: Login Codes
  ttl: { field: expiresAt, expireAfterSeconds: 0 }
  schema:
    type: object
    required: [code, expiresAt]
    properties:
      code: { type: string }
      expiresAt: { type: string, format: date-time }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: carts }
spec:
  title: Carts
  schema:
    type: object
    required: [cartState]
    properties:
      cartState: { type: string, enum: [open, closed] }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: close-stale-carts }
spec:
  input:
    type: object
    additionalProperties: false
    properties:
      reason: { type: string, enum: [timeout, manual] }
      maxAgeHours: { type: integer, minimum: 1, maximum: 168 }
  output: { type: object }
  handler:
    sql: "UPDATE carts SET cartstate = 'closed' WHERE cartstate = 'open'"
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: admin-only-job }
spec:
  requires:
    auth: { all: [ctx.admin] }
  input: { type: object, additionalProperties: false }
  output: { type: object }
  handler:
    sql: "UPDATE carts SET cartstate = 'closed' WHERE cartstate = 'open'"
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: send-digest }
spec:
  input:
    type: object
    required: [channel]
    additionalProperties: false
    properties:
      channel: { type: string, minLength: 1 }
  output: { type: object }
  handler:
    ref: sendDigest
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: http-close-carts }
spec:
  source: { kind: http, method: POST, path: /api/carts/close }
  target: { procedure: close-stale-carts }
`;

async function compile(extra: string) {
  return compilePlan(
    { sources: [{ sourceId: "app.yaml", text: [BASE_MANIFEST, extra].filter(Boolean).join("\n---\n") }] },
    d1Dialect,
    "operational",
  );
}

describe("ADR-0049: scheduled Triggers (parser, linker, describe, diffApp, Console)", () => {
  it("compiles valid SQL, ref, and TTL sweepExpired schedules into isolated plan.schedules", async () => {
    const res = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: sweep-login-codes }
spec:
  source: { kind: schedule, cron: "*/15 * * * *" }
  target:
    procedure: login_codes.sweepExpired
    input: { limit: 250 }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: close-stale }
spec:
  source: { kind: schedule, cron: "  0   3 * * 1 " }
  target:
    procedure: close-stale-carts
    input: { reason: timeout, maxAgeHours: 24 }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: daily-digest }
spec:
  source: { kind: schedule, cron: "0 9 * * MON-FRI" }
  target:
    procedure: send-digest
    input: { channel: ops }
`);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // Isolated from transport plan.triggers
    expect(Object.keys(res.plan.triggers)).toEqual(["http-close-carts"]);
    expect(res.plan.schedules).toEqual({
      "sweep-login-codes": {
        cron: "*/15 * * * *",
        procedure: "login_codes.sweepExpired",
        input: { limit: 250 },
        sweep: true,
      },
      "close-stale": {
        cron: "0 3 * * 1",
        procedure: "close-stale-carts",
        input: { reason: "timeout", maxAgeHours: 24 },
      },
      "daily-digest": {
        cron: "0 9 * * MON-FRI",
        procedure: "send-digest",
        input: { channel: "ops" },
      },
    });
  });

  it("preserves byte-identical describe, targetHash, and Console when no schedules are declared, and never mutates targetHash when schedules are added", async () => {
    const base = await compile("");
    expect(base.ok).toBe(true);
    if (!base.ok) return;
    const baseDesc = await describeApp(base.plan);
    expect(baseDesc.schedules).toBeUndefined();
    expect(developerConsole(base.plan).operations.schedules).toEqual([]);

    const withSchedules = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: close-stale }
spec:
  source: { kind: schedule, cron: "0 3 * * 1" }
  target: { procedure: close-stale-carts, input: { reason: timeout } }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: sweep-login-codes }
spec:
  source: { kind: schedule, cron: "*/15 * * * *" }
  target: { procedure: login_codes.sweepExpired }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: daily-digest }
spec:
  source: { kind: schedule, cron: "0 9 * * 1-5" }
  target: { procedure: send-digest, input: { channel: secret-ops-channel } }
`);
    expect(withSchedules.ok).toBe(true);
    if (!withSchedules.ok) return;
    const nextDesc = await describeApp(withSchedules.plan);

    // Zero targetHash or surface pollution (send-digest is schedule-only and must not become rest/public)
    expect(nextDesc.targets).toEqual(baseDesc.targets);
    expect(nextDesc.schemaVersion).toBe(1);
    expect(nextDesc.manifestCounts?.triggers).toBe(4); // HTTP and three schedules, including the TTL sweep
    expect(nextDesc.schedules).toEqual({
      "close-stale": {
        cron: "0 3 * * 1",
        procedure: "close-stale-carts",
        hasInput: true,
        inputHash: await hash({ reason: "timeout" }),
      },
      "daily-digest": {
        cron: "0 9 * * 1-5",
        procedure: "send-digest",
        hasInput: true,
        inputHash: await hash({ channel: "secret-ops-channel" }),
      },
      "sweep-login-codes": { cron: "*/15 * * * *", procedure: "login_codes.sweepExpired", hasInput: false },
    });
    // Static input values never leak into describe JSON
    expect(JSON.stringify(nextDesc)).not.toContain("secret-ops-channel");

    // Developer Console wiring (matches Admin UI DeveloperConsoleSnapshot["operations"]["schedules"] shape)
    const consoleSnap = developerConsole(withSchedules.plan);
    const digest = consoleSnap.graph.atoms.find(atom => atom.id === "Procedure:send-digest");
    expect(digest).toMatchObject({ audience: "system" });
    expect(digest).not.toHaveProperty("storeOnly");
    expect(consoleSnap.logic.procedures.find(p => p.name === "send-digest")?.audience).toBe("system");
    // A procedure shared by HTTP and a schedule keeps its HTTP audience.
    expect(consoleSnap.logic.procedures.find(p => p.name === "close-stale-carts")?.audience).toBe("public");
    expect(consoleSnap.operations.schedules).toEqual([
      {
        id: "close-stale",
        cron: "0 3 * * 1",
        procedure: "close-stale-carts",
        hasInput: true,
        enabled: true,
        registration: "not-observed",
      },
      {
        id: "daily-digest",
        cron: "0 9 * * 1-5",
        procedure: "send-digest",
        hasInput: true,
        enabled: true,
        registration: "not-observed",
      },
      {
        id: "sweep-login-codes",
        cron: "*/15 * * * *",
        procedure: "login_codes.sweepExpired",
        hasInput: false,
        enabled: true,
        registration: "not-observed",
        targetKind: "schema",
        schema: "login_codes",
      },
    ]);
    expect(consoleSnap.logic.triggers.find(t => t.name === "sweep-login-codes")).toMatchObject({
      target: "login_codes",
      targetKind: "schema",
      source: { kind: "schedule", cron: "*/15 * * * *" },
      audience: "system",
    });
    expect(consoleSnap.graph.relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "Trigger:sweep-login-codes:target:login_codes",
          sourceId: "Trigger:sweep-login-codes",
          targetId: "Schema:login_codes",
          value: "login_codes.sweepExpired",
        }),
        expect.objectContaining({
          id: "Trigger:close-stale:target:close-stale-carts",
          sourceId: "Trigger:close-stale",
          targetId: "Procedure:close-stale-carts",
          value: "close-stale-carts",
        }),
      ]),
    );
  });

  it("diffApp reports schedule additions as widened, removals as narrowed, and field edits as changed", async () => {
    const v1 = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: sweep-login-codes }
spec:
  source: { kind: schedule, cron: "*/15 * * * *" }
  target: { procedure: login_codes.sweepExpired }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: close-stale }
spec:
  source: { kind: schedule, cron: "0 3 * * 1" }
  target: { procedure: close-stale-carts }
`);
    const v2 = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: sweep-login-codes }
spec:
  source: { kind: schedule, cron: "*/30 * * * *" }
  target: { procedure: login_codes.sweepExpired, input: { limit: 100 } }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: daily-digest }
spec:
  source: { kind: schedule, cron: "0 9 * * 1-5" }
  target: { procedure: send-digest, input: { channel: ops } }
`);
    const v3 = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: sweep-login-codes }
spec:
  source: { kind: schedule, cron: "*/30 * * * *" }
  target: { procedure: login_codes.sweepExpired, input: { limit: 500 } }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: daily-digest }
spec:
  source: { kind: schedule, cron: "0 9 * * 1-5" }
  target: { procedure: send-digest, input: { channel: ops } }
`);
    expect(v1.ok && v2.ok && v3.ok).toBe(true);
    if (!v1.ok || !v2.ok || !v3.ok) return;
    const h100 = await hash({ limit: 100 });
    const h500 = await hash({ limit: 500 });
    const hOps = await hash({ channel: "ops" });
    const d1 = await describeApp(v1.plan),
      d2 = await describeApp(v2.plan),
      d3 = await describeApp(v3.plan);
    expect(diffApp(d1, d2)).toEqual([
      {
        id: "schedule:close-stale",
        field: "schedule",
        direction: "narrowed",
        before: { cron: "0 3 * * 1", procedure: "close-stale-carts", hasInput: false },
      },
      {
        id: "schedule:daily-digest",
        field: "schedule",
        direction: "widened",
        after: { cron: "0 9 * * 1-5", procedure: "send-digest", hasInput: true, inputHash: hOps },
      },
      {
        id: "schedule:sweep-login-codes",
        field: "cron",
        direction: "changed",
        before: "*/15 * * * *",
        after: "*/30 * * * *",
      },
      {
        id: "schedule:sweep-login-codes",
        field: "hasInput",
        direction: "changed",
        before: false,
        after: true,
      },
      {
        id: "schedule:sweep-login-codes",
        field: "inputHash",
        direction: "changed",
        before: undefined,
        after: h100,
      },
    ]);
    // Static input value edit with hasInput unchanged still surfaces via inputHash without leaking literals
    expect(diffApp(d2, d3)).toEqual([
      {
        id: "schedule:sweep-login-codes",
        field: "inputHash",
        direction: "changed",
        before: h100,
        after: h500,
      },
    ]);
  });

  it("refuses invalid POSIX crons and disallowed source/target keys at parse time", async () => {
    const badSpecs = [
      `source: { kind: schedule, cron: "0 3 * * 7" }\n  target: { procedure: close-stale-carts }`,
      `source: { kind: schedule, cron: "0 3 1 * 1" }\n  target: { procedure: close-stale-carts }`,
      `source: { kind: schedule, cron: "01 * * * *" }\n  target: { procedure: close-stale-carts }`,
      `source: { kind: schedule, cron: "0 3 * * 5-1" }\n  target: { procedure: close-stale-carts }`,
      `source: { kind: schedule, cron: "* * *" }\n  target: { procedure: close-stale-carts }`,
      `source: { kind: schedule, cron: "*/999999999999999999999 * * * *" }\n  target: { procedure: close-stale-carts }`,
      `source: { kind: schedule, cron: "0 3 * * 1\\u000b" }\n  target: { procedure: close-stale-carts }`,
      `source: { kind: schedule, cron: "0 3 * * 1\\u00a0" }\n  target: { procedure: close-stale-carts }`,
      `source: { kind: schedule, cron: "0 3 * * 1", enabled: true }\n  target: { procedure: close-stale-carts }`,
      `source: { kind: schedule, cron: "0 3 * * 1" }\n  target: { view: some-view }`,
      `source: { kind: schedule, cron: "0 3 * * 1" }\n  target: { procedure: close-stale-carts, input: [1, 2] }`,
      `source: { kind: http, method: POST, path: /api/x }\n  target: { procedure: close-stale-carts, input: { reason: timeout } }`,
    ];
    for (const spec of badSpecs) {
      const res = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: bad }
spec:
  ${spec}
`);
      expect(res.ok, spec).toBe(false);
      if (!res.ok) expect(res.diagnostics[0]?.code).toBe("INVALID_MANIFEST_ENVELOPE");
    }
  });

  it("refuses Procedures requiring auth, unknown targets, and non-TTL sweepExpired at link time", async () => {
    const authRes = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: bad-auth }
spec:
  source: { kind: schedule, cron: "0 3 * * 1" }
  target: { procedure: admin-only-job }
`);
    expect(authRes.ok).toBe(false);
    if (!authRes.ok) {
      expect(authRes.diagnostics[0]?.code).toBe("TRIGGER_SCHEDULE_REQUIRES_AUTH");
      expect(authRes.diagnostics[0]?.message).toContain("ctx.admin");
    }

    const noTtlRes = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: bad-sweep }
spec:
  source: { kind: schedule, cron: "*/15 * * * *" }
  target: { procedure: carts.sweepExpired }
`);
    expect(noTtlRes.ok).toBe(false);
    if (!noTtlRes.ok) {
      expect(noTtlRes.diagnostics[0]?.code).toBe("TRIGGER_TARGET_PROCEDURE_UNKNOWN");
      expect(noTtlRes.diagnostics[0]?.message).toContain("spec.ttl");
    }

    const missingRes = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: missing-proc }
spec:
  source: { kind: schedule, cron: "*/15 * * * *" }
  target: { procedure: nope }
`);
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.diagnostics[0]?.code).toBe("TRIGGER_TARGET_PROCEDURE_UNKNOWN");
    }
  });

  it("refuses invalid static target.input for both TTL sweepExpired and declared Procedures", async () => {
    const badInputs = [
      { proc: "login_codes.sweepExpired", input: `{ cursor: "abc" }` },
      { proc: "login_codes.sweepExpired", input: `{ delete: false }` },
      { proc: "login_codes.sweepExpired", input: `{ limit: 0 }` },
      { proc: "login_codes.sweepExpired", input: `{ limit: 501 }` },
      { proc: "login_codes.sweepExpired", input: `{ limit: 1.5 }` },
      { proc: "login_codes.sweepExpired", input: `{ extra: true }` },
      { proc: "close-stale-carts", input: `{ reason: "typo" }` },
      { proc: "close-stale-carts", input: `{ maxAgeHours: 999 }` },
      { proc: "close-stale-carts", input: `{ unknownKey: 1 }` },
      { proc: "send-digest", input: undefined }, // missing required `channel`
    ];
    for (const { proc, input } of badInputs) {
      const res = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: bad-input }
spec:
  source: { kind: schedule, cron: "0 3 * * 1" }
  target:
    procedure: ${proc}
    ${input !== undefined ? `input: ${input}` : ""}
`);
      expect(res.ok, `${proc} ${input ?? "{}"}`).toBe(false);
      if (!res.ok) expect(res.diagnostics[0]?.code).toBe("TRIGGER_SCHEDULE_INPUT_INVALID");
    }
  });

  it("matches usecase/validation.ts 1:1 across every supported JSON Schema keyword (parity test)", () => {
    const compileValidator = (schema: JsonSchema) => {
      const generated = emitValidation({ views: {}, procedures: { test: { input: schema } } })[
        "validation/procedures/test.ts"
      ]!;
      const js = transformSync(generated, { loader: "ts" })
        .code.replace(/^import .*$/gm, "")
        .replace(/^export function validate\(/m, "return function validate(");
      return new Function("fail", "equal", "text", "bytes", "encodeDate", "encodeTimestamptz", js)(
        fail,
        equal,
        text,
        bytes,
        encodeDate,
        encodeTimestamptz,
      ) as (raw: unknown) => Record<string, unknown>;
    };

    const assertParity = (label: string, schema: JsonSchema, cases: readonly [Record<string, unknown>, boolean][]) => {
      const compiledValidate = compileValidator(schema);
      for (const [sample, expected] of cases) {
        const staticOk = validateProcedureScheduleInput(schema, sample) === undefined;
        let runtimeOk = true;
        try {
          compiledValidate(sample);
        } catch {
          runtimeOk = false;
        }
        expect(staticOk, `${label}: static vs runtime on ${JSON.stringify(sample)}`).toBe(runtimeOk);
        expect(staticOk, `${label}: expected ${expected} on ${JSON.stringify(sample)}`).toBe(expected);
      }
    };

    // 1. Scalar bounds, formats, $ref, nullable, multi-type, enum, const, dependentRequired, if/then/else, nested objects, arrays
    assertParity(
      "scalars+arrays+nested+rules",
      {
        type: "object",
        additionalProperties: false,
        $defs: {
          tag: { type: "string", minLength: 2, maxLength: 5, "x-mantle-maxBytes": 6, pattern: "^[a-z😀]+$" },
        },
        required: ["kind"],
        properties: {
          kind: { type: "string", enum: ["a", "b"] },
          fixed: { const: { mode: "strict" } },
          count: { type: "integer", minimum: 1, maximum: 10 },
          ratio: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
          step: { type: "number", multipleOf: 0.1 },
          email: { type: "string", format: "email" },
          url: { type: "string", format: "uri" },
          day: { type: "string", format: "date" },
          at: { type: "string", format: "date-time" },
          tag: { $ref: "#/$defs/tag" },
          optText: { type: ["string", "null"] },
          extra: { type: "string", nullable: true },
          note: { type: "string" },
          fallback: { type: "string" },
          items: {
            type: "array",
            minItems: 1,
            maxItems: 2,
            items: { type: "integer", minimum: 10 },
          },
          nested: {
            type: "object",
            additionalProperties: false,
            required: ["id"],
            properties: { id: { type: "string", minLength: 1 } },
          },
        },
        dependentRequired: { extra: ["note"] },
        if: { properties: { kind: { const: "b" } }, required: ["kind"] },
        then: { required: ["count"] },
        else: { required: ["fallback"] },
      },
      [
        [{ kind: "a", fallback: "ok" }, true],
        [{ kind: "a" }, false], // fails `else` requiring fallback
        [{ kind: "b" }, false], // fails `then` requiring count
        [{ kind: "b", count: 5 }, true],
        [{ kind: "a", fallback: "ok", fixed: { mode: "strict" } }, true],
        [{ kind: "a", fallback: "ok", fixed: { mode: "loose" } }, false], // fails const
        [{ kind: "a", fallback: "ok", count: 0 }, false], // fails minimum
        [{ kind: "a", fallback: "ok", count: 11 }, false], // fails maximum
        [{ kind: "a", fallback: "ok", count: 9007199254740993 }, false], // unsafe integer
        [{ kind: "a", fallback: "ok", ratio: 0.5 }, true],
        [{ kind: "a", fallback: "ok", ratio: 0 }, false], // fails exclusiveMinimum
        [{ kind: "a", fallback: "ok", ratio: 1 }, false], // fails exclusiveMaximum
        [{ kind: "a", fallback: "ok", step: 0.30000000001 }, true], // within 1e-9 tolerance
        [{ kind: "a", fallback: "ok", step: 0.35 }, false], // violates multipleOf
        [{ kind: "a", fallback: "ok", email: "ops@example.com" }, true],
        [{ kind: "a", fallback: "ok", email: "not-an-email" }, false],
        [{ kind: "a", fallback: "ok", url: "https://example.com/hook" }, true],
        [{ kind: "a", fallback: "ok", url: "ftp://example.com" }, false],
        [{ kind: "a", fallback: "ok", day: "2026-12-11" }, true],
        [{ kind: "a", fallback: "ok", day: "2026-02-30" }, false],
        [{ kind: "a", fallback: "ok", at: "2026-12-11T00:00:00Z" }, true],
        [{ kind: "a", fallback: "ok", at: "not-a-timestamp" }, false],
        [{ kind: "a", fallback: "ok", tag: "a😀" }, true], // 2 code points, 5 UTF-8 bytes
        [{ kind: "a", fallback: "ok", tag: "a" }, false], // fails minLength
        [{ kind: "a", fallback: "ok", tag: "abcdef" }, false], // fails maxLength
        [{ kind: "a", fallback: "ok", tag: "😀😀" }, false], // 2 code points, 8 UTF-8 bytes -> fails x-mantle-maxBytes
        [{ kind: "a", fallback: "ok", tag: "AB" }, false], // fails pattern
        [{ kind: "a", fallback: "ok", optText: null }, true],
        [{ kind: "a", fallback: "ok", optText: "hi" }, true],
        [{ kind: "a", fallback: "ok", optText: 42 }, false],
        [{ kind: "a", fallback: "ok", extra: null }, false], // fails dependentRequired
        [{ kind: "a", fallback: "ok", extra: null, note: "ok" }, true],
        [{ kind: "a", fallback: "ok", items: [10, 20] }, true],
        [{ kind: "a", fallback: "ok", items: [] }, false], // fails minItems
        [{ kind: "a", fallback: "ok", items: [10, 20, 30] }, false], // fails maxItems
        [{ kind: "a", fallback: "ok", items: [5] }, false], // fails items sub-schema
        [{ kind: "a", fallback: "ok", nested: { id: "n1" } }, true],
        [{ kind: "a", fallback: "ok", nested: {} }, false], // nested missing required
        [{ kind: "a", fallback: "ok", nested: { id: "n1", extra: 1 } }, false], // nested unknown field
        [{ kind: "a", fallback: "ok", unknown: 1 }, false],
      ],
    );

    // 2. anyOf required branches
    assertParity(
      "anyOf",
      {
        type: "object",
        additionalProperties: false,
        properties: { a: { type: "string" }, b: { type: "integer" }, c: { type: "boolean" } },
        anyOf: [{ required: ["a"] }, { required: ["b", "c"] }],
      },
      [
        [{ a: "ok" }, true],
        [{ b: 1, c: true }, true],
        [{ b: 1 }, false],
        [{}, false],
      ],
    );

    // 3. minProperties, maxProperties, propertyNames (not + pattern + maxLength), and schema-valued additionalProperties
    assertParity(
      "object-map-constraints",
      {
        type: "object",
        minProperties: 1,
        maxProperties: 2,
        propertyNames: {
          not: { enum: ["forbidden"] },
          pattern: "^[a-z]+$",
          maxLength: 8,
        },
        additionalProperties: { type: "integer", minimum: 0 },
      },
      [
        [{ alpha: 0 }, true],
        [{ alpha: 1, beta: 2 }, true],
        [{}, false], // fails minProperties
        [{ alpha: 1, beta: 2, gamma: 3 }, false], // fails maxProperties
        [{ forbidden: 1 }, false], // fails propertyNames.not
        [{ BAD: 1 }, false], // fails propertyNames.pattern
        [{ toolongkey: 1 }, false], // fails propertyNames.maxLength
        [{ alpha: -1 }, false], // fails additionalProperties schema
        [{ alpha: "nope" }, false], // fails additionalProperties type
      ],
    );
  });

  it("normalizes month/weekday case, handles prototype trigger names in diffApp, rejects TTL name collisions, and guards malformed schemas", async () => {
    // 1. Case normalization on month & weekday names
    const lowerCron = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: constructor }
spec:
  source: { kind: schedule, cron: "0 9 * jan mon-fri" }
  target: { procedure: close-stale-carts }
`);
    expect(lowerCron.ok).toBe(true);
    if (!lowerCron.ok) return;
    expect(lowerCron.plan.schedules?.["constructor"]?.cron).toBe("0 9 * JAN MON-FRI");

    // 2. diffApp treats prototype-named schedule addition/removal as widened/narrowed (never changed)
    const base = await compile("");
    expect(base.ok).toBe(true);
    if (!base.ok) return;
    const baseDesc = await describeApp(base.plan);
    const ctorDesc = await describeApp(lowerCron.plan);
    expect(diffApp(baseDesc, ctorDesc)).toEqual([
      {
        id: "schedule:constructor",
        field: "schedule",
        direction: "widened",
        after: { cron: "0 9 * JAN MON-FRI", procedure: "close-stale-carts", hasInput: false },
      },
    ]);
    expect(diffApp(ctorDesc, baseDesc)).toEqual([
      {
        id: "schedule:constructor",
        field: "schedule",
        direction: "narrowed",
        before: { cron: "0 9 * JAN MON-FRI", procedure: "close-stale-carts", hasInput: false },
      },
    ]);

    // 3. Exact TTL sweepExpired name collision is rejected at link time before describe
    const collision = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: login_codes.sweepExpired }
spec:
  input: { type: object, additionalProperties: false }
  output: { type: object }
  handler: { sql: "UPDATE carts SET cartstate = 'closed' WHERE cartstate = 'open'" }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: colliding-sweep }
spec:
  source: { kind: schedule, cron: "*/15 * * * *" }
  target: { procedure: login_codes.sweepExpired }
`);
    expect(collision.ok).toBe(false);
    if (!collision.ok) expect(collision.diagnostics[0]?.code).toBe("INVALID_MANIFEST_ENVELOPE");

    // 4. Malformed Procedure input schemas return structured diagnostics instead of throwing TypeError (including omitted optional properties & non-string formats)
    const malformedSchemas = [
      `properties: { n: { type: string } }\n    dependentRequired: { n: 4 }`,
      `properties: { n: { type: number, multipleOf: 0 } }`,
      `properties: { n: { type: string }, unused: { type: number, multipleOf: 0 } }`,
      `properties: { n: { type: string }, unused: { type: string, format: [email] } }`,
      `properties: { n: { type: string } }\n    required: 42`,
      `properties: { n: { type: string } }\n    anyOf: [{ type: object }]`,
    ];
    for (const body of malformedSchemas) {
      const res = await compile(`
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: bad-schema-proc }
spec:
  input:
    type: object
    ${body}
  output: { type: object }
  handler: { sql: "UPDATE carts SET cartstate = 'closed' WHERE cartstate = 'open'" }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: bad-schema-sched }
spec:
  source: { kind: schedule, cron: "0 3 * * 1" }
  target: { procedure: bad-schema-proc, input: { n: "x" } }
`);
      expect(res.ok, body).toBe(false);
      if (!res.ok) expect(res.diagnostics.some(d => d.code === "TRIGGER_SCHEDULE_INPUT_INVALID")).toBe(true);
    }
  });
});
