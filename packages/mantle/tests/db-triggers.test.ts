import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import postgres from "postgres";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { generateOrThrow, writeGenerated } from "./apps/link.js";
import { verifyOnLocalD1 } from "./apps/local-d1.js";
import { dbTriggersManifest, verifyDbTriggers } from "./db-triggers-scenarios.js";

const sources = [{ sourceId: "db-triggers.yaml", text: dbTriggersManifest }];

test("bun:sqlite: transitionChecks and database-event Triggers enforce invariants and append ledger/outbox rows", async () => {
  const files = await generateOrThrow("bun-sqlite", sources);
  const dir = await mkdtemp(resolve(import.meta.dir, "apps/.db-triggers-"));
  try {
    await writeGenerated(dir, files);
    const db = new Database(":memory:");
    db.exec(files["schema.sql"]!);
    await verifyDbTriggers(await import(join(dir, "generated.ts")), db);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

for (const target of ["bun-postgres", "cloudflare-postgres"] as const) {
  const url = target === "bun-postgres" ? process.env.MANTLE_NEXT_BUN_PG_URL : process.env.MANTLE_NEXT_WORKER_PG_URL;
  (url ? test : test.skip)(
    `${target}: transitionChecks, DB triggers, and SECURITY INVOKER tenant isolation`,
    async () => {
      const files = await generateOrThrow(target, sources);
      const dir = await mkdtemp(resolve(import.meta.dir, "apps/.db-triggers-"));
      const db: any =
        target === "bun-postgres" ? new SQL(url!, { max: 1 }) : postgres(url!, { max: 1, onnotice: () => {} });
      const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
      const schema = `dbt_${suffix}`;
      const schemaB = `dbt_b_${suffix}`;
      const writerRole = `dbt_writer_${suffix}`;
      const restrictedRole = `dbt_restricted_${suffix}`;
      try {
        await writeGenerated(dir, files);
        await db.unsafe(`CREATE SCHEMA ${schema}`);
        await db.unsafe(`CREATE SCHEMA ${schemaB}`);
        await db.unsafe(`SET search_path TO ${schemaB}`);
        await db.unsafe(files["schema.sql"]!);
        await db.unsafe(`SET search_path TO ${schema}`);
        await db.unsafe(files["schema.sql"]!);
        const app = await import(join(dir, "generated.ts"));
        await verifyDbTriggers(app, db);

        // Two-tenant SECURITY INVOKER + SET search_path = '' isolation verification under non-superuser roles
        await db.unsafe(`CREATE ROLE ${writerRole} NOLOGIN`);
        await db.unsafe(`CREATE ROLE ${restrictedRole} NOLOGIN`);
        await db.unsafe(`GRANT USAGE ON SCHEMA ${schema}, ${schemaB} TO ${writerRole}, ${restrictedRole}`);
        await db.unsafe(`GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA ${schema} TO ${writerRole}`);
        await db.unsafe(`GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA ${schemaB} TO ${writerRole}`);
        await db.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema}, ${schemaB} TO ${writerRole}`);
        await db.unsafe(
          `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema}, ${schemaB} TO ${writerRole}, ${restrictedRole}`,
        );
        await db.unsafe(`GRANT SELECT, UPDATE ON ${schema}."equipment" TO ${restrictedRole}`);
        await db.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${restrictedRole}`);

        const eq = await app.store(db, { kind: "system", reason: "seed" }).collection("equipment").insert({
          name: "Lens",
          stock: 20,
        });

        // Writer role updates tenant A with search_path listing schemaB first to prove TG_TABLE_SCHEMA routes
        // strictly to tenant A's stock_ledger and never leaks into tenant B's identical table.
        await db.begin(async (tx: any) => {
          await tx.unsafe(`SET LOCAL ROLE ${writerRole}`);
          await tx.unsafe(`SET LOCAL search_path TO ${schemaB}, ${schema}`);
          await tx.unsafe(`UPDATE ${schema}."equipment" SET "stock" = 18, "version" = "version" + 1 WHERE "id" = $1`, [
            eq.id,
          ]);
        });
        const ledger = (
          await app
            .store(db, { kind: "system", reason: "verify" })
            .collection("stock_ledger")
            .find({ where: { equipmentid: eq.id } })
        ).rows;
        expect(ledger.length).toBe(1);
        expect(Number(ledger[0].prevstock)).toBe(20);
        expect(Number(ledger[0].nextstock)).toBe(18);
        expect(Number(ledger[0].delta)).toBe(-2);
        const ledgerB = await db.unsafe(`SELECT count(*)::int AS n FROM ${schemaB}."stock_ledger"`);
        expect(Number(ledgerB[0].n)).toBe(0);

        // Restricted role without INSERT on stock_ledger is refused with 42501 (SECURITY INVOKER) and rolls back
        let permError: any;
        try {
          await db.begin(async (tx: any) => {
            await tx.unsafe(`SET LOCAL ROLE ${restrictedRole}`);
            await tx.unsafe(`SET LOCAL search_path TO ${schema}`);
            await tx.unsafe(`UPDATE "equipment" SET "stock" = 12, "version" = "version" + 1 WHERE "id" = $1`, [eq.id]);
          });
        } catch (err) {
          permError = err;
        }
        expect(permError?.errno ?? permError?.code).toBe("42501");
        const eqAfter = await app
          .store(db, { kind: "system", reason: "verify" })
          .collection("equipment")
          .findById(eq.id);
        expect(Number(eqAfter.stock)).toBe(18);
      } finally {
        await rm(dir, { recursive: true, force: true });
        await db.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
        await db.unsafe(`DROP SCHEMA IF EXISTS ${schemaB} CASCADE`).catch(() => {});
        await db.unsafe(`DROP ROLE IF EXISTS ${writerRole}`).catch(() => {});
        await db.unsafe(`DROP ROLE IF EXISTS ${restrictedRole}`).catch(() => {});
        if (target === "bun-postgres") await db.close();
        else await db.end();
      }
    },
    30000,
  );
}

(process.env.MANTLE_NEXT_REST_D1 ? test : test.skip)(
  "local D1: transitionChecks and database-event Triggers enforce invariants and append ledger/outbox rows",
  async () => {
    const { unstable_splitSqlQuery } = await import("wrangler");
    const files = await generateOrThrow("cloudflare-d1", sources);
    const dir = await mkdtemp(resolve(import.meta.dir, "apps/.db-triggers-d1-"));
    try {
      await writeGenerated(dir, files);
      expect(
        await verifyOnLocalD1(
          dir,
          `import * as app from './generated.ts';import {verifyDbTriggers} from ${JSON.stringify(resolve(import.meta.dir, "db-triggers-scenarios.ts"))};
export default{async fetch(request:Request,env:{DB:any}){if(new URL(request.url).pathname==='/health')return new Response('ready');try{for(const sql of ${JSON.stringify(unstable_splitSqlQuery(files["schema.sql"]!))})await env.DB.prepare(sql).run();
await verifyDbTriggers(app as any,env.DB);return Response.json({ok:true});}catch(error){return Response.json({error:String(error)},{status:500});}}};`,
          process.env.MANTLE_NEXT_DB_TRIGGERS_D1_PORT ?? "8994",
        ),
      ).toEqual({ ok: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  90000,
);
