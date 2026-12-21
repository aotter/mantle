import { fixtureCaller } from "./apps/fixtures.js";
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { generateOrThrow, writeGenerated } from "./apps/link.js";
import { verifyOnLocalD1 } from "./apps/local-d1.js";

// #2317: mantle.near() generates on every native target, and on SQLite it finds the rows within the radius through
// the R*Tree box and the exact distance, and orders by mantle.distance().
const manifest = `apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: {name: places}
spec:
  title: Places
  lifecycle: operational
  schema:
    type: object
    required: [name]
    properties:
      name: {type: string}
      spot: {type: [object, "null"], format: geo}
---
apiVersion: cms.mantle.aotter.net/v2
kind: View
metadata: {name: nearby}
spec:
  surface: internal
  input:
    type: object
    required: [lat, lng]
    additionalProperties: false
    properties: {lat: {type: number}, lng: {type: number}}
  sql: SELECT p.name, mantle.distance(p.spot, input.lat, input.lng) AS meters FROM places p WHERE mantle.near(p.spot, input.lat, input.lng, 2000) ORDER BY mantle.distance(p.spot, input.lat, input.lng) LIMIT 10
`;
const sources = [{ sourceId: "near.yaml", text: manifest }];

for (const target of ["bun-sqlite", "bun-postgres", "cloudflare-d1", "cloudflare-postgres"] as const)
  test(`near() generates for ${target}`, async () => {
    const files = await generateOrThrow(target, sources);
    expect(Object.keys(files).length).toBeGreaterThan(0);
  });

const admin = fixtureCaller({
  kind: "user",
  subject: "near-admin",
  role: "admin",
  admin: true,
  scopes: [],
  credential: "session",
  credentialId: null,
  clientId: null,
});
type Place = (name: string, lat: number | null, lng: number | null) => Promise<unknown>;
/** The same places and questions on each engine: geo fields are written as their two columns (the Store does not write them yet). */
async function expectNear(
  place: Place,
  nearby: (lat: number, lng: number) => Promise<{ name: string; meters: number }[]>,
) {
  // Taipei 101 (25.0340, 121.5645); about 1 km and 1.5 km away; Taipei Main Station, about 5 km; one with no spot
  await place("101", 25.034, 121.5645);
  await place("1km", 25.043, 121.5645);
  await place("1.5km", 25.034, 121.5794);
  await place("station", 25.0478, 121.517);
  await place("nowhere", null, null);
  const rows = await nearby(25.034, 121.5645);
  expect(rows.map(row => row.name)).toEqual(["101", "1km", "1.5km"]);
  expect(Number(rows[1]!.meters)).toBeGreaterThan(950);
  expect(Number(rows[1]!.meters)).toBeLessThan(1050);
  // at a high latitude a degree of longitude is short: the box still holds the circle's points (1.5 km east)
  await place("north", 69.65, 18.96);
  await place("north-east", 69.65, 18.999);
  await place("north-far", 69.65, 19.1);
  expect((await nearby(69.65, 18.96)).map(row => row.name)).toEqual(["north", "north-east"]);
  // across the antimeridian: about 1.1 km apart, on opposite signs of longitude
  await place("west-of-180", 0, 179.995);
  await place("east-of-180", 0, -179.995);
  expect((await nearby(0, 179.995)).map(row => row.name)).toEqual(["west-of-180", "east-of-180"]);
  // from exactly 180: a float32 R*Tree stores -179.99999 a little past -180
  await place("just-east-of-180", 0, -179.99999);
  // (west and east of 180 tie at about 556 m, so compare as a set)
  expect((await nearby(0, 180)).map(row => row.name).sort()).toEqual([
    "east-of-180",
    "just-east-of-180",
    "west-of-180",
  ]);
}

