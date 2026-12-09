import { describe, expect, it } from "vitest";
import {
  compilePlan,
  developerConsole,
  d1Dialect,
  postgresDialect,
  sqliteSchema,
  postgresSchema,
} from "../../src/build/compiler.js";
import { describeApp, diffApp } from "../../src/domain/describe/index.js";
import { generateFromSources } from "../../src/infrastructure/generate.js";
import { dbTriggerIdent, transitionCheckIdent } from "../../src/build/spec/domain/service/DbTriggerChecks.js";

const doc = (kind: string, name: string, spec: Record<string, unknown>) =>
  JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind, metadata: { name }, spec });

const compile = (yamlDocs: string[], target: "sqlite" | "postgres" = "sqlite") =>
  compilePlan(
    { sources: yamlDocs.map((text, i) => ({ sourceId: `m-${i}.yaml`, text })) },
    target === "postgres" ? postgresDialect() : d1Dialect,
    "operational",
  );

const ordersSchema = (extra: Record<string, unknown> = {}) =>
  doc("Schema", "orders", {
    title: "Orders",
    lifecycle: "operational",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["orderState", "amount"],
      properties: {
        orderState: { type: "string", enum: ["draft", "approved", "paid", "closed"] },
        amount: { type: "integer", minimum: 0 },
        notes: { type: "string" },
        flagged: { type: "boolean" },
      },
    },
    ...extra,
  });

const outboxSchema = (extra: Record<string, unknown> = {}) =>
  doc("Schema", "outbox_events", {
    title: "Outbox events",
    lifecycle: "operational",
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["topic", "entityId", "entityVersion"],
      properties: {
        topic: { type: "string" },
        entityId: { type: "string", "x-mantle-ref": "orders" },
        entityVersion: { type: "integer" },
        note: { type: "string" },
      },
    },
    ...extra,
  });

