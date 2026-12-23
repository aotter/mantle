import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { verifyOnLocalD1 } from "../../../mantle/tests/apps/local-d1.js";
import { generateAdmin, writeAdminFixture } from "./generated-fixture.js";
import { verifyWriteContract, writeContractManifest } from "./write-contract-scenarios.js";

const apps = resolve(import.meta.dir, "../../../mantle/tests/apps"),
  result = { ok: true, checks: 44 };
for (const target of ["bun-sqlite", "bun-postgres", "cloudflare-postgres"] as const) {
  const url = process.env.MANTLE_NEXT_BUN_PG_URL,
    sqlite = target === "bun-sqlite";
  (sqlite || url ? test : test.skip)(
    `${target}: Admin, singleton MCP and Store refuse and store alike`,
    async () => {
      const files = await generateAdmin(target, writeContractManifest),
        dir = await mkdtemp(join(apps, ".admin-contract-")),
        namespace = "admin_contract_" + crypto.randomUUID().replaceAll("-", "");
      const db: any = sqlite
        ? new Database(":memory:")
        : target === "bun-postgres"
          ? new SQL(url!, { max: 1 })
          : (await import("../../../mantle/node_modules/postgres")).default(url!, { max: 1, onnotice: () => {} });
      const exec = async (sql: string) => (sqlite ? db.exec(sql) : db.unsafe(sql));
      try {
        await writeAdminFixture(dir, files);
        if (!sqlite) {
          await exec(`CREATE SCHEMA ${namespace}`);
          await exec(`SET search_path TO ${namespace}`);
        }
        await exec(files["schema.sql"]!);
        const { adminBindings } = await import(join(dir, "admin-bindings.ts")),
          { store } = await import(join(dir, "generated.ts"));
        expect(await verifyWriteContract(adminBindings(), store, db, exec)).toEqual(result);
      } finally {
        if (!sqlite) {
          await exec(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
          await (target === "bun-postgres" ? db.close() : db.end());
        } else db.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
    30000,
  );
}
(process.env.MANTLE_ADMIN_LOCAL_D1 ? test : test.skip)(
  "cloudflare-d1: Admin, singleton MCP and Store refuse and store alike on actual local D1",
  async () => {
    const files = await generateAdmin("cloudflare-d1", writeContractManifest),
      dir = await mkdtemp(join(apps, ".admin-contract-d1-"));
    try {
      await writeAdminFixture(dir, files);
      const { unstable_splitSqlQuery } = await import("../../../mantle/node_modules/wrangler");
      const worker = `import {adminBindings} from './admin-bindings.js';import {store} from './generated.js';import {verifyWriteContract} from ${JSON.stringify(join(import.meta.dir, "write-contract-scenarios.ts"))};
export default{async fetch(request,env){if(new URL(request.url).pathname==='/health')return new Response('ready');const exec=sql=>env.DB.prepare(sql).run();try{
 for(const sql of ${JSON.stringify(unstable_splitSqlQuery(files["schema.sql"]!))})await exec(sql);
 return Response.json(await verifyWriteContract(adminBindings(),store,env.DB,exec));}catch(error){return Response.json({error:String(error.stack??error)});}}};`;
      expect(await verifyOnLocalD1(dir, worker, process.env.MANTLE_ADMIN_CONTRACT_D1_PORT ?? "9127")).toEqual(result);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  90000,
);
