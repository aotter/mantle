import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fromCloudflareCron, normalizePosixCron, toCloudflareCron } from "../src/kernel/cron.js";
import { ContractError } from "../src/kernel/contracts.js";
import { generateOrThrow, writeGenerated } from "./apps/link.js";
import { d1Shim } from "./apps/d1-shim.js";

const SCHEDULED_APP = `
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
metadata: { name: orders }
spec:
  title: Orders
  transitionChecks:
    - name: closed-is-final
      when: "OLD.orderstate != 'cancelled' OR NEW.orderstate = 'cancelled'"
      message: "Cancelled orders cannot reopen."
  schema:
    type: object
    required: [orderState, meta]
    properties:
      orderState: { type: string, enum: [pending, paid, cancelled] }
      meta: { type: object }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: order_events }
spec:
  title: Order Events
  schema:
    type: object
    required: [orderId, toState]
    properties:
      orderId: { type: string }
      toState: { type: string }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: audit-order-cancel }
spec:
  on: { schema: orders, events: [update], of: [orderState] }
  when: "OLD.orderstate != NEW.orderstate"
  insert:
    schema: order_events
    values:
      orderId: NEW.id
      toState: NEW.orderstate
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: expire-unpaid-orders }
spec:
  input:
    type: object
    required: [auditMeta]
    additionalProperties: false
    properties:
      auditMeta: { type: object }
  output: { type: object }
  handler:
    sql: "UPDATE orders SET orderstate = 'cancelled', meta = input.auditMeta WHERE orderstate = 'pending'"
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: helper-notify }
spec:
  input:
    type: object
    required: [msg]
    additionalProperties: false
    properties:
      msg: { type: string }
  output: { type: object }
  handler:
    ref: helperNotify
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: dispatch-outbox }
spec:
  input:
    type: object
    required: [tag]
    additionalProperties: false
    properties:
      tag: { type: string }
  output: { type: object }
  handler:
    ref: dispatchOutbox
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: sweep-login-codes }
spec:
  source: { kind: schedule, cron: "*/15 * * * *" }
  target:
    procedure: login_codes.sweepExpired
    input: { limit: 2 }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: expire-orders-monday }
spec:
  source: { kind: schedule, cron: "0 3 * * 1" }
  target:
    procedure: expire-unpaid-orders
    input: { auditMeta: { source: "cron" } }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: sweep-monday }
spec:
  source: { kind: schedule, cron: "0 3 * * 1" }
  target:
    procedure: login_codes.sweepExpired
    input: { limit: 1 }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: dispatch-outbox-job }
spec:
  source: { kind: schedule, cron: "*/5 * * * *" }
  target:
    procedure: dispatch-outbox
    input: { tag: "batch-1" }
`;

const SQL_ONLY_SCHEDULED_APP = `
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
metadata: { name: items }
spec:
  title: Items
  schema:
    type: object
    required: [title]
    properties:
      title: { type: string }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: unscheduled-ref }
spec:
  input: { type: object, additionalProperties: false }
  output: { type: object }
  handler: { ref: unscheduledRef }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: touch-item }
spec:
  input:
    type: object
    properties:
      id: { type: string, minLength: 1 }
      expectedVersion: { type: integer, minimum: 1 }
    required: [id, expectedVersion]
    additionalProperties: false
  output: { type: object }
  handler:
    sql: "UPDATE items SET title = 'touched' WHERE id = input.id AND version = input.expectedVersion"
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
metadata: { name: touch-pinned-item }
spec:
  source: { kind: schedule, cron: "0 9 * jan sun" }
  target: { procedure: touch-item, input: { id: "item-1", expectedVersion: 1 } }
`;

const NO_SCHEDULES_APP = `
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: notes }
spec:
  title: Notes
  schema:
    type: object
    required: [title]
    properties:
      title: { type: string }
`;

