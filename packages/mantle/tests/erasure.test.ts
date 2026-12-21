import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import postgres from "postgres";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { generateFromSources } from "../src/infrastructure/generate.js";
import { generateOrThrow, writeGenerated } from "./apps/link.js";
import { verifyOnLocalD1 } from "./apps/local-d1.js";
import { erasureManifest, followManifest, verifyErasure, verifyFollow } from "./erasure-scenarios.js";

const sources = [{ sourceId: "erasure.yaml", text: erasureManifest }],
  followSources = [{ sourceId: "follow.yaml", text: followManifest }];
const generated = async (target: Parameters<typeof generateOrThrow>[0], from = sources) => {
  const files = await generateOrThrow(target, from),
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

test("bun:sqlite: follow deletes and detaches what points at deleted rows, atomically", async () => {
  const { files, dir, app, erasure } = await generated("bun-sqlite", followSources);
  try {
    const db = new Database(":memory:");
    db.exec(files["schema.sql"]!);
    expect(
      await verifyFollow(app, erasure, db, async (sql, values = []) => db.query(sql).all(...(values as any[])), true),
    ).toEqual({ ok: true });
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
        const follow = await generated(target, followSources);
        try {
          await db.unsafe(`CREATE SCHEMA ${name}_f`);
          await db.unsafe(`SET search_path TO ${name}_f`);
          await db.unsafe(follow.files["schema.sql"]!);
          expect(
            await verifyFollow(
              follow.app,
              follow.erasure,
              db,
              async (sql, values = []) => [...(await db.unsafe(sql, values))],
              false,
            ),
          ).toEqual({ ok: true });
        } finally {
          await db.unsafe(`DROP SCHEMA IF EXISTS ${name}_f CASCADE`);
          await db.unsafe(`SET search_path TO ${name}`);
          await rm(follow.dir, { recursive: true, force: true });
        }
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

for (const [label, from, verify] of [
  ["owner rows deleted, shared rows detached, retain kept, receipts idempotent", sources, "verifyErasure"],
  ["follow deletes and detaches what points at deleted rows, atomically", followSources, "verifyFollow"],
] as const)
  (process.env.MANTLE_NEXT_REST_D1 ? test : test.skip)(
    `local D1: ${label}`,
    async () => {
      const { unstable_splitSqlQuery } = await import("wrangler");
      const files = await generateOrThrow("cloudflare-d1", from);
      const dir = await mkdtemp(resolve(import.meta.dir, "apps/.erasure-d1-"));
      try {
        await writeGenerated(dir, files);
        expect(
          await verifyOnLocalD1(
            dir,
            `import * as app from './generated.ts';import * as erasure from './erasure.ts';import {${verify}} from ${JSON.stringify(resolve(import.meta.dir, "erasure-scenarios.ts"))};
export default{async fetch(request:Request,env:{DB:any}){if(new URL(request.url).pathname==='/health')return new Response('ready');try{for(const sql of ${JSON.stringify(unstable_splitSqlQuery(files["schema.sql"]!))})await env.DB.prepare(sql).run();
return Response.json(await ${verify}(app,erasure,env.DB,async(sql:string,values:unknown[]=[])=>(await env.DB.prepare(sql).bind(...values).all()).results,true));}catch(error){return Response.json({error:String(error)},{status:500});}}};`,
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
  // inert: the entry's import still resolves; no plan, no eraseSubject or erasurePlan
  expect(half.files["erasure.ts"]).toContain("return async () => null;");
  expect(half.files["erasure.ts"]).not.toMatch(/eraseSubject|erasurePlan/);
  expect(half.files["schema.sql"]).not.toContain("_mantle_erasure");
  expect(half.warnings!.filter(w => w.includes("declares erasure"))).toEqual([
    'The app cannot erase an account until every Schema declares erasure (ADR-0051). Without erasure, with the suggested action: invoices (detach). Add erasure: { action: <action> } to each, or { action: retain, reason: "..." }.',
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
    // Own properties of a plain object only: nothing inherited, no symbols, no class instances.
    const inherited = Object.assign(Object.create({ planHash }), {
      v: 1,
      tenant: "t1",
      subject: "alice",
      requestId: "h",
    });
    class Envelope {
      v = 1;
      tenant = "t1";
      subject = "alice";
      requestId = "h";
      planHash = planHash;
    }
    const refused: [Record<string, unknown>, string, typeof route?][] = [
      [{ mantleErasure: { ...props, tenant: "t2" } }, "HOST_CONTRACT"],
      [{ mantleErasure: { ...props, planHash: "0" } }, "ERASURE_PLAN_MISMATCH"],
      [{ mantleErasure: { ...props, extra: 1 } }, "HOST_CONTRACT"],
      [{ mantleErasure: props, mantle: {} }, "HOST_CONTRACT"],
      [{ mantleErasure: inherited }, "HOST_CONTRACT"],
      [{ mantleErasure: { ...props, [Symbol("x")]: 1 } }, "HOST_CONTRACT"],
      [{ mantleErasure: new Envelope() }, "HOST_CONTRACT"],
      [{ mantleErasure: props }, "HOST_CONTRACT", erasure.erasure({ gateway: undefined, db: () => db })],
    ];
    for (const [ctxProps, code, entry = route] of refused)
      expect(await status(await entry(post(), {}, { props: ctxProps }))).toEqual([412, code]);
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
  const { erase, fingerprint } = await import("../src/kernel/erasure.js");
  const { ContractError } = await import("../src/kernel/contract-error.js");
  const subject_hash = await fingerprint("r1", "alice");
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

test("follow and ignore: validation, coverage, plan edges, hashes and D1 limits", async () => {
  const { describeApp, diffApp, erasureWarnings } = await import("../src/domain/describe/index.js");
  const { compilePlan, d1Dialect } = await import("../src/build/compiler.js");
  const describe = async (text: string) => {
    const compiled = await compilePlan({ sources: [{ sourceId: "x.yaml", text }] }, d1Dialect, "operational");
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
    return { report: await describeApp(compiled.plan), warnings: erasureWarnings(compiled.plan) };
  };
  // An unchanged plan keeps its hash.
  expect((await describe(erasureManifest)).report.erasure!.planHash).toBe(
    "be24614808bd3a6637343f346b0da5f2cd2d4871eafcff4233667bf816222c85",
  );
  const base = await describe(followManifest);
  const plan = base.report.erasure!;
  expect(plan.schemas.find(s => s.schema === "case_notes")!.follow).toEqual([
    { field: "parent", schema: "cases", column: "id", partition: [["org", "team"]] },
  ]);
  expect(plan.schemas.find(s => s.schema === "reviews")!.follow).toEqual([
    { field: "request", schema: "requests", column: "code" },
    { field: "ticket", schema: "tickets", column: "id" },
  ]);
  expect(plan.schemas.find(s => s.schema === "request_notes")!.ignore).toEqual([
    { field: "ticket", schema: "tickets", column: "id", reason: "The ticket link does not decide erasure." },
  ]);
  // An edge change is a plan change a pinned host sees.
  const ignored = await describe(
    followManifest.replace(
      '"follow":["request","ticket"]}',
      '"follow":["ticket"],"ignore":{"request":"Reviews keep their link."}}',
    ),
  );
  expect(ignored.report.erasure!.planHash).not.toBe(plan.planHash);
  expect(diffApp(base.report, ignored.report)).toContainEqual(
    expect.objectContaining({ id: "erasure", field: "planHash", direction: "changed" }),
  );
  // Retargeting an ignored reference erases the same rows, but changes the hash (#2316).
  const retargeted = await describe(
    followManifest.replace(
      '"ticket":{"type":["string","null"],"x-mantle-ref":"tickets"},"body"',
      '"ticket":{"type":["string","null"],"x-mantle-ref":"requests"},"body"',
    ),
  );
  expect(retargeted.report.erasure!.schemas.find(s => s.schema === "request_notes")!.ignore).toEqual([
    { field: "ticket", schema: "requests", column: "id", reason: "The ticket link does not decide erasure." },
  ]);
  expect(retargeted.report.erasure!.planHash).not.toBe(plan.planHash);
  // A partition change alone changes which rows are erased, and the hash.
  const partitioned = (column: string) =>
    followManifest
      .replace(
        '"scope":"org IN auth.user(\'org\')","indexes":[["org"]]',
        `"scope":"${column} IN auth.user('org')","indexes":[["org"],["dept"]]`,
      )
      .replace(
        '"required":["org"],"properties":{"org":{"type":"string"}}',
        '"required":["org","dept"],"properties":{"org":{"type":"string"},"dept":{"type":"string"}}',
      );
  const [org, dept] = [await describe(partitioned("org")), await describe(partitioned("dept"))];
  expect(org.report.erasure!.schemas.find(s => s.schema === "case_notes")!.follow![0]!.partition).toEqual([
    ["org", "team"],
  ]);
  expect(dept.report.erasure!.planHash).not.toBe(org.report.erasure!.planHash);

  // An uncovered reference into a deleted Schema: one warning naming both choices, and no erasure anywhere.
  const uncovered = followManifest.replace(',"ignore":{"ticket":"The ticket link does not decide erasure."}', "");
  const partial = await describe(uncovered);
  expect(partial.report.erasure).toBeUndefined();
  expect(partial.warnings).toEqual([
    expect.stringMatching(/'request_notes\.ticket'.*'tickets'.*follow.*ignore: \{ ticket: "<reason>" \}/),
  ]);
  const half = await generateFromSources({
    target: "bun-sqlite",
    sources: { sources: [{ sourceId: "x.yaml", text: uncovered }] },
  });
  if (!half.ok) throw new Error("generate failed");
  expect(half.files["erasure.ts"]).toContain("return async () => null;");
  expect(half.warnings).toEqual(expect.arrayContaining(partial.warnings));
  // A retain Schema needs neither.
  expect(
    (
      await describe(
        followManifest.replace(
          '"erasure":{"action":"detach","anonymize":["comment"],"follow":["request","ticket"]}',
          '"erasure":{"action":"retain","reason":"Kept."}',
        ),
      )
    ).report.erasure,
  ).toBeDefined();

  const invalid = async (from: string, to: string) => (await refused(followManifest.replace(from, to))).join("\n");
  const reviews = '"erasure":{"action":"detach","anonymize":["comment"],"follow":["request","ticket"]}';
  for (const [to, message] of [
    ['"erasure":{"action":"retain","reason":"r","follow":["request"]}', /retain keeps every row/],
    ['"erasure":{"action":"detach","follow":[]}', /follow must be a non-empty list/],
    ['"erasure":{"action":"detach","follow":["request","request"]}', /follow must be a non-empty list/],
    ['"erasure":{"action":"detach","follow":["comment"]}', /'comment' has no x-mantle-ref/],
    ['"erasure":{"action":"detach","follow":["nope"]}', /'nope' is not a declared field/],
    ['"erasure":{"action":"detach","anonymize":["request"],"follow":["request"]}', /'request' is in anonymize too/],
    ['"erasure":{"action":"detach","follow":["request"],"ignore":{"request":"x"}}', /in both follow and ignore/],
    ['"erasure":{"action":"detach","ignore":{}}', /ignore must be a non-empty mapping/],
    ['"erasure":{"action":"detach","ignore":{"request":" "}}', /'request' needs a reason/],
    ['"erasure":{"action":"detach","via":["request"]}', /via/],
  ] as const)
    expect(await invalid(reviews, to)).toMatch(message);
  // A required followed field cannot be cleared by detach.
  expect(
    await invalid(
      '"properties":{"request":{"type":["string","null"],"x-mantle-ref":{"schema":"requests","field":"code"}}',
      '"required":["request"],"properties":{"request":{"type":"string","x-mantle-ref":{"schema":"requests","field":"code"}}',
    ),
  ).toMatch(/SCHEMA_ERASURE_INVALID.*'request' is required/);
  // Owner-scoped rows belong to their owner: follow could delete another owner's.
  expect(
    await invalid(
      '"erasure":{"action":"delete"},"schema":{"type":"object","required":["owner","subject"]',
      '"erasure":{"action":"delete","follow":["owner"]},"schema":{"type":"object","required":["owner","subject"]',
    ),
  ).toMatch(/SCHEMA_ERASURE_INVALID.*follow is refused on a Schema scoped by owner/);
  // Joins: a target that is not deleted, a field that is no entry key, another storage type, an unknown Schema.
  expect(
    await invalid(
      '"title":"Cases","scope":"org IN auth.user(\'org\')","indexes":[["org"]],"erasure":{"action":"delete"}',
      '"title":"Cases","scope":"org IN auth.user(\'org\')","indexes":[["org"]],"erasure":{"action":"detach"}',
    ),
  ).toMatch(/SCHEMA_ERASURE_INVALID.*'parent' references 'cases', whose erasure is not delete/);
  expect(await invalid('{"schema":"requests","field":"code"}', '{"schema":"requests","field":"ticket"}')).toMatch(
    /MANTLE_REF_INVALID|does not identify one entry/,
  );
  expect(
    await invalid(
      '"follow":["request","ticket"]},"schema":{"type":"object","properties":{"request":{"type":["string","null"],"x-mantle-ref":{"schema":"requests","field":"code"}},"ticket":{"type":["string","null"],"x-mantle-ref":"tickets"},"comment":{"type":["string","null"]},"rating":{"type":["integer","null"]}}',
      '"follow":["rating"]},"schema":{"type":"object","properties":{"request":{"type":["string","null"],"x-mantle-ref":{"schema":"requests","field":"code"}},"ticket":{"type":["string","null"],"x-mantle-ref":"tickets"},"comment":{"type":["string","null"]},"rating":{"type":["integer","null"],"x-mantle-ref":"requests"}}',
    ),
  ).toMatch(/SCHEMA_ERASURE_INVALID.*'rating' stores integer, but 'requests.id' is text/);
  expect(
    await invalid(
      '"ticket":{"type":["string","null"],"x-mantle-ref":"tickets"},"body"',
      '"ticket":{"type":["string","null"],"x-mantle-ref":"nowhere"},"body"',
    ),
  ).toMatch(/SCHEMA_ERASURE_INVALID.*'ticket' references unknown Schema 'nowhere'/);
  // Only followed references form cycles: a self-follow and a longer one are refused with the path.
  const cycle = [
    schema("a", {
      title: "A",
      erasure: { action: "delete", follow: ["b"] },
      schema: { type: "object", properties: { b: { type: ["string", "null"], "x-mantle-ref": "b" } } },
    }),
    schema("b", {
      title: "B",
      erasure: { action: "delete", follow: ["a"] },
      schema: { type: "object", properties: { a: { type: ["string", "null"], "x-mantle-ref": "a" } } },
    }),
    schema("c", {
      title: "C",
      erasure: { action: "delete", follow: ["c"] },
      schema: { type: "object", properties: { c: { type: ["string", "null"], "x-mantle-ref": "c" } } },
    }),
  ].join("\n---\n");
  const cycles = (await refused(cycle)).join("\n");
  expect(cycles).toMatch(/SCHEMA_ERASURE_INVALID.*follow forms a cycle: a\.b -> b\.a -> a/);
  expect(cycles).toMatch(/follow forms a cycle: c\.c -> c/);
  // Joins compare stored types: an owner column is text whatever its declared format.
  const keyed = (key: Record<string, unknown>, parent: Record<string, unknown> = {}) =>
    [
      schema("accounts", {
        title: "Accounts",
        uniqueIndexes: [["code"]],
        erasure: { action: "delete" },
        ...parent,
        schema: { type: "object", required: ["code"], properties: { code: key } },
      }),
      schema("notes", {
        title: "Notes",
        erasure: { action: "delete", follow: ["p"] },
        schema: {
          type: "object",
          properties: {
            p: { ...key, type: [key.type, "null"], "x-mantle-ref": { schema: "accounts", field: "code" } },
          },
        },
      }),
    ].join("\n---\n");
  // A geo field is two columns: it is never a unique key or a scope column, so no join reaches one.
  for (const type of ["object", "string"])
    expect((await refused(keyed({ type, format: "geo" }))).join("\n")).toMatch(
      /SCHEMA_INDEX_INVALID.*'code' is not an indexable scalar property/,
    );
  expect(
    (
      await refused(keyed({ type: "string", format: "geo" }, { scope: "code = auth.uid()", uniqueIndexes: undefined }))
    ).join("\n"),
  ).toMatch(/scope column 'code' must be a required, non-nullable string property/);
  // A text reference into a date-formatted owner joins text to text.
  expect(
    await refused(
      keyed({ type: "string", format: "date" }, { scope: "code = auth.uid()" }).replace(
        '"p":{"type":["string","null"],"format":"date"',
        '"p":{"type":["string","null"]',
      ),
    ),
  ).toEqual([]);
  for (const format of ["date", "date-time"])
    expect((await refused(keyed({ type: "string", format }, { scope: "code = auth.uid()" }))).join("\n")).toMatch(
      /SCHEMA_ERASURE_INVALID.*'p' stores (date|timestamptz), but 'accounts\.code' is text/,
    );
  // The translation rule stands beside follow: a translation of a deleted entry declares delete.
  expect(
    (
      await refused(
        [
          schema("parents", {
            title: "P",
            lifecycle: "publishing",
            uniqueIndexes: [["slug"]],
            erasure: { action: "delete" },
            schema: { type: "object", required: ["slug"], properties: { slug: { type: "string" } } },
          }),
          schema("children", {
            title: "C",
            lifecycle: "publishing",
            localized: true,
            translates: { parent: "parents", on: "slug" },
            uniqueIndexes: [["slug", "locale"]],
            erasure: { action: "detach", ignore: { slug: "The entry it translates decides." } },
            schema: {
              type: "object",
              required: ["slug", "locale"],
              properties: {
                slug: { type: "string", "x-mantle-ref": { schema: "parents", field: "slug" } },
                locale: { type: "string" },
                text: { type: "string" },
              },
            },
          }),
        ].join("\n---\n"),
      )
    ).join("\n"),
  ).toMatch(/SCHEMA_ERASURE_INVALID.*'children' translates 'parents'/);

  // Generate owns the SQL limits: a plan past its bounds is refused there, not in validation.
  const wide = [
    schema("root", {
      title: "Root",
      erasure: { action: "delete" },
      schema: { type: "object", properties: { n: { type: ["integer", "null"] } } },
    }),
    ...Array.from({ length: 7 }, (_, i) =>
      schema(`hop${i}`, {
        title: `Hop ${i}`,
        erasure: { action: "delete", follow: ["a", "b", "c"] },
        schema: {
          type: "object",
          properties: Object.fromEntries(
            ["a", "b", "c"].map(f => [f, { type: ["string", "null"], "x-mantle-ref": i ? `hop${i - 1}` : "root" }]),
          ),
        },
      }),
    ),
  ].join("\n---\n");
  const d1 = await generateFromSources({
    target: "cloudflare-d1",
    sources: { sources: [{ sourceId: "w.yaml", text: wide }] },
  });
  expect(d1.ok ? [] : d1.diagnostics.map(d => d.message)).toEqual([expect.stringContaining("cannot be generated")]);
});

/** Bounded, quoted and executed on bun:sqlite: the rows erasure deletes and those it keeps, by id. */
const erased = async (text: string, rows: (native: (sql: string, ...v: unknown[]) => void) => void) => {
  const files = await generateOrThrow("bun-sqlite", [{ sourceId: "r.yaml", text }]),
    dir = await mkdtemp(resolve(import.meta.dir, "apps/.erasure-r-"));
  try {
    await writeGenerated(dir, files);
    const db = new Database(":memory:");
    db.exec(files["schema.sql"]!);
    rows((sql, ...v) => db.query(sql).run(...(v as any[])));
    const erasure = await import(join(dir, "erasure.ts"));
    await erasure.eraseSubject(db, "alice", { requestId: "r" });
    return (table: string) =>
      db
        .query(`SELECT id FROM "${table}" ORDER BY id`)
        .all()
        .map((r: any) => r.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
const insert = (table: string, columns: Record<string, unknown>) =>
  [
    `INSERT INTO "${table}" (${Object.keys(columns)
      .map(c => `"${c}"`)
      .join(", ")}, created_at) VALUES (${Object.keys(columns)
      .map(() => "?")
      .join(", ")}, 0)`,
    ...Object.values(columns),
  ] as const;
const nullable = (to: unknown) => ({ type: ["string", "null"], "x-mantle-ref": to });

test("follow review regressions: storage uniqueness, quoting, aliases, bounds, coverage and cycles", async () => {
  const parent = (name: string, spec: Record<string, unknown> = {}) =>
    schema(name, {
      title: name,
      uniqueIndexes: [["code"]],
      erasure: { action: "delete" },
      schema: { type: "object", required: ["code"], properties: { code: { type: "string" } } },
      ...spec,
    });
  const child = (name: string, to: unknown, spec: Record<string, unknown> = {}, properties = {}) =>
    schema(name, {
      title: name,
      erasure: { action: "delete", follow: ["p"] },
      schema: { type: "object", required: Object.keys(properties), properties: { p: nullable(to), ...properties } },
      ...spec,
    });
  const errors = async (...docs: string[]) => (await refused(docs.join("\n---\n"))).join("\n");
  // A unique key of an owner-scoped Schema is unique per owner as stored: another owner's row could match.
  expect(
    await errors(
      parent("tickets", {
        scope: "owner = auth.uid() AND org IN auth.user('org')",
        indexes: [["owner", "org"]],
        schema: {
          type: "object",
          required: ["owner", "org", "code"],
          properties: { owner: { type: "string" }, org: { type: "string" }, code: { type: "string" } },
        },
      }),
      child(
        "notes",
        { schema: "tickets", field: "code" },
        { scope: "team IN auth.user('org')", indexes: [["team"]] },
        { team: { type: "string" } },
      ),
    ),
  ).toMatch(/SCHEMA_ERASURE_INVALID.*unique per owner only/);
  // ... and per partition: the child must partition by the same field, and the pair joins.
  const partitioned = (childScope?: string, teamType = "string") =>
    [
      parent("cases", {
        scope: "org IN auth.user('org')",
        indexes: [["org"]],
        schema: {
          type: "object",
          required: ["org", "code"],
          properties: { org: { type: "string" }, code: { type: "string" } },
        },
      }),
      child(
        "case_notes",
        { schema: "cases", field: "code" },
        childScope ? { scope: childScope, indexes: [["team"]] } : {},
        childScope ? { team: { type: teamType } } : {},
      ),
    ].join("\n---\n");
  expect(await errors(partitioned())).toMatch(/SCHEMA_ERASURE_INVALID.*unique per auth.user\('org'\) only/);
  expect(await errors(partitioned("team IN auth.user('org')", "integer"))).toMatch(
    /SCHEMA_ERASURE_INVALID.*partition column 'team'/,
  );
  const { compilePlan, d1Dialect } = await import("../src/build/compiler.js");
  const { describeApp } = await import("../src/domain/describe/index.js");
  const compiled = await compilePlan(
    { sources: [{ sourceId: "p.yaml", text: partitioned("team IN auth.user('org')") }] },
    d1Dialect,
    "operational",
  );
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics));
  expect((await describeApp(compiled.plan)).erasure!.schemas[0]!.follow).toEqual([
    { field: "p", schema: "cases", column: "code", partition: [["org", "team"]] },
  ]);

  // A key the index holds alone is unique as stored: an owner-scoped UNIQUE(owner) is referable.
  expect(
    await errors(
      parent("accounts", {
        scope: "owner = auth.uid()",
        uniqueIndexes: [["owner"]],
        schema: {
          type: "object",
          required: ["owner", "code"],
          properties: { owner: { type: "string" }, code: { type: "string" } },
        },
      }),
      child("prefs", { schema: "accounts", field: "owner" }),
    ),
  ).toBe("");

  // A dotted name is one identifier, and an outer table named like an alias is not captured. Aliases stay short whatever
  // the table names (PostgreSQL truncates identifiers past 63 bytes).
  const long63 = `x1_${"a".repeat(60)}`;
  const aliased = await generateOrThrow("bun-postgres", [
    {
      sourceId: "a.yaml",
      text: [parent("parents"), child("x0_1", "parents"), child(long63, "parents")].join("\n---\n"),
    },
  ]);
  expect(aliased["erasure.ts"]).toContain('\\"x2_1\\"');
  for (const name of ["req.s", "e1", "_mantle_e1", "x0_1", long63]) {
    const kept = await erased([parent("parents"), child(name, "parents"), parent("e")].join("\n---\n"), run => {
      run(...insert("parents", { id: "pa", code: "A", author_id: "alice" }));
      run(...insert("parents", { id: "pb", code: "B", author_id: "bob" }));
      run(...insert(name, { id: "ca", p: "pa", author_id: "bob" }));
      run(...insert(name, { id: "cb", p: "pb", author_id: "bob" }));
    });
    expect([kept("parents"), kept(name)]).toEqual([["pb"], ["cb"]]);
  }
  // String references fold case like tables: `parents` finds `Parents`.
  expect(await errors(parent("Parents"), child("kids", "parents"))).toBe("");

  // An inherited key is no decision: `constructor` stays uncovered.
  const { erasureWarnings } = await import("../src/domain/describe/index.js");
  const inherited = await compilePlan(
    {
      sources: [
        {
          sourceId: "c.yaml",
          text: [
            parent("parents"),
            schema("kids", {
              title: "Kids",
              erasure: { action: "delete", ignore: { p: "Not this one." } },
              schema: { type: "object", properties: { p: nullable("parents"), constructor: nullable("parents") } },
            }),
          ].join("\n---\n"),
        },
      ],
    },
    d1Dialect,
    "operational",
  );
  if (!inherited.ok) throw new Error(JSON.stringify(inherited.diagnostics));
  expect(erasureWarnings(inherited.plan)).toEqual([expect.stringContaining("'kids.constructor'")]);
  expect((await describeApp(inherited.plan)).erasure).toBeUndefined();

  // A Schema named like another's field path is no cycle.
  expect(await errors(parent("a"), child("a.b", "a"))).toBe("");

  // Bounds: a long chain fails at generate with the reason; 16 hops still parse and run on SQLite.
  const chain = (n: number) =>
    [parent("hop0"), ...Array.from({ length: n }, (_, i) => child(`hop${i + 1}`, `hop${i}`))].join("\n---\n");
  // Comparisons stay within SQLite's expression depth: 100 followed references run (200 comparisons), 151 are refused.
  const wideKids = (n: number) =>
    [
      parent("hub"),
      schema("spokes", {
        title: "Spokes",
        erasure: { action: "delete", follow: Array.from({ length: n }, (_, i) => `p${i}`) },
        schema: {
          type: "object",
          properties: Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}`, nullable("hub")])),
        },
      }),
    ].join("\n---\n");
  const tooWide = await generateFromSources({
    target: "bun-sqlite",
    sources: { sources: [{ sourceId: "w.yaml", text: wideKids(151) }] },
  });
  expect(tooWide.ok ? [] : tooWide.diagnostics.map(d => d.message)).toEqual([
    expect.stringContaining("more than 300 reference and partition comparisons"),
  ]);
  // Partition equalities count too: 16 hops sharing 60 partition columns are refused at generate.
  const cols = Array.from({ length: 60 }, (_, i) => `c${i}`);
  const scoped = {
    scope: cols.map(c => `${c} IN auth.user('${c}')`).join(" AND "),
    indexes: [cols],
    schema: {
      type: "object",
      required: cols,
      properties: Object.fromEntries(cols.map(c => [c, { type: "string" }])),
    },
  };
  const scopedHop = (i: number) =>
    schema(`sh${i}`, {
      title: `sh${i}`,
      erasure: i ? { action: "delete", follow: ["p"] } : { action: "delete" },
      ...scoped,
      schema: {
        ...scoped.schema,
        properties: { ...scoped.schema.properties, ...(i ? { p: nullable(`sh${i - 1}`) } : {}) },
      },
    });
  const tooMany = await generateFromSources({
    target: "bun-sqlite",
    sources: {
      sources: [{ sourceId: "s.yaml", text: Array.from({ length: 17 }, (_, i) => scopedHop(i)).join("\n---\n") }],
    },
  });
  expect(tooMany.ok ? [] : tooMany.diagnostics.map(d => d.message)).toEqual([
    expect.stringContaining("more than 300 reference and partition comparisons"),
  ]);
  const wideRun = await erased(wideKids(100), run => {
    run(...insert("hub", { id: "h", code: "H", author_id: "alice" }));
    run(...insert("spokes", { id: "s", p99: "h", author_id: "bob" }));
  });
  expect(wideRun("spokes")).toEqual([]);
  const long = await generateFromSources({
    target: "bun-sqlite",
    sources: { sources: [{ sourceId: "l.yaml", text: chain(50) }] },
  });
  expect(long.ok ? [] : long.diagnostics.map(d => d.message)).toEqual([
    expect.stringContaining("more than 16 references deep"),
  ]);
  const deep = await erased(chain(16), run => {
    run(...insert("hop0", { id: "h0", code: "0", author_id: "alice" }));
    for (let i = 1; i <= 16; i++) run(...insert(`hop${i}`, { id: `h${i}`, p: `h${i - 1}`, author_id: "bob" }));
  });
  expect(deep("hop16")).toEqual([]);

  // Generate's own guard: a cyclic plan never loops.
  const { erasureStatements } = await import("../src/usecase/erasure.js");
  const edge = (schema: string) => [{ field: "p", schema, column: "id" }];
  expect(() =>
    erasureStatements(
      {
        contract: 1,
        planHash: "h",
        schemas: [
          { schema: "a", action: "delete", columns: ["author_id"], follow: edge("b") },
          { schema: "b", action: "delete", columns: ["author_id"], follow: edge("a") },
        ],
      },
      true,
    ),
  ).toThrow(/cycle/);
});

// #2319: erasure's UPDATE sets columns to NULL. A transition check that can never hold then would fail every erasure
// (and retry), so generate refuses it; a check that allows the NULL, or reads no cleared column, is kept.
test("a transition check erasure's NULLs can never satisfy is refused at generate; one that allows them erases", async () => {
  const detach = '"erasure":{"action":"detach","anonymize":["comment"],"follow":["request","ticket"]}';
  expect(followManifest).toContain(detach);
  const withCheck = (when: string) =>
    followManifest.replace(
      detach,
      `${detach},"transitionChecks":[{"name":"fixed","when":${JSON.stringify(when)},"message":"No."}]`,
    );
  for (const [when, cleared] of [
    ["NEW.request = OLD.request", "request"],
    ["NEW.comment = OLD.comment", "comment"],
    ["NEW.request IS NOT NULL AND NEW.rating >= 0", "request"],
    ["coalesce(NEW.ticket, NEW.comment) = OLD.ticket", "ticket"],
    ["NEW.author_id IS NOT NULL OR NEW.request IS NOT NULL", "author_id"],
    ["(NEW.request IS NOT NULL) IS TRUE", "request"],
    // erasure matched the row on these columns, so they were set: "never changes" fails too
    ["NEW.request IS NOT DISTINCT FROM OLD.request", "request"],
    ["NEW.author_id IS NOT DISTINCT FROM OLD.author_id", "author_id"],
    ["NEW.request = OLD.request OR OLD.request IS NULL", "request"],
  ] as const)
    expect((await refused(withCheck(when))).join("\n")).toMatch(
      new RegExp(`SCHEMA_ERASURE_INVALID .*'reviews'.*transitionCheck 'fixed' can never hold.*${cleared}`),
    );
  for (const when of [
    "NEW.request = OLD.request OR NEW.request IS NULL",
    "NEW.rating IS NULL OR NEW.rating >= 0",
    "NEW.comment IS NULL OR NEW.comment <> ''",
    "NOT (NEW.request IS NULL AND OLD.request IS NULL AND NEW.rating > 5)",
    "(NEW.request = OLD.request) IS NOT FALSE",
    "NEW.comment IS NOT DISTINCT FROM OLD.comment OR NEW.comment IS NULL",
    "NEW.request IS NOT DISTINCT FROM OLD.request OR NEW.request IS NULL",
    // the union row (every followed field at once) may be one the Schema rules out: it assumes nothing about OLD
    "NEW.request IS NOT DISTINCT FROM OLD.request OR NEW.ticket IS NOT DISTINCT FROM OLD.ticket",
  ])
    expect(await refused(withCheck(when))).toEqual([]);
  // a set reference never moves, but erasure may clear it: every follow and anonymize path succeeds
  const files = await generateOrThrow("bun-sqlite", [
    {
      sourceId: "follow.yaml",
      text: withCheck(
        "(OLD.request IS NULL OR NEW.request IS NULL OR NEW.request = OLD.request) AND (OLD.ticket IS NULL OR NEW.ticket IS NULL OR NEW.ticket = OLD.ticket)",
      ),
    },
  ]);
  const dir = await mkdtemp(resolve(import.meta.dir, "apps/.erasure-check-"));
  try {
    await writeGenerated(dir, files);
    const db = new Database(":memory:");
    db.exec(files["schema.sql"]!);
    const [app, erasure] = [await import(join(dir, "generated.ts")), await import(join(dir, "erasure.ts"))];
    expect(
      await verifyFollow(app, erasure, db, async (sql, values = []) => db.query(sql).all(...(values as any[])), true),
    ).toEqual({ ok: true });
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