test("near() finds the places within its radius on SQLite, nearest first", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mantle-near-")),
    db = new Database(":memory:");
  try {
    const files = await generateOrThrow("bun-sqlite", sources);
    await writeGenerated(dir, files);
    db.exec(files["schema.sql"]!);
    const app = await import(join(dir, "generated.ts"));
    let n = 0;
    await expectNear(
      async (name, lat, lng) =>
        db
          .query("INSERT INTO places (id, created_at, name, spot_lat, spot_lng) VALUES (?, 0, ?, ?, ?)")
          .run(`p${++n}`, name, lat, lng),
      (lat, lng) => app.view_nearby(db, admin, { lat, lng }),
    );
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

(process.env.MANTLE_NEXT_BUN_PG_URL ? test : test.skip)(
  "near() finds the places within its radius on PostgreSQL",
  async () => {
    const dir = await mkdtemp(join(import.meta.dir, "apps/.near-pg-")),
      db = new SQL(process.env.MANTLE_NEXT_BUN_PG_URL!, { max: 1 }),
      namespace = "near_" + crypto.randomUUID().replaceAll("-", "");
    try {
      const files = await generateOrThrow("bun-postgres", sources);
      await writeGenerated(dir, files);
      await db.unsafe(`CREATE SCHEMA ${namespace}`);
      await db.unsafe(`SET search_path TO ${namespace}`);
      await db.unsafe(files["schema.sql"]!);
      const app = await import(join(dir, "generated.ts"));
      let n = 0;
      await expectNear(
        (name, lat, lng) =>
          db.unsafe("INSERT INTO places (id, created_at, name, spot_lat, spot_lng) VALUES ($1, now(), $2, $3, $4)", [
            `p${++n}`,
            name,
            lat,
            lng,
          ]),
        (lat, lng) => app.view_nearby(db, admin, { lat, lng }),
      );
    } finally {
      await db.unsafe(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

(process.env.MANTLE_NEXT_REST_D1 ? test : test.skip)(
  "near() finds the places within its radius on local D1 (R*Tree and math functions)",
  async () => {
    const { unstable_splitSqlQuery } = await import("wrangler");
    const files = await generateOrThrow("cloudflare-d1", sources);
    const dir = await mkdtemp(resolve(import.meta.dir, "apps/.near-d1-"));
    try {
      await writeGenerated(dir, files);
      const places = [
        ["101", 25.034, 121.5645],
        ["1km", 25.043, 121.5645],
        ["1.5km", 25.034, 121.5794],
        ["station", 25.0478, 121.517],
        ["nowhere", null, null],
        ["north", 69.65, 18.96],
        ["north-east", 69.65, 18.999],
        ["north-far", 69.65, 19.1],
        ["west-of-180", 0, 179.995],
        ["east-of-180", 0, -179.995],
        ["just-east-of-180", 0, -179.99999],
      ];
      expect(
        await verifyOnLocalD1(
          dir,
          `import * as app from './generated.ts';
const admin=${JSON.stringify(admin)};
export default{async fetch(request:Request,env:{DB:any}){if(new URL(request.url).pathname==='/health')return new Response('ready');try{for(const sql of ${JSON.stringify(unstable_splitSqlQuery(files["schema.sql"]!))})await env.DB.prepare(sql).run();
let n=0;for(const [name,lat,lng] of ${JSON.stringify(places)})await env.DB.prepare("INSERT INTO places (id, created_at, name, spot_lat, spot_lng) VALUES (?, 0, ?, ?, ?)").bind("p"+(++n),name,lat,lng).run();
const names=async(lat:number,lng:number)=>(await (app as any).view_nearby(env.DB,admin,{lat,lng})).map((row:any)=>row.name);
return Response.json({taipei:await names(25.034,121.5645),north:await names(69.65,18.96),antimeridian:await names(0,179.995),edge:(await names(0,180)).sort()});}catch(error){return Response.json({error:String(error)},{status:500});}}};`,
          process.env.MANTLE_NEXT_NEAR_D1_PORT ?? "8996",
        ),
      ).toEqual({
        taipei: ["101", "1km", "1.5km"],
        north: ["north", "north-east"],
        antimeridian: ["west-of-180", "just-east-of-180", "east-of-180"],
        edge: ["east-of-180", "just-east-of-180", "west-of-180"],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  90000,
);