describe("ADR-0048: Schema.spec.transitionChecks", () => {
  it("compiles valid transitionChecks and emits quoted camelCase physical columns on SQLite and PostgreSQL", async () => {
    const manifest = [
      ordersSchema({
        transitionChecks: [
          {
            name: "closed-is-terminal",
            when: "OLD.orderState IS DISTINCT FROM 'closed' OR NEW.orderState = 'closed'",
            message: "Closed orders cannot be reopened.",
          },
          {
            name: "amount-immutable-after-paid",
            when: "OLD.orderState NOT IN ('paid', 'closed') OR NEW.amount IS NOT DISTINCT FROM OLD.amount",
            message: "Order amount cannot change after payment.",
          },
          {
            name: "created-at-unchanged",
            when: "OLD.created_at IS NOT DISTINCT FROM NEW.created_at AND OLD.updated_at IS NOT NULL",
            message: "Creation timestamp cannot change.",
          },
          {
            name: "lower-check-fn",
            when: "lower(NEW.orderState) <> 'invalid'",
            message: "State cannot be invalid.",
          },
        ],
      }),
    ];

    const sq = await compile(manifest, "sqlite");
    expect(sq.ok).toBe(true);
    if (!sq.ok) return;
    const sqDdl = sqliteSchema(sq.plan.schemas, sq.plan.dbTriggers).join(";\n");
    expect(sqDdl).toContain(
      'BEFORE UPDATE ON "orders" WHEN (OLD."orderstate" IS DISTINCT FROM \'closed\' OR NEW."orderstate" = \'closed\') IS NOT TRUE',
    );
    expect(sqDdl).toContain("RAISE(ABORT, 'MANTLE_CHECK orders: closed-is-terminal')");

    const pg = await compile(manifest, "postgres");
    expect(pg.ok).toBe(true);
    if (!pg.ok) return;
    const pgDdl = postgresSchema(pg.plan.schemas, pg.plan.dbTriggers).join(";\n");
    expect(pgDdl).toContain("SECURITY INVOKER SET search_path = ''");
    expect(pgDdl).toContain(
      "IF (OLD.\"orderstate\" IS DISTINCT FROM 'closed' OR NEW.\"orderstate\" = 'closed') IS NOT TRUE THEN",
    );
    expect(pgDdl).toContain(
      "RAISE check_violation USING MESSAGE = 'MANTLE_CHECK orders: closed-is-terminal', CONSTRAINT = 'closed-is-terminal', TABLE = 'orders'",
    );
    expect(pgDdl).toContain('pg_catalog.lower(CAST((NEW."orderstate") AS pg_catalog.text) COLLATE pg_catalog."C")');
  });

  it("handles 64-bit integer and float8 literals safely on PostgreSQL, rejects json equality, qualified operators, and ':' schema names", async () => {
    const withJsonAndBigInt = doc("Schema", "items", {
      title: "Items",
      lifecycle: "operational",
      schema: {
        type: "object",
        required: ["qty", "ratio"],
        properties: {
          qty: { type: "integer" },
          ratio: { type: "number" },
          meta: { type: "object" },
        },
      },
      transitionChecks: [
        {
          name: "big-int-and-float",
          when: "NEW.qty <= 3000000000 AND NEW.ratio >= 0.1 AND (OLD.meta IS NULL OR NEW.meta IS NOT NULL)",
          message: "Numeric bounds and JSON nullability.",
        },
      ],
    });
    const pg = await compile([withJsonAndBigInt], "postgres");
    expect(pg.ok).toBe(true);
    if (!pg.ok) return;
    const pgDdl = postgresSchema(pg.plan.schemas, pg.plan.dbTriggers).join(";\n");
    expect(pgDdl).toContain("CAST(3000000000 AS pg_catalog.int8)");
    expect(pgDdl).toContain("CAST(0.1 AS pg_catalog.float8)");

    // lower()/upper() pin COLLATE pg_catalog."C" on PostgreSQL so ASCII folding matches SQLite regardless of DB locale
    const caseFold = await compile(
      [
        ordersSchema({
          transitionChecks: [
            { name: "ascii-fold", when: "lower(NEW.orderState) <> 'blocked' AND upper('é') = 'é'", message: "m" },
          ],
        }),
      ],
      "postgres",
    );
    expect(caseFold.ok).toBe(true);
    if (caseFold.ok) {
      const foldDdl = postgresSchema(caseFold.plan.schemas, caseFold.plan.dbTriggers).join(";\n");
      expect(foldDdl).toContain('pg_catalog.lower(CAST((NEW."orderstate") AS pg_catalog.text) COLLATE pg_catalog."C")');
      expect(foldDdl).toContain("pg_catalog.upper(CAST(('é') AS pg_catalog.text) COLLATE pg_catalog.\"C\")");
    }

    const jsonEq = await compile([
      doc("Schema", "items", {
        title: "Items",
        lifecycle: "operational",
        schema: { type: "object", properties: { meta: { type: "object" } } },
        transitionChecks: [{ name: "no-json-eq", when: "OLD.meta IS DISTINCT FROM NEW.meta", message: "m" }],
      }),
    ]);
    expect(jsonEq.ok).toBe(false);
    if (!jsonEq.ok) expect(jsonEq.diagnostics[0]?.code).toBe("SCHEMA_TRANSITION_CHECK_INVALID");

    const qualOp = await compile([
      ordersSchema({
        transitionChecks: [{ name: "bad-op", when: "NEW.amount OPERATOR(pg_catalog.=) OLD.amount", message: "m" }],
      }),
    ]);
    expect(qualOp.ok).toBe(false);
    if (!qualOp.ok) expect(qualOp.diagnostics[0]?.code).toBe("SCHEMA_TRANSITION_CHECK_INVALID");

    const colonSchema = await compile([
      doc("Schema", "order:events", {
        title: "Order events",
        lifecycle: "operational",
        schema: { type: "object", required: ["n"], properties: { n: { type: "integer" } } },
        transitionChecks: [{ name: "monotonic", when: "NEW.n >= OLD.n", message: "m" }],
      }),
    ]);
    expect(colonSchema.ok).toBe(false);
    if (!colonSchema.ok) expect(colonSchema.diagnostics[0]?.code).toBe("SCHEMA_TRANSITION_CHECK_INVALID");

    // Newline in Schema name refused when transitionChecks is declared
    const newlineSchema = await compile([
      doc("Schema", "order\nevents", {
        title: "Order events",
        lifecycle: "operational",
        schema: { type: "object", required: ["n"], properties: { n: { type: "integer" } } },
        transitionChecks: [{ name: "monotonic", when: "NEW.n >= OLD.n", message: "m" }],
      }),
    ]);
    expect(newlineSchema.ok).toBe(false);
    if (!newlineSchema.ok) expect(newlineSchema.diagnostics[0]?.code).toBe("SCHEMA_TRANSITION_CHECK_INVALID");

    // Mixed integer vs real comparisons refused (avoids 2^53 float8 rounding divergence)
    const mixedNum = await compile([
      ordersSchema({
        transitionChecks: [{ name: "mixed", when: "NEW.amount IS NOT DISTINCT FROM 9007199254740992.0", message: "m" }],
      }),
    ]);
    expect(mixedNum.ok).toBe(false);
    if (!mixedNum.ok) expect(mixedNum.diagnostics[0]?.code).toBe("SCHEMA_TRANSITION_CHECK_INVALID");

    // Non-decimal PG literals (0b/0o/0x/underscore), underflowing float8, float arithmetic,
    // and untyped NULL in simple CASE / IN / BETWEEN are all refused.
    for (const expr of [
      "NEW.amount >= 0b10",
      "NEW.amount >= 0o10",
      "NEW.amount >= 0x10",
      "NEW.amount >= 1_000",
      "NEW.amount >= 0b10000000000000000000000000000000",
      "NEW.amount >= 1 /* outer /* inner */ -- */ + 0b10",
      "NEW.ratio = 1e-999",
      "(NEW.ratio + NEW.ratio) >= 0.0",
      "CASE NULL WHEN NEW.flag THEN true ELSE false END",
      "CASE NEW.flag WHEN NULL THEN true ELSE false END",
      "NULL IN (NEW.flag, true)",
      "NEW.flag IN (true, NULL)",
      "NEW.flag NOT IN (true, NULL)",
      "NULL BETWEEN NEW.amount AND 10",
      "NEW.amount BETWEEN NULL AND 10",
    ]) {
      const bad = await compile([
        doc("Schema", "items", {
          title: "Items",
          lifecycle: "operational",
          schema: {
            type: "object",
            required: ["amount", "ratio", "flag"],
            properties: {
              amount: { type: "integer" },
              ratio: { type: "number" },
              flag: { type: "boolean" },
            },
          },
          transitionChecks: [{ name: "bad-lit", when: expr, message: "m" }],
        }),
      ]);
      expect(bad.ok).toBe(false);
      if (!bad.ok) expect(bad.diagnostics[0]?.code).toBe("SCHEMA_TRANSITION_CHECK_INVALID");
    }

    // Float arithmetic also refused in DB trigger insert.values (prevents SQLite Inf vs PG overflow divergence)
    const floatArithValue = await compile([
      doc("Schema", "metrics", {
        title: "Metrics",
        lifecycle: "operational",
        schema: { type: "object", required: ["ratio"], properties: { ratio: { type: "number" } } },
      }),
      doc("Schema", "metrics_log", {
        title: "Metrics log",
        lifecycle: "operational",
        schema: { type: "object", required: ["doubled"], properties: { doubled: { type: "number" } } },
      }),
      doc("Trigger", "log-metrics", {
        on: { schema: "metrics", events: ["insert"] },
        insert: { schema: "metrics_log", values: { doubled: "NEW.ratio + NEW.ratio" } },
      }),
    ]);
    expect(floatArithValue.ok).toBe(false);
    if (!floatArithValue.ok) expect(floatArithValue.diagnostics[0]?.code).toBe("TRIGGER_DB_VALUE_INVALID");

    // Dollar-quoted strings containing hex/underscore lookalikes are valid string literals in both `when` and `insert.values`,
    // while non-decimal literals following nested comments are still refused in `insert.values`.
    const dollarStringOk = await compile([
      ordersSchema({
        transitionChecks: [
          {
            name: "dollar-quote-text",
            when: "NEW.orderState <> $$0x10$$ AND NEW.orderState <> $tag$1_000$tag$",
            message: "m",
          },
        ],
      }),
      outboxSchema(),
      doc("Trigger", "t-dollar", {
        on: { schema: "orders", events: ["insert"] },
        when: "NEW.orderState = $$0x10$$",
        insert: {
          schema: "outbox_events",
          values: { topic: "$$0x10$$", entityId: "NEW.id", entityVersion: "NEW.version" },
        },
      }),
    ]);
    expect(dollarStringOk.ok).toBe(true);

    const nestedCommentNonDecimalValue = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "t-nested-comment", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "outbox_events",
          values: {
            topic: "'ok'",
            entityId: "NEW.id",
            entityVersion: "1 /* outer /* inner */ -- */ + 0b10",
          },
        },
      }),
    ]);
    expect(nestedCommentNonDecimalValue.ok).toBe(false);
    if (!nestedCommentNonDecimalValue.ok) {
      expect(nestedCommentNonDecimalValue.diagnostics[0]?.code).toBe("TRIGGER_DB_VALUE_INVALID");
    }
  });

  it("produces collision-free <= 63-byte physical names for tricky (schema, name) pairs", () => {
    const a = transitionCheckIdent("a_b", "c");
    const b = transitionCheckIdent("a", "b_c");
    expect(a.trigger).not.toBe(b.trigger);
    expect(a.fn).not.toBe(b.fn);

    const longA = transitionCheckIdent("very_long_schema_name_alpha_beta", "very_long_transition_check_name_one");
    const longB = transitionCheckIdent("very_long_schema_name_alpha_beta", "very_long_transition_check_name_two");
    expect(longA.trigger).not.toBe(longB.trigger);
    expect(longA.fn).not.toBe(longB.fn);
    expect(new TextEncoder().encode(longA.trigger).length).toBeLessThanOrEqual(63);
    expect(new TextEncoder().encode(longA.fn).length).toBeLessThanOrEqual(63);

    const dbtLong = dbTriggerIdent(
      "extremely_long_database_event_trigger_name_for_outbox_delivery_v1",
      "orders",
      "update",
    );
    expect(new TextEncoder().encode(dbtLong.trigger).length).toBeLessThanOrEqual(63);
    expect(new TextEncoder().encode(dbtLong.fn).length).toBeLessThanOrEqual(63);
  });

  it.each([
    ["empty array", [], "SCHEMA_TRANSITION_CHECK_INVALID"],
    [
      "unknown key",
      [{ name: "a", when: "OLD.amount <= NEW.amount", message: "m", extra: 1 }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "invalid name",
      [{ name: "1bad", when: "OLD.amount <= NEW.amount", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "_mantle prefix",
      [{ name: "_mantle_bad", when: "OLD.amount <= NEW.amount", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "uppercase _MANTLE prefix",
      [{ name: "_MANTLE_x", when: "OLD.amount <= NEW.amount", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "duplicate case-insensitive name",
      [
        { name: "NoReopen", when: "OLD.amount <= NEW.amount", message: "m1" },
        { name: "noreopen", when: "OLD.amount <= NEW.amount", message: "m2" },
      ],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "empty message",
      [{ name: "ok", when: "OLD.amount <= NEW.amount", message: "   " }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    ["unqualified column", [{ name: "ok", when: "amount >= 0", message: "m" }], "SCHEMA_TRANSITION_CHECK_INVALID"],
    ["unknown column", [{ name: "ok", when: "NEW.ghost = 1", message: "m" }], "SCHEMA_TRANSITION_CHECK_INVALID"],
    ["_rid reference", [{ name: "ok", when: "NEW._rid = OLD._rid", message: "m" }], "SCHEMA_TRANSITION_CHECK_INVALID"],
    [
      "non-boolean top-level",
      [{ name: "ok", when: "NEW.amount + 1", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "TypeCast refused",
      [{ name: "ok", when: "CAST(NEW.amount AS text) = '1'", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "subquery refused",
      [{ name: "ok", when: "EXISTS (SELECT 1 FROM orders)", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "now() refused",
      [{ name: "ok", when: "NEW.created_at = now()", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "temporal literal comparison refused",
      [{ name: "ok", when: "NEW.created_at > 0", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "IS UNKNOWN refused",
      [{ name: "ok", when: "NEW.flagged IS UNKNOWN", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "BETWEEN SYMMETRIC refused",
      [{ name: "ok", when: "NEW.amount BETWEEN SYMMETRIC 1 AND 10", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
    [
      "trailing SQL clause refused",
      [{ name: "ok", when: "NEW.amount >= OLD.amount LIMIT 1", message: "m" }],
      "SCHEMA_TRANSITION_CHECK_INVALID",
    ],
  ])("refuses invalid transitionCheck: %s", async (_label, tc, expectedCode) => {
    const res = await compile([ordersSchema({ transitionChecks: tc })]);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.diagnostics.map(d => d.code as string)).toContain(expectedCode);
  });
});

describe("ADR-0048: Database-event Triggers (on / when / insert)", () => {
  it("compiles a valid DB Trigger and keeps it out of transport plan.triggers", async () => {
    const res = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "enqueue-order-approved", {
        on: { schema: "orders", events: ["update"], of: ["orderState"] },
        when: "OLD.orderState IS DISTINCT FROM 'approved' AND NEW.orderState = 'approved'",
        insert: {
          schema: "outbox_events",
          values: {
            topic: "'order.approved'",
            entityId: "NEW.id",
            entityVersion: "NEW.version",
            note: "COALESCE(NEW.notes, 'none')",
          },
        },
      }),
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(Object.keys(res.plan.triggers)).toEqual([]);
    expect(Object.keys(res.plan.dbTriggers ?? {})).toEqual(["enqueue-order-approved"]);

    const sqDdl = sqliteSchema(res.plan.schemas, res.plan.dbTriggers).join(";\n");
    expect(sqDdl).toContain('AFTER UPDATE OF "orderstate" ON "orders" WHEN');
    expect(sqDdl).toContain('INSERT INTO "outbox_events"');
    expect(sqDdl).toContain("CAST(unixepoch('subsec') * 1000 AS INTEGER) * 1000");

    const pg = await compile(
      [
        ordersSchema(),
        outboxSchema(),
        doc("Trigger", "enqueue-order-approved", {
          on: { schema: "orders", events: ["update"], of: ["orderState"] },
          when: "OLD.orderState IS DISTINCT FROM 'approved' AND NEW.orderState = 'approved'",
          insert: {
            schema: "outbox_events",
            values: {
              topic: "'order.approved'",
              entityId: "NEW.id",
              entityVersion: "NEW.version",
            },
          },
        }),
      ],
      "postgres",
    );
    expect(pg.ok).toBe(true);
    if (!pg.ok) return;
    const pgDdl = postgresSchema(pg.plan.schemas, pg.plan.dbTriggers).join(";\n");
    expect(pgDdl).toContain("SECURITY INVOKER SET search_path = ''");
    expect(pgDdl).toContain("pg_catalog.replace(pg_catalog.gen_random_uuid()::pg_catalog.text, ''-'', '''')");
    expect(pgDdl).toContain("CAST(('order.approved') AS pg_catalog.text)");
    expect(pgDdl).toContain("TG_TABLE_SCHEMA, 'outbox_events'");
    expect(pgDdl).toContain("RETURN NULL;");
  });

  it("handles Object.prototype Trigger names (__proto__, constructor) and refuses _rid at parse level and unresolved x-mantle-ref", async () => {
    const protoOk = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Procedure", "touch", {
        input: { type: "object", properties: {} },
        output: { type: "object" },
        handler: { ref: "app.touch" },
      }),
      doc("Trigger", "constructor", {
        source: { kind: "http", method: "POST", path: "/api/touch" },
        target: { procedure: "touch" },
      }),
      doc("Trigger", "__proto__", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "outbox_events",
          values: { topic: "'created'", entityId: "NEW.id", entityVersion: "NEW.version" },
        },
      }),
    ]);
    expect(protoOk.ok).toBe(true);
    if (protoOk.ok) {
      expect(Object.keys(protoOk.plan.dbTriggers ?? {})).toEqual(["__proto__"]);
      expect(sqliteSchema(protoOk.plan.schemas, protoOk.plan.dbTriggers).join(";\n")).toContain(
        'INSERT INTO "outbox_events"',
      );
    }

    const ridCol = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "bad-rid", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "outbox_events",
          values: { _rid: "1", topic: "'t'", entityId: "NEW.id", entityVersion: "NEW.version" },
        },
      }),
    ]);
    expect(ridCol.ok).toBe(false);
    if (!ridCol.ok) expect(ridCol.diagnostics[0]?.code).toBe("TRIGGER_DB_INVALID");

    const danglingRef = await compile([
      ordersSchema(),
      doc("Schema", "dangling_outbox", {
        title: "Dangling",
        lifecycle: "operational",
        schema: {
          type: "object",
          required: ["refId"],
          properties: { refId: { type: "string", "x-mantle-ref": "missing_schema" } },
        },
      }),
      doc("Trigger", "dangling-t", {
        on: { schema: "orders", events: ["insert"] },
        insert: { schema: "dangling_outbox", values: { refId: "NEW.id" } },
      }),
    ]);
    expect(danglingRef.ok).toBe(false);
    if (!danglingRef.ok) expect(danglingRef.diagnostics[0]?.code).toBe("TRIGGER_DB_SCOPE_MISMATCH");
  });

  it("refuses mixing transport and database keys or omitting both", async () => {
    const mixed = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "bad-mix", {
        source: { kind: "http", method: "POST", path: "/api/x" },
        on: { schema: "orders", events: ["insert"] },
        insert: { schema: "outbox_events", values: { topic: "'t'", entityId: "NEW.id", entityVersion: "NEW.version" } },
      }),
    ]);
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) {
      expect(mixed.diagnostics[0]?.code).toBe("INVALID_MANIFEST_ENVELOPE");
      expect(mixed.diagnostics[0]?.path).toBe("/spec");
    }

    const empty = await compile([ordersSchema(), doc("Trigger", "bad-empty", {})]);
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.diagnostics[0]?.code).toBe("INVALID_MANIFEST_ENVELOPE");
      expect(empty.diagnostics[0]?.path).toBe("/spec");
    }
  });

  it("refuses parse-level DB trigger violations with TRIGGER_DB_INVALID / TRIGGER_DB_VALUE_INVALID", async () => {
    const onOfWithInsert = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "bad-of", {
        on: { schema: "orders", events: ["insert", "update"], of: ["orderState"] },
        insert: { schema: "outbox_events", values: { topic: "'t'", entityId: "NEW.id", entityVersion: "NEW.version" } },
      }),
    ]);
    expect(onOfWithInsert.ok).toBe(false);
    if (!onOfWithInsert.ok) expect(onOfWithInsert.diagnostics[0]?.code).toBe("TRIGGER_DB_INVALID");

    const nativeCol = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "bad-native", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "outbox_events",
          values: { id: "'fixed'", topic: "'t'", entityId: "NEW.id", entityVersion: "NEW.version" },
        },
      }),
    ]);
    expect(nativeCol.ok).toBe(false);
    if (!nativeCol.ok) expect(nativeCol.diagnostics[0]?.code).toBe("TRIGGER_DB_INVALID");

    const caseDup = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "bad-dup", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "outbox_events",
          values: { topic: "'a'", Topic: "'b'", entityId: "NEW.id", entityVersion: "NEW.version" },
        },
      }),
    ]);
    expect(caseDup.ok).toBe(false);
    if (!caseDup.ok) expect(caseDup.diagnostics[0]?.code).toBe("TRIGGER_DB_VALUE_INVALID");
  });

  it("enforces graph rules: unknown source, self-target, publishing target, missing required, single-hop", async () => {
    const unknownSrc = await compile([
      outboxSchema(),
      doc("Trigger", "t", {
        on: { schema: "missing_orders", events: ["insert"] },
        insert: { schema: "outbox_events", values: { topic: "'a'", entityId: "NEW.id", entityVersion: "NEW.version" } },
      }),
    ]);
    expect(unknownSrc.ok).toBe(false);
    if (!unknownSrc.ok) expect(unknownSrc.diagnostics[0]?.code).toBe("TRIGGER_DB_SOURCE_UNKNOWN");

    const selfTarget = await compile([
      ordersSchema(),
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["insert"] },
        insert: { schema: "orders", values: { orderState: "'draft'", amount: "1" } },
      }),
    ]);
    expect(selfTarget.ok).toBe(false);
    if (!selfTarget.ok) expect(selfTarget.diagnostics[0]?.code).toBe("TRIGGER_DB_TARGET_INVALID");

    const pubTarget = await compile([
      ordersSchema(),
      doc("Schema", "pub_outbox", {
        title: "Pub outbox",
        lifecycle: "publishing",
        schema: { type: "object", required: ["topic"], properties: { topic: { type: "string" } } },
      }),
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["insert"] },
        insert: { schema: "pub_outbox", values: { topic: "'a'" } },
      }),
    ]);
    expect(pubTarget.ok).toBe(false);
    if (!pubTarget.ok) expect(pubTarget.diagnostics[0]?.code).toBe("TRIGGER_DB_TARGET_INVALID");

    const missingReq = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["insert"] },
        insert: { schema: "outbox_events", values: { topic: "'a'", entityId: "NEW.id" } },
      }),
    ]);
    expect(missingReq.ok).toBe(false);
    if (!missingReq.ok) expect(missingReq.diagnostics[0]?.code).toBe("TRIGGER_DB_TARGET_INVALID");

    const multiHop = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Schema", "sink", {
        title: "Sink",
        lifecycle: "operational",
        schema: { type: "object", required: ["msg"], properties: { msg: { type: "string" } } },
      }),
      doc("Trigger", "hop1", {
        on: { schema: "orders", events: ["insert"] },
        insert: { schema: "outbox_events", values: { topic: "'a'", entityId: "NEW.id", entityVersion: "NEW.version" } },
      }),
      doc("Trigger", "hop2", {
        on: { schema: "outbox_events", events: ["insert"] },
        insert: { schema: "sink", values: { msg: "NEW.topic" } },
      }),
    ]);
    expect(multiHop.ok).toBe(false);
    if (!multiHop.ok) expect(multiHop.diagnostics.map(d => d.code)).toContain("TRIGGER_DB_MULTI_HOP");
  });

  it("enforces OLD/NEW availability across events, nullable->required COALESCE, and type checks", async () => {
    const oldOnInsert = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["insert", "update"] },
        insert: {
          schema: "outbox_events",
          values: { topic: "OLD.orderState", entityId: "NEW.id", entityVersion: "NEW.version" },
        },
      }),
    ]);
    expect(oldOnInsert.ok).toBe(false);
    if (!oldOnInsert.ok) expect(oldOnInsert.diagnostics[0]?.code).toBe("TRIGGER_DB_VALUE_INVALID");

    const newOnDelete = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["delete"] },
        when: "NEW.amount > 0",
        insert: {
          schema: "outbox_events",
          values: { topic: "'deleted'", entityId: "OLD.id", entityVersion: "OLD.version" },
        },
      }),
    ]);
    expect(newOnDelete.ok).toBe(false);
    if (!newOnDelete.ok) expect(newOnDelete.diagnostics[0]?.code).toBe("TRIGGER_DB_VALUE_INVALID");

    // `notes` is optional/nullable on orders; mapping directly into required `topic` fails unless wrapped in COALESCE
    const nullableToReq = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "outbox_events",
          values: { topic: "NEW.notes", entityId: "NEW.id", entityVersion: "NEW.version" },
        },
      }),
    ]);
    expect(nullableToReq.ok).toBe(false);
    if (!nullableToReq.ok) expect(nullableToReq.diagnostics[0]?.code).toBe("TRIGGER_DB_VALUE_INVALID");

    const withCoalesce = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "outbox_events",
          values: { topic: "COALESCE(NEW.notes, 'default')", entityId: "NEW.id", entityVersion: "NEW.version" },
        },
      }),
    ]);
    expect(withCoalesce.ok).toBe(true);

    const typeMismatch = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "outbox_events",
          values: { topic: "'ok'", entityId: "NEW.id", entityVersion: "NEW.orderState" },
        },
      }),
    ]);
    expect(typeMismatch.ok).toBe(false);
    if (!typeMismatch.ok) expect(typeMismatch.diagnostics[0]?.code).toBe("TRIGGER_DB_VALUE_INVALID");
  });

  it("validates static literal values (including COALESCE/CASE branches, unary signs, $ref, oneOf, float8 coercion, multipleOf, and lone surrogates) against target JSON Schema constraints", async () => {
    const strictTarget = () =>
      doc("Schema", "strict_outbox", {
        title: "Strict outbox",
        lifecycle: "operational",
        schema: {
          $defs: {
            choice: { enum: ["a"] },
          },
          type: "object",
          additionalProperties: false,
          required: ["eventState", "kind", "priority", "code", "reqNullEnum"],
          properties: {
            eventState: { type: "string", enum: ["pending", "delivered"] },
            kind: {
              oneOf: [
                { const: "order.created", title: "Created" },
                { const: "order.paid", title: "Paid" },
              ],
            },
            intChoice: { type: "integer", oneOf: [{ const: 1 }, { const: 2 }] },
            bothEnumAndOneOf: { type: "string", enum: ["a", "b"], oneOf: [{ const: "a" }] },
            dupOneOf: { type: "integer", oneOf: [{ minimum: 0 }, { maximum: 10 }] },
            refChoice: { type: "string", $ref: "#/$defs/choice" },
            pctRefChoice: { type: "string", $ref: "#/$defs/%63hoice" },
            dateOrTimestamp: {
              type: "string",
              oneOf: [
                { type: "string", format: "date" },
                { type: "string", format: "date-time" },
              ],
            },
            optNote: { type: "string" },
            optNum: { type: "integer" },
            optEnum: { type: "string", enum: ["a", "b"] },
            optOneOf: { type: "string", oneOf: [{ const: "a" }, { const: "b" }] },
            optConst: { type: "string", const: "a" },
            priority: { type: "integer", minimum: 1, maximum: 5 },
            boundedFloat: { type: "number", exclusiveMaximum: 9007199254740996 },
            cents: { type: "number", multipleOf: 0.01 },
            code: { type: "string", minLength: 3, maxLength: 8, pattern: "^[A-Z]+$" },
            tag: { type: "string", "x-mantle-maxBytes": 4 },
            reqNullEnum: { type: ["string", "null"], enum: ["pending", "delivered"] },
            nullableState: { type: "string", nullable: true, enum: ["pending", "delivered"] },
          },
        },
      });

    const valid = await compile([
      ordersSchema(),
      strictTarget(),
      doc("Trigger", "t-ok", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "strict_outbox",
          values: {
            eventState: "CASE WHEN NOT FALSE THEN 'pending' ELSE 'unreachable-typo' END",
            kind: "COALESCE('order.created', 'unreachable-typo')",
            intChoice: "CASE 1 WHEN 1 THEN 2 ELSE NULL END",
            bothEnumAndOneOf: "CASE FALSE WHEN TRUE THEN 'unreachable-typo' ELSE 'a' END",
            refChoice: "'a'",
            pctRefChoice: "'a'",
            dateOrTimestamp: "'2026-12-09'",
            optNote: "CASE WHEN NEW.amount > 0 THEN 'note' END",
            optNum: "NULL",
            optEnum: "CASE WHEN NEW.amount > 0 THEN 'a' END",
            optOneOf: "CASE WHEN NEW.amount > 0 THEN 'b' END",
            optConst: "COALESCE(NEW.notes, NULL)",
            priority: "3",
            cents: "10000000.03",
            code: "'ABC'",
            tag: "COALESCE(NEW.notes, NULL)",
            reqNullEnum: "CASE WHEN FALSE THEN NULL ELSE 'pending' END",
            nullableState: "CASE WHEN NEW.amount > 0 THEN 'pending' END",
          },
        },
      }),
    ]);
    expect(valid.ok).toBe(true);

    const baseReq = {
      eventState: "'pending'",
      kind: "'order.created'",
      priority: "1",
      code: "'ABC'",
      reqNullEnum: "'pending'",
    };
    const invalidCases: [string, Record<string, string>][] = [
      ["enum typo literal", { ...baseReq, eventState: "'pendng'" }],
      ["enum typo in COALESCE fallback", { ...baseReq, eventState: "COALESCE(NEW.notes, 'pendng')" }],
      [
        "enum typo in CASE ELSE branch",
        { ...baseReq, eventState: "CASE WHEN NEW.amount > 0 THEN 'pending' ELSE 'typo' END" },
      ],
      [
        "optional enum still rejects invalid non-null literal branch",
        { ...baseReq, optEnum: "CASE WHEN NEW.amount > 0 THEN 'typo' END" },
      ],
      ["oneOf const mismatch", { ...baseReq, kind: "'order.unknown'" }],
      ["integer oneOf const mismatch", { ...baseReq, intChoice: "3" }],
      ["enum + oneOf both enforced", { ...baseReq, bothEnumAndOneOf: "'b'" }],
      ["oneOf duplicate branch match rejected", { ...baseReq, dupOneOf: "5" }],
      ["local $ref enum enforced", { ...baseReq, refChoice: "'b'" }],
      ["percent-encoded local $ref enum enforced", { ...baseReq, pctRefChoice: "'b'" }],
      ["oneOf date vs date-time rejects invalid string", { ...baseReq, dateOrTimestamp: "'2026-02-30'" }],
      ["minimum violated by negative literal", { ...baseReq, priority: "-1" }],
      ["minimum violated by unary minus over COALESCE", { ...baseReq, priority: "-COALESCE(NULL, 2)" }],
      [
        "minimum violated by unary plus over CASE",
        { ...baseReq, priority: "+(CASE WHEN NEW.flagged THEN -1 ELSE 2 END)" },
      ],
      ["maximum violated", { ...baseReq, priority: "9" }],
      ["integer coerced to float8 violates exclusiveMaximum", { ...baseReq, boundedFloat: "9007199254740995" }],
      ["multipleOf rejects 1e-12 for 0.01", { ...baseReq, cents: "1e-12" }],
      ["minLength violated", { ...baseReq, code: "'AB'" }],
      ["maxLength violated", { ...baseReq, code: "'ABCDEFGHI'" }],
      ["pattern violated", { ...baseReq, code: "'abc'" }],
      ["x-mantle-maxBytes violated", { ...baseReq, tag: "'你好'" }],
      ["unpaired surrogate rejected before parser in insert.values", { ...baseReq, tag: "'\uD800'" }],
      [
        "NULL literal rejected on required field when enum omits null without nullable:true",
        { ...baseReq, reqNullEnum: "NULL" },
      ],
      [
        "NOT BETWEEN 3VL: 5 NOT BETWEEN NULL AND 1 is TRUE so typo branch is reachable and rejected",
        {
          ...baseReq,
          eventState: "CASE WHEN 5 NOT BETWEEN (CASE WHEN FALSE THEN 0 END) AND 1 THEN 'typo' ELSE 'pending' END",
        },
      ],
      [
        "string literal ordering is locale-dependent on PG so 'a' < 'B' branch is not pruned",
        { ...baseReq, eventState: "CASE WHEN 'a' < 'B' THEN 'typo' ELSE 'pending' END" },
      ],
      [
        "string literal ordering does not hide potential NULL on required column",
        { ...baseReq, eventState: "CASE WHEN 'a' < 'B' THEN NULL ELSE 'pending' END" },
      ],
      [
        "float comparison does not prune CASE branch on high-precision decimal literals",
        {
          ...baseReq,
          eventState: "CASE WHEN 1.00000000000000011103 < 1.0000000000000002 THEN 'typo' ELSE 'pending' END",
        },
      ],
      [
        "simple CASE over float literals does not prune ELSE branch",
        {
          ...baseReq,
          eventState: "CASE 1.00000000000000011103 WHEN 1.0000000000000002 THEN 'pending' ELSE 'typo' END",
        },
      ],
      [
        "float IN does not treat unknown equality as definite non-match",
        {
          ...baseReq,
          eventState: "CASE WHEN 1.00000000000000011103 IN (1.0000000000000002) THEN 'typo' ELSE 'pending' END",
        },
      ],
      [
        "float NOT IN does not prune ELSE branch",
        {
          ...baseReq,
          eventState: "CASE WHEN 1.00000000000000011103 NOT IN (1.0000000000000002) THEN 'pending' ELSE 'typo' END",
        },
      ],
      [
        "implicit CASE NULL rejected on required field when enum omits null without nullable:true",
        { ...baseReq, reqNullEnum: "CASE WHEN NEW.amount > 0 THEN 'pending' END" },
      ],
    ];

    for (const [label, values] of invalidCases) {
      const res = await compile([
        ordersSchema(),
        strictTarget(),
        doc("Trigger", "t-bad", {
          on: { schema: "orders", events: ["insert"] },
          insert: { schema: "strict_outbox", values },
        }),
      ]);
      expect(res.ok, label).toBe(false);
      if (!res.ok) expect(res.diagnostics[0]?.code, label).toBe("TRIGGER_DB_VALUE_INVALID");
    }

    // Unpaired surrogate also rejected before parser in `when`
    const surrogateWhen = await compile([
      ordersSchema({
        transitionChecks: [{ name: "bad-surrogate", when: "NEW.orderState <> '\uD800'", message: "m" }],
      }),
    ]);
    expect(surrogateWhen.ok).toBe(false);
    if (!surrogateWhen.ok) expect(surrogateWhen.diagnostics[0]?.code).toBe("SCHEMA_TRANSITION_CHECK_INVALID");

    // Deep shared-$ref oneOf DAG stays linear via memoization (depth 30 would be 2^30 without memoization)
    const defs: Record<string, unknown> = { base: { type: "integer" } };
    let ref = "#/$defs/base";
    for (let i = 0; i < 30; i++) {
      defs[`step${i}`] = {
        oneOf: [
          { $ref: ref, minimum: 0 },
          { $ref: ref, exclusiveMaximum: 0 },
        ],
      };
      ref = `#/$defs/step${i}`;
    }
    const deepDag = await compile([
      ordersSchema(),
      doc("Schema", "deep_dag", {
        title: "Deep DAG",
        lifecycle: "operational",
        schema: {
          $defs: defs,
          type: "object",
          required: ["value"],
          properties: { value: { type: "integer", $ref: ref } },
        },
      }),
      doc("Trigger", "t-dag", {
        on: { schema: "orders", events: ["insert"] },
        insert: { schema: "deep_dag", values: { value: "1" } },
      }),
    ]);
    expect(deepDag.ok).toBe(true);

    // Deeply nested simple CASE stays linear via evalCache memoization (depth 25 would be 2^25 without caching)
    let nestedCase = "0";
    for (let i = 0; i < 25; i++) {
      nestedCase = `CASE ${nestedCase} WHEN 1 THEN 1 WHEN 2 THEN 2 ELSE 0 END`;
    }
    const deepSimpleCase = await compile([
      ordersSchema(),
      doc("Schema", "deep_case", {
        title: "Deep CASE",
        lifecycle: "operational",
        schema: {
          type: "object",
          required: ["value"],
          properties: { value: { type: "integer", minimum: 0 } },
        },
      }),
      doc("Trigger", "t-case", {
        on: { schema: "orders", events: ["insert"] },
        insert: { schema: "deep_case", values: { value: nestedCase } },
      }),
    ]);
    expect(deepSimpleCase.ok).toBe(true);

    // High-precision decimal literals canonicalize to shortest IEEE-754 float8 in both SQLite and PG DDL
    const hiPrecDocs = [
      ordersSchema(),
      doc("Schema", "hi_prec", {
        title: "High precision",
        lifecycle: "operational",
        schema: {
          type: "object",
          required: ["v"],
          properties: { v: { type: "number", minimum: 1.0000000000000002 } },
        },
      }),
      doc("Trigger", "t-prec", {
        on: { schema: "orders", events: ["insert"] },
        insert: { schema: "hi_prec", values: { v: "1.00000000000000011103" } },
      }),
    ];
    const hiPrecD1 = await compile(hiPrecDocs);
    expect(hiPrecD1.ok).toBe(true);
    if (hiPrecD1.ok) {
      expect(sqliteSchema(hiPrecD1.plan.schemas, hiPrecD1.plan.dbTriggers).join(";\n")).toContain("1.0000000000000002");
    }
    const hiPrecPg = await compile(hiPrecDocs, "postgres");
    expect(hiPrecPg.ok).toBe(true);
    if (hiPrecPg.ok) {
      expect(postgresSchema(hiPrecPg.plan.schemas, hiPrecPg.plan.dbTriggers).join(";\n")).toContain(
        "CAST(1.0000000000000002 AS pg_catalog.float8)",
      );
    }
  });

  it("enforces strict scope matching and x-mantle-ref rules", async () => {
    const scopedOrders = doc("Schema", "orders", {
      title: "Orders",
      lifecycle: "operational",
      scope: "owner = auth.uid()",
      indexes: [["owner", "id"]],
      schema: {
        type: "object",
        required: ["owner", "orderState"],
        properties: { owner: { type: "string" }, orderState: { type: "string" } },
      },
    });
    const scopedLedger = doc("Schema", "order_ledger", {
      title: "Order ledger",
      lifecycle: "operational",
      scope: "owner = auth.uid()",
      indexes: [["owner", "id"]],
      schema: {
        type: "object",
        required: ["owner", "orderId", "state"],
        properties: {
          owner: { type: "string" },
          orderId: { type: "string", "x-mantle-ref": "orders" },
          state: { type: "string" },
        },
      },
    });

    // Constant owner value into scoped target is refused
    const badScopeVal = await compile([
      scopedOrders,
      scopedLedger,
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "order_ledger",
          values: { owner: "'someone-else'", orderId: "NEW.id", state: "NEW.orderState" },
        },
      }),
    ]);
    expect(badScopeVal.ok).toBe(false);
    if (!badScopeVal.ok) expect(badScopeVal.diagnostics[0]?.code).toBe("TRIGGER_DB_SCOPE_MISMATCH");

    // Direct projection of NEW.owner + NEW.id into matching scoped target succeeds, and UPDATE may reference OLD.id
    const goodScope = await compile([
      scopedOrders,
      scopedLedger,
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["update"] },
        insert: {
          schema: "order_ledger",
          values: { owner: "NEW.owner", orderId: "OLD.id", state: "NEW.orderState" },
        },
      }),
    ]);
    expect(goodScope.ok).toBe(true);

    // Arbitrary string into x-mantle-ref pointing at scoped source is refused
    const badRef = await compile([
      scopedOrders,
      scopedLedger,
      doc("Trigger", "t", {
        on: { schema: "orders", events: ["insert"] },
        insert: {
          schema: "order_ledger",
          values: { owner: "NEW.owner", orderId: "'forged-id'", state: "NEW.orderState" },
        },
      }),
    ]);
    expect(badRef.ok).toBe(false);
    if (!badRef.ok) expect(badRef.diagnostics[0]?.code).toBe("TRIGGER_DB_SCOPE_MISMATCH");
  });
});

