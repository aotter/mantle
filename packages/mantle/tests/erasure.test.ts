import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import postgres from "postgres";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { generateFromSources } from "../src/infrastructure/generate.js";
import { generateOrThrow, writeGenerated } from "./apps/link.js";
import { verifyOnLocalD1 } from "./apps/local-d1.js";
import { erasureManifest, verifyErasure } from "./erasure-scenarios.js";

const sources = [{ sourceId: "erasure.yaml", text: erasureManifest }];
const generated = async (target: Parameters<typeof generateOrThrow>[0]) => {
  const files = await generateOrThrow(target, sources),
    dir = await mkdtemp(resolve(import.meta.dir, "apps/.erasure-"));
  await writeGenerated(dir, files);
  return {
    files,
    dir,
    app: await import(join(dir, "generated.ts")),
    erasure: await import(join(dir, "erasure.ts")),
  };
};
const refused = async (text: string) => {
  const result = await generateFromSources({
    target: "bun-sqlite",
    sources: { sources: [{ sourceId: "x.yaml", text }] },
  });
  return result.ok ? [] : result.diagnostics.map(d => `${d.code} ${d.message}`);
};
const schema = (name: string, spec: Record<string, unknown>) =>
  JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind: "Schema", metadata: { name }, spec });

test("bun:sqlite: owner rows deleted, shared rows detached, retain kept, receipts idempotent", async () => {
  const { files, dir, app, erasure } = await generated("bun-sqlite");
  try {
    const db = new Database(":memory:");
    db.exec(files["schema.sql"]!);
    expect(
      await verifyErasure(app, erasure, db, async (sql, values = []) => db.query(sql).all(...(values as any[])), true),
    ).toEqual({ ok: true });
    // onErase must not run for SQL an enclosing transaction could still roll back.
    db.exec("BEGIN");
    await expect(erasure.eraseSubject(db, "dave", { requestId: "in-tx" })).rejects.toMatchObject({
      code: "INPUT_VALIDATION_FAILED",
    });
    db.exec("ROLLBACK");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const target of ["bun-postgres", "cloudflare-postgres"] as const) {
  const url = target === "bun-postgres" ? process.env.MANTLE_NEXT_BUN_PG_URL : process.env.MANTLE_NEXT_WORKER_PG_URL;
  (url ? test : test.skip)(
    `${target}: owner rows deleted, shared rows detached, retain kept, receipts idempotent`,
    async () => {
      const { files, dir, app, erasure } = await generated(target);
      const db: any =
        target === "bun-postgres" ? new SQL(url!, { max: 1 }) : postgres(url!, { max: 1, onnotice: () => {} });
      const name = `erasure_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      try {
        await db.unsafe(`CREATE SCHEMA ${name}`);
        await db.unsafe(`SET search_path TO ${name}`);
        await db.unsafe(files["schema.sql"]!);
        expect(
          await verifyErasure(app, erasure, db, async (sql, values = []) => [...(await db.unsafe(sql, values))], false),
        ).toEqual({ ok: true });
        await expect(
          db.begin((tx: any) => erasure.eraseSubject(tx, "dave", { requestId: "in-tx" })),
        ).rejects.toMatchObject({ code: "INPUT_VALIDATION_FAILED" });
        // An all-retain plan binds no subject in its claim: the binds stay contiguous.
        const retained = await generateOrThrow(target, [
          {
            sourceId: "retain.yaml",
            text: schema("ledger", {
              title: "Ledger",
              erasure: { action: "retain", reason: "Audit." },
              schema: { type: "object", required: ["qty"], properties: { qty: { type: "integer" } } },
            }),
          },
        ]);
        const retainDir = await mkdtemp(resolve(import.meta.dir, "apps/.erasure-retain-"));
        try {
          await writeGenerated(retainDir, retained);
          await db.unsafe("DROP TABLE _mantle_erasure");
          await db.unsafe(retained["schema.sql"]!);
          const only = await import(join(retainDir, "erasure.ts"));
          expect((await only.eraseSubject(db, "alice", { requestId: "retain-1" })).schemas).toEqual({
            ledger: { deleted: 0, detached: 0 },
          });
        } finally {
          await rm(retainDir, { recursive: true, force: true });
        }
      } finally {
        await db.unsafe(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
        await db.end?.();
        await db.close?.();
        await rm(dir, { recursive: true, force: true });
      }
    },
    30000,
  );
}

(process.env.MANTLE_NEXT_REST_D1 ? test : test.skip)(
  "local D1: owner rows deleted, shared rows detached, retain kept, receipts idempotent",
  async () => {
    const { unstable_splitSqlQuery } = await import("wrangler");
    const files = await generateOrThrow("cloudflare-d1", sources);
    const dir = await mkdtemp(resolve(import.meta.dir, "apps/.erasure-d1-"));
    try {
      await writeGenerated(dir, files);
      expect(
        await verifyOnLocalD1(
          dir,
          `import * as app from './generated.ts';import * as erasure from './erasure.ts';import {verifyErasure} from ${JSON.stringify(resolve(import.meta.dir, "erasure-scenarios.ts"))};
export default{async fetch(request:Request,env:{DB:any}){if(new URL(request.url).pathname==='/health')return new Response('ready');try{for(const sql of ${JSON.stringify(unstable_splitSqlQuery(files["schema.sql"]!))})await env.DB.prepare(sql).run();
return Response.json(await verifyErasure(app,erasure,env.DB,async(sql:string,values:unknown[]=[])=>(await env.DB.prepare(sql).bind(...values).all()).results,true));}catch(error){return Response.json({error:String(error)},{status:500});}}};`,
          process.env.MANTLE_NEXT_ERASURE_D1_PORT ?? "8993",
        ),
      ).toEqual({ ok: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  90000,
);

test("generate refuses detach on an owner column, anonymize of a required field and copied Schemas", async () => {
  const owned = {
    title: "Notes",
    scope: "owner = auth.uid()",
    indexes: [["owner"]],
    schema: {
      type: "object",
      required: ["owner", "body"],
      properties: { owner: { type: "string" }, body: { type: "string" } },
    },
  };
  expect((await refused(schema("notes", { ...owned, erasure: { action: "detach" } })))[0]).toContain(
    "SCHEMA_ERASURE_INVALID",
  );
  expect(
    (
      await refused(
        schema("posts", {
          ...owned,
          scope: undefined,
          indexes: undefined,
          erasure: { action: "detach", anonymize: ["body"] },
        }),
      )
    )[0],
  ).toMatch(/SCHEMA_ERASURE_INVALID.*'body' is required/);
  expect((await refused(schema("notes", { ...owned, erasure: { action: "retain" } })))[0]).toMatch(/needs a reason/);
  const trigger = [
    schema("stock", {
      title: "Stock",
      erasure: { action: "detach" },
      schema: { type: "object", required: ["qty"], properties: { qty: { type: "integer" } } },
    }),
    schema("ledger", {
      title: "Ledger",
      erasure: { action: "retain", reason: "Audit." },
      schema: { type: "object", required: ["qty"], properties: { qty: { type: "integer" } } },
    }),
    JSON.stringify({
      apiVersion: "cms.mantle.aotter.net/v2",
      kind: "Trigger",
      metadata: { name: "copy-stock" },
      spec: { on: { schema: "stock", events: ["update"] }, insert: { schema: "ledger", values: { qty: "NEW.qty" } } },
    }),
  ].join("\n---\n");
  expect((await refused(trigger)).join("\n")).toMatch(/SCHEMA_ERASURE_INVALID.*'copy-stock'/);
  // A Trigger's inserted rows carry no author_id: erasure by author would leave the copies.
  const copied = trigger
    .replace('"events":["update"]', '"events":["insert"]')
    .replace('"erasure":{"action":"retain","reason":"Audit."}', '"erasure":{"action":"delete"}');
  expect((await refused(copied)).join("\n")).toMatch(/SCHEMA_ERASURE_INVALID.*'ledger'.*'copy-stock' inserts rows/);
  // A translation of a deleted entry is deleted with it.
  const translated = [
    schema("parents", {
      ...owned,
      lifecycle: "publishing",
      indexes: [["owner", "body"]],
      erasure: { action: "delete" },
    }),
    schema("children", {
      title: "Children",
      lifecycle: "publishing",
      localized: true,
      translates: { parent: "parents", on: "body" },
      uniqueIndexes: [["body", "locale"]],
      erasure: { action: "detach" },
      schema: {
        type: "object",
        required: ["body", "locale", "text"],
        properties: { body: { type: "string" }, locale: { type: "string" }, text: { type: "string" } },
      },
    }),
  ].join("\n---\n");
  expect((await refused(translated)).join("\n")).toMatch(/SCHEMA_ERASURE_INVALID.*'children' translates 'parents'/);
  const { erasureWarnings } = await import("../src/domain/describe/index.js");
  const { compilePlan, d1Dialect } = await import("../src/build/compiler.js");
  const unset = await compilePlan(
    { sources: [{ sourceId: "x.yaml", text: translated.replace(',"erasure":{"action":"detach"}', "") }] },
    d1Dialect,
    "operational",
  );
  if (!unset.ok) throw new Error(JSON.stringify(unset.diagnostics));
  expect(erasureWarnings(unset.plan)[0]).toContain("children (delete)");
});

test("describe and generate offer erasure only once every Schema declares it", async () => {
  const full = await generateFromSources({ target: "bun-sqlite", sources: { sources } });
  if (!full.ok) throw new Error("generate failed");
  expect(full.files["erasure.ts"]).toContain("eraseSubject");
  expect(full.files["schema.sql"]).toContain("_mantle_erasure");
  const { describeApp } = await import("../src/domain/describe/index.js");
  const { compilePlan } = await import("../src/build/compiler.js");
  const { d1Dialect } = await import("../src/build/compiler.js");
  const compiled = await compilePlan({ sources }, d1Dialect, "operational");
  if (!compiled.ok) throw new Error("compile failed");
  const report = await describeApp(compiled.plan);
  expect(report.erasure?.schemas).toHaveLength(7);
  expect(report.erasure?.schemas).toEqual(
    expect.arrayContaining([
      { schema: "invoices", action: "retain", columns: ["author_id"], reason: "Tax law keeps invoices for 7 years." },
      { schema: "notes", action: "delete", columns: ["owner", "author_id"] },
      { schema: "posts", action: "detach", columns: ["author_id"], anonymize: ["signature"] },
    ]),
  );
  expect(full.files["erasure.ts"]).toContain(report.erasure!.planHash);

  const partial = sources[0]!.text.replace(/,"erasure":\{"action":"retain"[^}]*\}/, "");
  const half = await generateFromSources({
    target: "bun-sqlite",
    sources: { sources: [{ sourceId: "x.yaml", text: partial }] },
  });
  if (!half.ok) throw new Error("generate failed");
  expect(half.files["erasure.ts"]).toBeUndefined();
  expect(half.files["schema.sql"]).not.toContain("_mantle_erasure");
  expect(half.warnings!.filter(w => w.includes("declares erasure"))).toEqual([
    'The app cannot erase an account until every Schema declares erasure (ADR-0050). Without erasure, with the suggested action: invoices (detach). Add erasure: { action: <action> } to each, or { action: retain, reason: "..." }.',
  ]);
  expect(full.warnings!.some(w => w.includes("declares erasure"))).toBe(false);
  const halfPlan = await compilePlan({ sources: [{ sourceId: "x.yaml", text: partial }] }, d1Dialect, "operational");
  if (!halfPlan.ok) throw new Error("compile failed");
  expect((await describeApp(halfPlan.plan)).erasure).toBeUndefined();
});

test("host erasure contract: answered only by the erasure route, refused with 412 otherwise", async () => {
  const { files, dir, erasure } = await generated("bun-sqlite");
  try {
    const db = new Database(":memory:");
    db.exec(files["schema.sql"]!);
    const planHash = erasure.erasurePlan.planHash,
      props = { v: 1, tenant: "t1", subject: "alice", requestId: "host-1", planHash },
      post = () => new Request("https://site.example/.mantle/erasure", { method: "POST" }),
      route = erasure.erasure({ gateway: { tenant: "t1" }, db: () => db });
    const status = async (response: Response | null) => [
      response?.status,
      ((await response?.json()) as any)?.error?.code,
    ];
    expect(await route(post(), {}, { props: {} })).toBeNull();
    const ok = await route(post(), {}, { props: { mantleErasure: props } });
    expect(ok!.status).toBe(200);
    expect(((await ok!.json()) as any).requestId).toBe("host-1");
    expect(await status(await route(post(), {}, { props: { mantleErasure: { ...props, tenant: "t2" } } }))).toEqual([
      412,
      "HOST_CONTRACT",
    ]);
    expect(await status(await route(post(), {}, { props: { mantleErasure: { ...props, planHash: "0" } } }))).toEqual([
      412,
      "ERASURE_PLAN_MISMATCH",
    ]);
    expect(await status(await route(post(), {}, { props: { mantleErasure: { ...props, extra: 1 } } }))).toEqual([
      412,
      "HOST_CONTRACT",
    ]);
    expect(await status(await route(post(), {}, { props: { mantleErasure: props, mantle: {} } }))).toEqual([
      412,
      "HOST_CONTRACT",
    ]);
    // Own properties of a plain object only: nothing inherited, no symbols, no class instances.
    const inherited = Object.assign(Object.create({ planHash }), {
      v: 1,
      tenant: "t1",
      subject: "alice",
      requestId: "h",
    });
    const withSymbol = { ...props, [Symbol("x")]: 1 };
    class Envelope {
      v = 1;
      tenant = "t1";
      subject = "alice";
      requestId = "h";
      planHash = planHash;
    }
    for (const bad of [inherited, withSymbol, new Envelope()])
      expect(await status(await route(post(), {}, { props: { mantleErasure: bad } }))).toEqual([412, "HOST_CONTRACT"]);
    const outside = erasure.erasure({ gateway: undefined, db: () => db });
    expect(await status(await outside(post(), {}, { props: { mantleErasure: props } }))).toEqual([
      412,
      "HOST_CONTRACT",
    ]);
    // Only the two contract keys, as own properties, mark a request as forwarded.
    const { forwarded } = await import("../src/kernel/contracts.js");
    expect(forwarded({ props: { mantleErasure: props } })).toBe(true);
    expect(forwarded({ props: { mantle: {} } })).toBe(true);
    expect(forwarded({ props: { mantleMetrics: 1 } })).toBe(false);
    expect(forwarded({ props: Object.create({ mantle: {} }) })).toBe(false);
    expect(forwarded({})).toBe(false);
    // Every other gateway entry refuses the key.
    const { gatewayCaller } = await import("../src/kernel/host-caller.js");
    expect(() => gatewayCaller({ props: { mantleErasure: props } }, { tenant: "t1" })).toThrow(
      expect.objectContaining({ code: "HOST_CONTRACT", status: 412 }),
    );
    expect(() => gatewayCaller({ props: { mantleErasure: props } }, undefined)).toThrow(
      expect.objectContaining({ code: "HOST_CONTRACT", status: 412 }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a CONFLICT that left no receipt is rethrown; a concurrent claim's receipt is the answer", async () => {
  const { erase } = await import("../src/kernel/erasure.js");
  const { ContractError } = await import("../src/kernel/contract-error.js");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("r1"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const subject_hash = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("alice"))).toString(
    "hex",
  );
  const rows: unknown[] = [];
  const conflict = new ContractError("CONFLICT", "serialization", "erasure", { fields: { kind: "serialization" } });
  const program = {
    planHash: "p",
    statements: [["INSERT", []]] as never,
    now: (ms: number) => ms,
    param: (n: number) => `?${n}`,
    read: async () => rows,
    procedure: async () => {
      throw conflict;
    },
  };
  await expect(erase({}, "alice", { requestId: "r1" }, program)).rejects.toBe(conflict);
  let reads = 0;
  program.read = async () => (reads++ ? [{ plan_hash: "p", subject_hash, counts: "{}", completed_at: "t" }] : []);
  expect(await erase({}, "alice", { requestId: "r1" }, program)).toEqual({
    requestId: "r1",
    planHash: "p",
    schemas: {},
    completedAt: "t",
  });
});