describe("@aotter/mantle/cron round-trip and validation", () => {
  test("fromCloudflareCron inverts toCloudflareCron across weekdays, ranges, lists, steps, and names", () => {
    const valid = [
      ["*/15 * * * *", "*/15 * * * *"],
      ["0 3 * * 0", "0 3 * * 1"],
      ["0 3 * * 1", "0 3 * * 2"],
      ["0 3 * * 6", "0 3 * * 7"],
      ["0 0 * * 0,2-6", "0 0 * * 1,3-7"],
      ["0 0 * * 0-6/2", "0 0 * * 1-7/2"],
      ["*/5 * * JAN MON-FRI", "*/5 * * JAN MON-FRI"],
    ] as const;
    for (const [posix, cf] of valid) {
      expect(toCloudflareCron(posix)).toBe(cf);
      expect(fromCloudflareCron(cf)).toBe(posix);
      expect(normalizePosixCron(`  ${posix.replaceAll(" ", "   ")}  `)).toBe(posix);
    }
    expect(toCloudflareCron("*/5 * * jan mon-fri")).toBe("*/5 * * JAN MON-FRI");
    expect(fromCloudflareCron("*/5 * * jan mon-fri")).toBe("*/5 * * JAN MON-FRI");
    expect(normalizePosixCron("  0   9 * jan mon-fri  ")).toBe("0 9 * JAN MON-FRI");
  });

  test("fromCloudflareCron refuses POSIX weekday 0, out-of-range weekdays, control chars, step overflow, and invalid expressions", () => {
    for (const bad of [
      "0 3 * * 0",
      "0 3 * * 8",
      "0 3 1 * 2",
      "01 3 * * 2",
      "0 3 * * 5-2",
      "0 3 * * MON/2",
      "*/999999999999999999999 * * * *",
      "0 3 * *",
      "0 3 * * 2\n",
      "0 3 * * 2\v",
      "0 3 * * 2\f",
      "0 3 * * 2\u00a0",
    ]) {
      expect(() => fromCloudflareCron(bad), bad).toThrow();
    }
  });
});

