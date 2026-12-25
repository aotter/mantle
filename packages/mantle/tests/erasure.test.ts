import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import postgres from "postgres";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { generateFromSources } from "../src/infrastructure/generate.js";
import { writeGenerated } from "./apps/link.js";
import { verifyOnLocalD1 } from "./apps/local-d1.js";
import type { Target } from "../src/domain/generation.js";

const manifest = `apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: notes }
spec:
  title: Notes
  erasure: { action: custom, reason: Remove private notes }
  schema: { type: object, properties: { body: { type: string } } }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: ledger }
spec:
  title: Ledger
  erasure: { action: retain, reason: Audit }
  schema: { type: object, properties: { amount: { type: integer } } }`;
const compile = (target: Target, text = manifest, erasureModule?: string) =>
  generateFromSources({ target, sources: { sources: [{ sourceId: "app.yaml", text }] }, erasureModule });
async function generated(target: Target) {
  const result = await compile(target, manifest, "./policy.js");
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  const files: Record<string, string> = {
    ...result.files,
    "policy.ts": `
 import { ContractError } from "@aotter/mantle/internal/contract-error"
 export let calls=0
 export function erase(db:unknown, {subject}: {subject:string}) {
   calls++
   if(subject==='private' && calls===1)throw new ContractError("CONFLICT",subject,"notes",{status:412})
   if(subject==='invalid')return {notes:{deleted:-1,detached:0}}
   if(subject==='broken' && calls===1)throw new Error("retry")
   return {notes:{deleted:1,detached:0}}
 }`,
  };
  const dir = await mkdtemp(resolve(import.meta.dir, "apps/.erasure-"));
  await writeGenerated(dir, files);
  return { dir, files, erasure: await import(join(dir, "erasure.ts")), policy: await import(join(dir, "policy.ts")) };
}
test("no implicit policy, no partial plan, no automatic writes", async () => {
  const none = manifest.replace(/^  erasure:.*$/gm, "");
  const app = await compile("bun-sqlite", none);
  expect(app.ok && app.files["schema.sql"]).not.toContain("_mantle_erasure");
  expect((await compile("bun-sqlite", none, "./policy.js")).ok).toBe(false);
  expect((await compile("bun-sqlite")).ok).toBe(false);
  for (const text of [
    manifest.replace(/  erasure:.*Audit.*/, ""),
    manifest.replace("custom", "delete"),
    manifest.replace("custom", "detach"),
    manifest.replace(", reason: Remove private notes", ""),
    manifest.replace("custom", "custom, follow: [body]"),
  ]) {
    const check = await compile("bun-sqlite", text, "./policy.js");
    expect(check.ok).toBe(false);
  }
});
test("app retries, receipt validation, hook retries and plan pins", async () => {
  const { files, dir, erasure, policy } = await generated("bun-sqlite");
  try {
    using db = new Database(":memory:");
    db.exec(files["schema.sql"]!);
    db.exec("INSERT INTO notes(id,author_id,created_at,body) VALUES ('1','broken',1,'untouched')");
    const run = (subject: string, requestId: string, onErase?: () => void) =>
      erasure.eraseSubject(db, subject, { requestId, onErase });
    await expect(run("broken", "a")).rejects.toThrow("retry");
    expect((await run("broken", "a")).schemas).toEqual({
      notes: { deleted: 1, detached: 0 },
      ledger: { deleted: 0, detached: 0 },
    });
    expect(db.query("SELECT body FROM notes").get()).toEqual({ body: "untouched" });
    await expect(run("other", "a")).rejects.toMatchObject({ code: "ERASURE_REQUEST_REUSED" });
    db.exec("UPDATE _mantle_erasure SET plan_hash='changed'");
    await expect(run("broken", "a")).rejects.toMatchObject({ code: "ERASURE_PLAN_MISMATCH" });
    await expect(run("invalid", "b")).rejects.toThrow("Invalid erasure counts");
    await expect(
      run("user", "c", () => {
        throw Error("files");
      }),
    ).rejects.toThrow("files");
    const calls = policy.calls;
    await expect(run("user", "c")).rejects.toMatchObject({ code: "ERASURE_HOOK_PENDING" });
    const r = await run("user", "c", () => {});
    expect(await run("user", "c")).toEqual(r);
    expect(policy.calls).toBe(calls);
    db.exec("BEGIN");
    await expect(run("user", "d")).rejects.toMatchObject({ code: "INPUT_VALIDATION_FAILED" });
    db.exec("ROLLBACK");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
for (const target of ["bun-postgres", "cloudflare-postgres"] as const) {
  const url = target === "bun-postgres" ? process.env.MANTLE_NEXT_BUN_PG_URL : process.env.MANTLE_NEXT_WORKER_PG_URL;
  (url ? test : test.skip)(
    `${target}: application receipt and retries`,
    async () => {
      const { files, dir, erasure } = await generated(target);
      const db: any =
        target === "bun-postgres" ? new SQL(url!, { max: 1 }) : postgres(url!, { max: 1, onnotice: () => {} });
      const name = `erasure_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      try {
        await db.unsafe(`CREATE SCHEMA ${name}`);
        await db.unsafe(`SET search_path TO ${name}`);
        await db.unsafe(files["schema.sql"]!);
        const run = () => erasure.eraseSubject(db, "alice", { requestId: "pg" });
        const first = await run();
        expect(first.schemas.notes.deleted).toBe(1);
        expect(await run()).toEqual(first);
        await expect(
          db.begin((tx: any) => erasure.eraseSubject(tx, "dave", { requestId: "in-tx" })),
        ).rejects.toMatchObject({ code: "INPUT_VALIDATION_FAILED" });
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
  "local D1: custom handler retries",
  async () => {
    const { unstable_splitSqlQuery } = await import("wrangler");
    const { files, dir } = await generated("cloudflare-d1");
    try {
      expect(
        await verifyOnLocalD1(
          dir,
          `import * as erasure from './erasure.ts';
export default{async fetch(request:Request,env:{DB:any}){if(new URL(request.url).pathname==='/health')return new Response('ready');try{for(const sql of ${JSON.stringify(unstable_splitSqlQuery(files["schema.sql"]!))})await env.DB.prepare(sql).run();
const run=()=>erasure.eraseSubject(env.DB,"alice",{requestId:"d1"});const a=await run(),b=await run();return Response.json({ok:a.schemas.notes.deleted===1&&a.completedAt===b.completedAt});}catch(error){return Response.json({error:String(error)},{status:500});}}};`,
          process.env.MANTLE_NEXT_ERASURE_D1_PORT ?? "8993",
        ),
      ).toEqual({ ok: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  90000,
);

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
    const retry = () =>
      route(post(), {}, { props: { mantleErasure: { ...props, subject: "private", requestId: "retry" } } });
    const failed = await retry();
    expect(failed!.status).toBe(500);
    expect(await failed!.text()).not.toContain("private");
    expect((await retry())!.status).toBe(200);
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

test("the application owns trigger copies and the host sees the declared scope", async () => {
  const withTrigger =
    manifest +
    `
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: {name: track-note}
spec:
  on: {schema: notes, events: [update], of: [body]}
  insert:
    schema: ledger
    values: { amount: NEW.version }
`;
  for (const target of ["bun-sqlite", "bun-postgres", "cloudflare-postgres", "cloudflare-d1"] as const) {
    const result = await compile(target, withTrigger, "./policy.js");
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    expect(result.files["schema.sql"]).toContain("TRIGGER");
    expect(result.files["erasure.ts"]).toContain("eraseApplication");
  }
});

test("concurrent claims converge and failed handlers never yield a receipt", async () => {
  const { files, dir, erasure } = await generated("bun-sqlite");
  try {
    using db = new Database(":memory:");
    db.exec(files["schema.sql"]!);
    const run = () => erasure.eraseSubject(db, "member", { requestId: "race" });
    const [first, second] = await Promise.all([run(), run()]);
    expect(first).toEqual(second);
    expect(await run()).toEqual(first);
    expect(db.query("SELECT count(*) AS n FROM _mantle_erasure").get()).toEqual({ n: 1 });
    await expect(erasure.eraseSubject(db, "invalid", { requestId: "bad" })).rejects.toThrow();
    expect(db.query("SELECT completed_at FROM _mantle_erasure WHERE request_id='bad'").get()).toEqual({
      completed_at: null,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