describe("ADR-0048: describe, writer-scoped targetHash, and Developer Console", () => {
  const baseDocs = [
    ordersSchema(),
    outboxSchema(),
    doc("View", "list-orders", {
      surface: "public",
      sql: "SELECT id, orderState, amount FROM orders ORDER BY id",
    }),
    doc("Procedure", "approve-order", {
      description: "Approve an order",
      requires: { auth: { all: ["ctx.admin"] } },
      input: {
        type: "object",
        required: ["id", "expectedVersion"],
        properties: { id: { type: "string" }, expectedVersion: { type: "integer" } },
        additionalProperties: false,
      },
      output: { type: "object" },
      handler: {
        sql: "UPDATE orders SET orderState = 'approved' WHERE id = input.id AND version = input.expectedVersion RETURNING id, orderState",
      },
    }),
    doc("Trigger", "approve-order-http", {
      source: { kind: "http", method: "POST", path: "/api/orders/{id}/approve" },
      target: { procedure: "approve-order" },
    }),
    doc("Trigger", "approve-order-mcp", {
      source: { kind: "mcp", surface: "admin" },
      target: { procedure: "approve-order" },
    }),
  ];

  it("keeps read-only View targetHash identical while updating writer targetHash, omits raw SQL in describe, and renders Developer Console edges", async () => {
    const baseCompiled = await compile(baseDocs);
    expect(baseCompiled.ok).toBe(true);
    if (!baseCompiled.ok) return;
    const baseDesc = await describeApp(baseCompiled.plan);
    expect(baseDesc.transitionChecks).toBeUndefined();
    expect(baseDesc.dbTriggers).toBeUndefined();

    const withAdr48Docs = [
      ordersSchema({
        transitionChecks: [
          {
            name: "closed-is-terminal",
            when: "OLD.orderState IS DISTINCT FROM 'closed' OR NEW.orderState = 'closed'",
            message: "Closed orders cannot be reopened.",
          },
        ],
      }),
      ...baseDocs.slice(1),
      doc("Trigger", "enqueue-order-approved", {
        on: { schema: "orders", events: ["update"], of: ["orderState"] },
        when: "OLD.orderState IS DISTINCT FROM 'approved' AND NEW.orderState = 'approved'",
        insert: {
          schema: "outbox_events",
          values: { topic: "'order.approved'", entityId: "NEW.id", entityVersion: "NEW.version" },
        },
      }),
    ];
    const nextCompiled = await compile(withAdr48Docs);
    expect(nextCompiled.ok).toBe(true);
    if (!nextCompiled.ok) return;
    const nextDesc = await describeApp(nextCompiled.plan);

    // Structural metadata present, no raw SQL leaked anywhere in describe JSON
    expect(nextDesc.transitionChecks).toEqual({ orders: ["closed-is-terminal"] });
    expect(nextDesc.dbTriggers).toEqual({
      "enqueue-order-approved": {
        on: { schema: "orders", events: ["update"], of: ["orderstate"] },
        hasWhen: true,
        insert: { schema: "outbox_events", columns: ["entityid", "entityversion", "topic"] },
      },
    });
    const rawJson = JSON.stringify(nextDesc);
    expect(rawJson).not.toContain("IS DISTINCT FROM");
    expect(rawJson).not.toContain("NEW.version");

    // DB Trigger does not pollute targets or transport triggers
    expect(nextDesc.targets.some(t => t._meta.id.includes("enqueue-order-approved"))).toBe(false);
    expect(nextDesc.targets.every(t => t._meta.triggers.every(tr => tr.id !== "enqueue-order-approved"))).toBe(true);

    // Writer-scoped targetHash: read-only Views keep exact same hash; writer targets change!
    const hashOf = (desc: typeof baseDesc, id: string) => desc.targets.find(t => t._meta.id === id)?._meta.targetHash;
    expect(hashOf(nextDesc, "view:list-orders")).toBe(hashOf(baseDesc, "view:list-orders"));
    expect(hashOf(nextDesc, "rest:GET /api/views/list-orders")).toBe(
      hashOf(baseDesc, "rest:GET /api/views/list-orders"),
    );
    expect(hashOf(nextDesc, "admin:GET /entries")).toBe(hashOf(baseDesc, "admin:GET /entries"));
    expect(hashOf(nextDesc, "admin:GET /bootstrap")).toBe(hashOf(baseDesc, "admin:GET /bootstrap"));
    expect(hashOf(nextDesc, "admin:POST /entries/:id/publish")).toBe(
      hashOf(baseDesc, "admin:POST /entries/:id/publish"),
    );
    expect(hashOf(nextDesc, "admin:POST /entries/:id/unpublish")).toBe(
      hashOf(baseDesc, "admin:POST /entries/:id/unpublish"),
    );
    expect(hashOf(nextDesc, "admin:POST /entries/:id/archive")).toBe(
      hashOf(baseDesc, "admin:POST /entries/:id/archive"),
    );

    const targetUpdated = await compile([
      withAdr48Docs[0]!,
      outboxSchema({
        transitionChecks: [{ name: "delivered-immutable", when: "OLD.topic = NEW.topic", message: "Topic immutable." }],
      }),
      ...withAdr48Docs.slice(2, -1),
      doc("Trigger", "enqueue-order-approved", {
        on: { schema: "orders", events: ["update"], of: ["orderState"] },
        when: "  OLD.orderState   IS DISTINCT FROM 'approved'  AND  NEW.orderState = 'approved'  ",
        insert: {
          schema: "outbox_events",
          values: { topic: "'order.approved'", entityId: "NEW.id", entityVersion: "NEW.version" },
        },
      }),
    ]);
    expect(targetUpdated.ok).toBe(true);
    if (targetUpdated.ok) {
      const targetDesc = await describeApp(targetUpdated.plan);
      expect(hashOf(targetDesc, "procedure:approve-order")).toBe(hashOf(nextDesc, "procedure:approve-order"));
    }

    // Reordering insert.values keys and changing transitionCheck message/whitespace keep DDL and generic write pins identical
    const reorderedDocs = [
      ordersSchema({
        transitionChecks: [
          {
            name: "closed-is-terminal",
            when: "  OLD.orderState  IS DISTINCT FROM 'closed'  OR  NEW.orderState = 'closed' ",
            message: "Updated wording only.",
          },
        ],
      }),
      ...baseDocs.slice(1),
      doc("Trigger", "enqueue-order-approved", {
        on: { schema: "orders", events: ["update"], of: ["orderState"] },
        when: "OLD.orderState IS DISTINCT FROM 'approved' AND NEW.orderState = 'approved'",
        insert: {
          schema: "outbox_events",
          values: { entityVersion: "NEW.version", topic: "'order.approved'", entityId: "NEW.id" },
        },
      }),
    ];
    const reordered = await compile(reorderedDocs);
    expect(reordered.ok).toBe(true);
    if (reordered.ok) {
      const reorderedDesc = await describeApp(reordered.plan);
      expect(hashOf(reorderedDesc, "procedure:approve-order")).toBe(hashOf(nextDesc, "procedure:approve-order"));
      expect(hashOf(reorderedDesc, "admin:PATCH /entries/:id")).toBe(hashOf(nextDesc, "admin:PATCH /entries/:id"));
      expect(sqliteSchema(reordered.plan.schemas, reordered.plan.dbTriggers)).toEqual(
        sqliteSchema(nextCompiled.plan.schemas, nextCompiled.plan.dbTriggers),
      );
      expect(postgresSchema(reordered.plan.schemas, reordered.plan.dbTriggers)).toEqual(
        postgresSchema(nextCompiled.plan.schemas, nextCompiled.plan.dbTriggers),
      );
    }

    // Case-colliding DB triggers with multiple events report a single DDL_NAME_COLLISION diagnostic
    const colliding = await compile([
      ordersSchema(),
      outboxSchema(),
      doc("Trigger", "AuditEvents", {
        on: { schema: "orders", events: ["insert", "update", "delete"] },
        insert: { schema: "outbox_events", values: { topic: "'a'", entityId: "'1'", entityVersion: "1" } },
      }),
      doc("Trigger", "auditevents", {
        on: { schema: "orders", events: ["insert", "update", "delete"] },
        insert: { schema: "outbox_events", values: { topic: "'b'", entityId: "'2'", entityVersion: "1" } },
      }),
    ]);
    expect(colliding.ok).toBe(false);
    if (!colliding.ok) {
      expect(colliding.diagnostics.filter(d => d.code === "DDL_NAME_COLLISION")).toHaveLength(1);
    }

    expect(hashOf(nextDesc, "procedure:approve-order")).not.toBe(hashOf(baseDesc, "procedure:approve-order"));
    expect(hashOf(nextDesc, "rest:POST /api/orders/:id/approve")).not.toBe(
      hashOf(baseDesc, "rest:POST /api/orders/:id/approve"),
    );
    expect(hashOf(nextDesc, "admin:PATCH /entries/:id")).not.toBe(hashOf(baseDesc, "admin:PATCH /entries/:id"));

    const diff = diffApp(baseDesc, nextDesc);
    expect(
      diff.some(c => c.id === "procedure:approve-order" && c.field === "behavior" && c.direction === "changed"),
    ).toBe(true);
    expect(diff.some(c => c.id === "view:list-orders")).toBe(false);

    // Developer Console snapshot includes transitionChecks and Schema -> Trigger -> Schema wiring edges
    const consoleSnap = developerConsole(nextCompiled.plan);
    const ordersModel = consoleSnap.dataModel.schemas.find(s => s.name === "orders");
    expect(ordersModel?.transitionChecks).toEqual([
      {
        name: "closed-is-terminal",
        when: "OLD.orderState IS DISTINCT FROM 'closed' OR NEW.orderState = 'closed'",
        message: "Closed orders cannot be reopened.",
      },
    ]);
    expect(consoleSnap.logic.triggers.find(t => t.name === "enqueue-order-approved")).toMatchObject({
      name: "enqueue-order-approved",
      target: "outbox_events",
      targetKind: "schema",
      source: { kind: "database", schema: "orders", events: ["update"], of: ["orderstate"] },
    });
    expect(consoleSnap.graph.relations).toContainEqual({
      id: "Schema:orders:trigger:enqueue-order-approved",
      kind: "lifecycle-source",
      sourceId: "Schema:orders",
      targetId: "Trigger:enqueue-order-approved",
      pointer: "/spec/on/schema",
      value: "orders",
    });
    expect(consoleSnap.graph.relations).toContainEqual({
      id: "Trigger:enqueue-order-approved:insert:outbox_events",
      kind: "trigger-target",
      sourceId: "Trigger:enqueue-order-approved",
      targetId: "Schema:outbox_events",
      pointer: "/spec/insert/schema",
      value: "outbox_events",
    });

    // Generated bundle compiles cleanly on both SQLite and PostgreSQL targets
    for (const target of ["bun-sqlite", "bun-postgres"] as const) {
      const gen = await generateFromSources({
        target,
        admin: true,
        sources: { sources: withAdr48Docs.map((text, i) => ({ sourceId: `g-${i}.yaml`, text })) },
      });
      expect(gen.ok).toBe(true);
    }
  });
});