describe("ADR-0049 generated/schedules.ts across targets", () => {
  let tmpDir: string;

  beforeAll(async () => {
    await mkdir(resolve(import.meta.dir, "apps/.generated"), { recursive: true });
    tmpDir = await mkdtemp(resolve(import.meta.dir, "apps/.generated/adr0049-"));
  });

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  test("zero churn: apps without schedules omit schedules.ts and adding schedules keeps access-targets.ts byte-identical", async () => {
    const baseFiles = await generateOrThrow("cloudflare-d1", [{ sourceId: "none.yaml", text: NO_SCHEDULES_APP }]);
    expect("schedules.ts" in baseFiles).toBe(false);
    const withSchedule = await generateOrThrow("cloudflare-d1", [
      {
        sourceId: "with.yaml",
        text: `${NO_SCHEDULES_APP}\n---\napiVersion: cms.mantle.aotter.net/v2\nkind: Procedure\nmetadata: { name: noop }\nspec:\n  input: { type: object, additionalProperties: false }\n  output: { type: object }\n  handler: { sql: "UPDATE notes SET title = 'x' WHERE id = 'none'" }`,
      },
    ]);
    const withScheduleTrigger = await generateOrThrow("cloudflare-d1", [
      {
        sourceId: "with.yaml",
        text: `${NO_SCHEDULES_APP}\n---\napiVersion: cms.mantle.aotter.net/v2\nkind: Procedure\nmetadata: { name: noop }\nspec:\n  input: { type: object, additionalProperties: false }\n  output: { type: object }\n  handler: { sql: "UPDATE notes SET title = 'x' WHERE id = 'none'" }\n---\napiVersion: cms.mantle.aotter.net/v2\nkind: Trigger\nmetadata: { name: nightly }\nspec:\n  source: { kind: schedule, cron: "0 3 * * 1" }\n  target: { procedure: noop }`,
      },
    ]);
    expect(withScheduleTrigger["access-targets.ts"]).toBe(withSchedule["access-targets.ts"]);
  });

  test("generates cleanly across all 4 targets with 2-arg signature even when an unscheduled ref Procedure exists, and runs publishingInput-shaped SQL Procedure", async () => {
    for (const target of ["cloudflare-d1", "cloudflare-postgres", "bun-sqlite", "bun-postgres"] as const) {
      const files = await generateOrThrow(target, [{ sourceId: "sql-only.yaml", text: SQL_ONLY_SCHEDULED_APP }]);
      const src = files["schedules.ts"]!;
      expect(src).toBeDefined();
      expect(src).not.toContain("Handlers");
      expect(src).toContain("export async function runScheduleByName(db: Database, name: string): Promise<void>");
      expect(src).toContain("export async function runSchedule(db: Database, cron: string): Promise<void>");
      expect(files["validation/procedures/touch-item.ts"]).toContain("export function input(");
    }
    // Execute the publishingInput-shaped SQL Procedure via lowercase cron matching normalized uppercase cron
    const outDir = join(tmpDir, "sql-only-run");
    const files = await generateOrThrow("bun-sqlite", [{ sourceId: "sql-only.yaml", text: SQL_ONLY_SCHEDULED_APP }]);
    await writeGenerated(outDir, files);
    const mod = await import(join(outDir, "schedules.ts"));
    const sqlite = new Database(":memory:");
    sqlite.exec(files["schema.sql"]!);
    sqlite.run("INSERT INTO items (id, version, created_at, updated_at, title) VALUES ('item-1', 1, 0, 0, 'before')");
    await mod.runSchedule(sqlite, "0 9 * jan sun");
    expect(sqlite.query("SELECT title FROM items WHERE id = 'item-1'").get()).toEqual({ title: "touched" });
    await expect(mod.runSchedule(sqlite, "0 9 * JAN SUN\n")).rejects.toThrow("No scheduled work for cron");
    // Non-ASCII long-s (`ſ` U+017F) must never fold to ASCII `SUN` even when `0 9 * JAN SUN` IS registered
    await expect(mod.runSchedule(sqlite, "0 9 * JAN \u017fUN")).rejects.toThrow("No scheduled work for cron");

    // Zero churn: without schedule Triggers, a publishingInput-shaped Procedure keeps the original validate-only fast path
    const withoutSchedules = SQL_ONLY_SCHEDULED_APP.split("\n---\n")
      .filter(doc => !doc.includes("kind: Trigger"))
      .join("\n---\n");
    const unscheduledFiles = await generateOrThrow("bun-sqlite", [
      { sourceId: "no-sched.yaml", text: withoutSchedules },
    ]);
    expect("schedules.ts" in unscheduledFiles).toBe(false);
    expect(unscheduledFiles["validation/procedures/touch-item.ts"]).not.toContain("export function input(");
  });

  test("the rate card example records manual and scheduled price changes exactly once", async () => {
    const sourceId = "rate-card.yaml";
    const text = await readFile(
      new URL("../../../docs/examples/rate-card/manifests/" + sourceId, import.meta.url),
      "utf8",
    );
    const files = await generateOrThrow("cloudflare-d1", [{ sourceId, text }]);
    const dir = join(tmpDir, "rate-card");
    await writeGenerated(dir, files);
    const { runSchedule } = await import(join(dir, "schedules.ts"));
    const sqlite = new Database(":memory:");
    try {
      sqlite.exec(files["schema.sql"]!);
      const tick = () => runSchedule(d1Shim(sqlite), "0 0 * * MON");
      await tick();
      sqlite.run("INSERT INTO rate (id, created_at, currentcents) VALUES ('base', 1, 500)");
      expect(() => sqlite.run("INSERT INTO rate (id, created_at, currentcents) VALUES ('extra', 1, 700)")).toThrow();
      sqlite.run("UPDATE rate SET currentcents = 500, nextcents = 600, version = version + 1");
      expect(sqlite.query("SELECT * FROM rate_changes").all()).toEqual([]);
      await tick();
      await tick();
      expect(sqlite.query("SELECT currentcents, nextcents, version FROM rate").get()).toEqual({
        currentcents: 600,
        nextcents: null,
        version: 3,
      });
      sqlite.run("UPDATE rate SET currentcents = 450, version = version + 1");
      expect(
        sqlite
          .query(
            "SELECT rateid, rateversion, previouscents, newcents FROM rate_changes WHERE created_at > 0 ORDER BY rateversion",
          )
          .values(),
      ).toEqual([
        ["base", 3, 500, 600],
        ["base", 4, 600, 450],
      ]);
    } finally {
      sqlite.close();
    }
  });

  test("executes SQL + ADR-0048 dbTrigger, TTL sweepExpired, and ref Procedures on cloudflare-d1 & bun-sqlite, and enforces error contract", async () => {
    for (const target of ["cloudflare-d1", "bun-sqlite"] as const) {
      const outDir = join(tmpDir, target);
      const files = await generateOrThrow(target, [{ sourceId: "app.yaml", text: SCHEDULED_APP }]);
      await writeGenerated(outDir, files);
      const mod = await import(join(outDir, "schedules.ts"));

      expect(mod.schedules).toEqual([
        { name: "dispatch-outbox-job", cron: "*/5 * * * *", procedure: "dispatch-outbox" },
        { name: "expire-orders-monday", cron: "0 3 * * 1", procedure: "expire-unpaid-orders" },
        { name: "sweep-login-codes", cron: "*/15 * * * *", procedure: "login_codes.sweepExpired" },
        { name: "sweep-monday", cron: "0 3 * * 1", procedure: "login_codes.sweepExpired" },
      ]);
      expect(mod.crons).toEqual(["*/15 * * * *", "*/5 * * * *", "0 3 * * 1"]);

      const sqlite = new Database(":memory:");
      sqlite.exec(files["schema.sql"]!);
      const db = target === "cloudflare-d1" ? d1Shim(sqlite) : sqlite;
      const nowUs = Date.now() * 1000;
      const hourUs = 3600 * 1_000_000;

      const seedCodes = () => {
        sqlite.run("DELETE FROM login_codes");
        sqlite.run(
          `INSERT INTO login_codes (id, version, created_at, updated_at, code, expiresat) VALUES
           ('old1', 1, 0, 0, 'a', ${nowUs - hourUs}),
           ('old2', 1, 0, 0, 'b', ${nowUs - hourUs}),
           ('old3', 1, 0, 0, 'c', ${nowUs - hourUs}),
           ('fresh', 1, 0, 0, 'd', ${nowUs + hourUs})`,
        );
      };
      const remainingCodes = () =>
        (sqlite.query("SELECT id FROM login_codes ORDER BY id").all() as { id: string }[]).map(r => r.id);

      const seenCalls: { caller: unknown; tag: string; helperCalled: boolean }[] = [];
      let failDispatchWith: Error | null = null;
      const handlers = {
        "helper-notify": async (_ctx: unknown, input: { msg: string }) => ({ ok: true, msg: input.msg }),
        "dispatch-outbox": async (ctx: any, input: { tag: string }) => {
          if (failDispatchWith) throw failDispatchWith;
          const res = await ctx.store.procedures["helper-notify"]({ msg: input.tag });
          seenCalls.push({ caller: ctx.caller, tag: input.tag, helperCalled: res.ok === true });
          // Mutating input must not leak to subsequent ticks
          (input as { tag: string }).tag = "mutated";
          return { dispatched: 1 };
        },
      };

      // 1. Bounded TTL sweep (limit: 2 removes 2 of 3 expired rows)
      seedCodes();
      await mod.runSchedule(db, "*/15 * * * *", { handlers });
      expect(remainingCodes()).toEqual(["fresh", "old3"]);

      // 2. Cloudflare Monday ("0 3 * * 2") -> POSIX ("0 3 * * 1") runs BOTH expire-orders-monday (SQL + JSON bind + dbTrigger) AND sweep-monday (limit: 1)
      seedCodes();
      sqlite.run(
        `INSERT INTO orders (id, version, created_at, updated_at, orderstate, meta) VALUES
         ('o1', 1, 0, 0, 'pending', '{}'),
         ('o2', 1, 0, 0, 'paid', '{}')`,
      );
      await mod.runSchedule(db, fromCloudflareCron("0 3 * * 2"), { handlers });
      expect(sqlite.query("SELECT id, orderstate, meta FROM orders ORDER BY id").all()).toEqual([
        { id: "o1", orderstate: "cancelled", meta: '{"source":"cron"}' },
        { id: "o2", orderstate: "paid", meta: "{}" },
      ]);
      // ADR-0048 dbTrigger fired atomically inside the scheduled SQL Procedure!
      expect(sqlite.query("SELECT orderid, tostate FROM order_events ORDER BY orderid").all()).toEqual([
        { orderid: "o1", tostate: "cancelled" },
      ]);
      expect(remainingCodes()).toEqual(["fresh", "old2", "old3"]);

      // 3. runScheduleByName (mantle-home WFP heartbeat path) + fresh input per tick + nested ref procedure via ctx.store.procedures
      await mod.runScheduleByName(db, "dispatch-outbox-job", { handlers });
      await mod.runScheduleByName(db, "dispatch-outbox-job", { handlers });
      expect(seenCalls).toEqual([
        { caller: { kind: "system", reason: "schedule:dispatch-outbox-job" }, tag: "batch-1", helperCalled: true },
        { caller: { kind: "system", reason: "schedule:dispatch-outbox-job" }, tag: "batch-1", helperCalled: true },
      ]);

      // 4. Error contract: unknown name / cron (including prototype keys & unmapped CF weekday)
      await expect(mod.runScheduleByName(db, "nope", { handlers })).rejects.toThrow("Unknown schedule 'nope'.");
      await expect(mod.runScheduleByName(db, "toString", { handlers })).rejects.toThrow("Unknown schedule 'toString'.");
      await expect(mod.runSchedule(db, "0 3 * * 2", { handlers })).rejects.toThrow(
        "No scheduled work for cron '0 3 * * 2'.",
      );

      // 5. Error contract: runScheduleByName preserves outer `code` (string & number, incl. OUTCOME_UNKNOWN), `schedule`, and `cause`, even for null-prototype thrown objects
      const uncertain = new ContractError("OUTCOME_UNKNOWN", "COMMIT uncertain", "procedures/dispatch-outbox");
      failDispatchWith = uncertain;
      const err = await mod.runScheduleByName(db, "dispatch-outbox-job", { handlers }).catch((e: unknown) => e);
      failDispatchWith = null;
      expect(err).toBeInstanceOf(Error);
      expect((err as { schedule: string; code?: string; cause?: unknown }).schedule).toBe("dispatch-outbox-job");
      expect((err as { code?: string }).code).toBe("OUTCOME_UNKNOWN");
      expect((err as { cause?: unknown }).cause).toBe(uncertain);

      const nullProtoErr = Object.assign(Object.create(null), { code: 503 });
      failDispatchWith = nullProtoErr as unknown as Error;
      const wrappedNullProto = await mod
        .runScheduleByName(db, "dispatch-outbox-job", { handlers })
        .catch((e: unknown) => e);
      failDispatchWith = null;
      expect(wrappedNullProto).toBeInstanceOf(Error);
      expect((wrappedNullProto as { schedule: string }).schedule).toBe("dispatch-outbox-job");
      expect((wrappedNullProto as { code?: number }).code).toBe(503);
      expect((wrappedNullProto as { cause?: unknown }).cause).toBe(nullProtoErr);

      const throwingCodeErr = new Error("boom");
      Object.defineProperty(throwingCodeErr, "code", {
        get() {
          throw new Error("getter exploded");
        },
      });
      failDispatchWith = throwingCodeErr;
      const wrappedThrowingCode = await mod
        .runScheduleByName(db, "dispatch-outbox-job", { handlers })
        .catch((e: unknown) => e);
      failDispatchWith = null;
      expect(wrappedThrowingCode).toBeInstanceOf(Error);
      expect((wrappedThrowingCode as { schedule: string }).schedule).toBe("dispatch-outbox-job");
      expect((wrappedThrowingCode as { cause?: unknown }).cause).toBe(throwingCodeErr);
      expect((wrappedThrowingCode as { code?: unknown }).code).toBeUndefined();

      const symbolMsgErr = Object.assign(new Error("placeholder"), {
        message: Symbol("sym") as unknown as string,
        code: "OUTCOME_UNKNOWN",
      });
      failDispatchWith = symbolMsgErr;
      const wrappedSymbolMsg = await mod
        .runScheduleByName(db, "dispatch-outbox-job", { handlers })
        .catch((e: unknown) => e);
      failDispatchWith = null;
      expect(wrappedSymbolMsg).toBeInstanceOf(Error);
      expect((wrappedSymbolMsg as { schedule: string }).schedule).toBe("dispatch-outbox-job");
      expect((wrappedSymbolMsg as { code?: unknown }).code).toBe("OUTCOME_UNKNOWN");
      expect((wrappedSymbolMsg as { cause?: unknown }).cause).toBe(symbolMsgErr);

      // 6. Error contract: runSchedule runs all sibling jobs via Promise.allSettled and rejects with AggregateError (preserving deterministic trigger-name order)
      seedCodes();
      sqlite.run("DROP TABLE orders");
      const agg = await mod.runSchedule(db, "0 3 * * 1", { handlers }).catch((e: unknown) => e);
      expect(agg).toBeInstanceOf(AggregateError);
      expect((agg as AggregateError).message).toBe("Scheduled jobs failed for '0 3 * * 1': expire-orders-monday");
      expect((agg as AggregateError).errors).toHaveLength(1);
      expect(((agg as AggregateError).errors[0] as { schedule: string }).schedule).toBe("expire-orders-monday");
      // Sibling job sweep-monday still ran and removed 1 expired row!
      expect(remainingCodes()).toEqual(["fresh", "old2", "old3"]);

      // Both jobs fail on the same cron -> AggregateError lists both in deterministic lexicographical trigger-name order
      sqlite.run("DROP TABLE login_codes");
      const aggBoth = await mod.runSchedule(db, "0 3 * * 1", { handlers }).catch((e: unknown) => e);
      expect(aggBoth).toBeInstanceOf(AggregateError);
      expect((aggBoth as AggregateError).message).toBe(
        "Scheduled jobs failed for '0 3 * * 1': expire-orders-monday, sweep-monday",
      );
      expect((aggBoth as AggregateError).errors.map((e: { schedule: string }) => e.schedule)).toEqual([
        "expire-orders-monday",
        "sweep-monday",
      ]);
    }
  });

  test("runSchedule executes sibling jobs strictly sequentially in trigger-name order (no concurrent interleaving)", async () => {
    const seqManifest = `
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: notes }
spec:
  title: Notes
  schema:
    type: object
    required: [title]
    properties:
      title: { type: string }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: job-a }
spec:
  input: { type: object, additionalProperties: false }
  output: { type: object }
  handler: { ref: jobA }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: job-b }
spec:
  input: { type: object, additionalProperties: false }
  output: { type: object }
  handler: { ref: jobB }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: b-second }
spec:
  source: { kind: schedule, cron: "0 4 * * *" }
  target: { procedure: job-b }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: a-first }
spec:
  source: { kind: schedule, cron: "0 4 * * *" }
  target: { procedure: job-a }
`;
    const outDir = join(tmpDir, "sequential-order");
    const files = await generateOrThrow("bun-sqlite", [{ sourceId: "seq.yaml", text: seqManifest }]);
    await writeGenerated(outDir, files);
    const mod = await import(join(outDir, "schedules.ts"));
    const sqlite = new Database(":memory:");
    sqlite.exec(files["schema.sql"]!);

    const trace: string[] = [];
    const handlers = {
      "job-a": async () => {
        trace.push("start:a-first");
        await new Promise(resolve => setTimeout(resolve, 25));
        trace.push("end:a-first");
        return {};
      },
      "job-b": async () => {
        trace.push("start:b-second");
        trace.push("end:b-second");
        return {};
      },
    };
    await mod.runSchedule(sqlite, "0 4 * * *", { handlers });
    expect(trace).toEqual(["start:a-first", "end:a-first", "start:b-second", "end:b-second"]);
  });

  test("generated schedules.ts passes strict tsc --noEmit for all 4 targets and rejects missing/extra handlers", async () => {
    for (const target of ["cloudflare-d1", "cloudflare-postgres", "bun-sqlite", "bun-postgres"] as const) {
      const outDir = join(tmpDir, `tsc-${target}`);
      const files = await generateOrThrow(target, [{ sourceId: "app.yaml", text: SCHEDULED_APP }]);
      await writeGenerated(outDir, files);
      const checkFile = join(outDir, "check-types.ts");
      await writeFile(
        checkFile,
        `import { runSchedule, runScheduleByName } from "./schedules.js";
type Db = Parameters<typeof runSchedule>[0];
declare const db: Db;
const handlers = {
  "helper-notify": async () => ({}),
  "dispatch-outbox": async () => ({}),
};
void runSchedule(db, "0 3 * * 1", { handlers });
void runScheduleByName(db, "dispatch-outbox-job", { handlers });
// @ts-expect-error handlers required when a scheduled ref Procedure exists
void runSchedule(db, "0 3 * * 1");
// @ts-expect-error handlers required on runScheduleByName too
void runScheduleByName(db, "dispatch-outbox-job");
// @ts-expect-error extra handler key must be refused
void runSchedule(db, "0 3 * * 1", { handlers: { ...handlers, bogus: async () => ({}) } });
// @ts-expect-error options object must not accept unknown keys
void runSchedule(db, "0 3 * * 1", { handlers, extraOption: true });
`,
      );
      const res = spawnSync(
        resolve(import.meta.dir, "../../../node_modules/.bin/tsc"),
        [
          "--ignoreConfig",
          "--noEmit",
          "--strict",
          "--allowImportingTsExtensions",
          "--target",
          "es2022",
          "--module",
          "nodenext",
          "--moduleResolution",
          "nodenext",
          "--types",
          "node",
          "--skipLibCheck",
          checkFile,
        ],
        { cwd: resolve(import.meta.dir, ".."), encoding: "utf8" },
      );
      expect([target, res.status, res.stdout + res.stderr]).toEqual([target, 0, ""]);
    }
  }, 60000);
});
