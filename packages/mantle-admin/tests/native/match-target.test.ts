/**
 * describe's matchTarget and matchVariant against the Admin router: every Admin route of the example apps resolves to the
 * same target, and every per-name route to the variant the router dispatches.
 */
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { matchTarget, matchVariant } from "@aotter/mantle/describe";
import { admin } from "../../src/server/index.js";
import { entries } from "../../src/server/entries.js";
import { siteRoutes } from "../../src/server/site.js";
import { webmcpRoutes } from "../../src/server/webmcp.js";
import { writeAdminFixture } from "./generated-fixture.js";
import { mantleProps } from "../../../mantle/tests/gateway-fixture.js";
import {
  apps,
  describeOf,
  fill,
  literalsOf,
  overlaps,
  prober,
  variants,
} from "../../../mantle/tests/match-target-fixture.js";

// Optional mounts describe lists conservatively; an app without them serves nothing there.
const optional = new Set([
  "admin:GET /developer/views/:name",
  "admin:GET /developer-console",
  "admin:GET /collections/:name/statistics",
]);
const manifest = (kind: string, name: string, spec: object) =>
  JSON.stringify({ apiVersion: "cms.mantle.aotter.net/v2", kind, metadata: { name }, spec });
const notes = manifest("Schema", "notes", {
  title: "Notes",
  lifecycle: "operational",
  schema: { type: "object", properties: { title: { type: "string" } } },
});
// Media tools on `/webmcp/:tool`: mounted with site media, and a declared admin tool whose name describe's conservative
// media variants also list while media is not mounted.
const site = { media: { purposes: [{ name: "cover", required: ["png"], maxBytes: { "image/png": 100 } }] } };
const extra: [string, { sourceId: string; text: string }[]][] = [
  [
    "media",
    [
      {
        sourceId: "media.yaml",
        text: [
          notes,
          manifest("View", "notes", { surface: "admin", sql: "SELECT id, title FROM notes ORDER BY id" }),
        ].join("\n---\n"),
      },
    ],
  ],
  [
    "media-collision",
    [
      {
        sourceId: "collision.yaml",
        text: [
          notes,
          manifest("Procedure", "upload-media", {
            input: { type: "object" },
            output: { type: "object" },
            handler: { ref: "app.upload" },
          }),
          manifest("Trigger", "upload-media-mcp", {
            source: { kind: "mcp", surface: "admin" },
            target: { procedure: "upload-media" },
          }),
        ].join("\n---\n"),
      },
    ],
  ],
];

test("matchTarget and matchVariant resolve what the Admin router resolves, for every Admin route of the example apps", async () => {
  const { generateFromSources } = await import("../../../mantle/src/infrastructure/generate.js");
  const counts: Record<string, number> = {},
    dispatches: Record<string, number> = {};
  for (const [name, sources] of [...(await apps()), ...extra]) {
    const { target, describe } = await describeOf(name, sources);
    const generated = await generateFromSources({
      target,
      admin: true,
      sources: { sources },
      ...(name === "media" ? { site } : {}),
    });
    if (!generated.ok) throw Error(name + JSON.stringify(generated.diagnostics));
    const dir = await mkdtemp(resolve(import.meta.dir, "../.match-"));
    try {
      await writeAdminFixture(dir, generated.files);
      const bindings = (await import(resolve(dir, "admin-bindings.ts"))).adminBindings({ handlers: {} });
      const tools = generated.files["mcp.ts"] ? (await import(resolve(dir, "mcp.ts"))).tools : [];
      // A host mounts the media tools on `/webmcp/:tool` by listing them with the generated tools.
      const media: { name: string }[] = generated.files["mcp-media.ts"]
        ? (await import(resolve(dir, "mcp-media.ts"))).mediaTools(() => {
            throw Error("No storage");
          })
        : [];
      const catalogue = { ...bindings.metadata.webmcp, tools: [...bindings.metadata.webmcp.tools, ...media] };
      const events: { target: string; reason?: string }[] = [];
      const options = {
        gateway: { tenant: "example" },
        onAccess: (event: any) => {
          events.push(event);
        },
        db: () => {
          throw Error("No database");
        },
        handlers: {},
        developerViews: bindings.developerViews,
        routes: [
          ...entries(bindings.schemas, bindings.adapter),
          ...siteRoutes({}),
          ...webmcpRoutes(catalogue, [...tools, ...media], {} as never),
        ],
      };
      const user = Object.fromEntries(Object.keys(describe.access).map(field => [field, { all: true }]));
      const probe = prober(
        admin(bindings.metadata, bindings.views, bindings.operations, options as never) as never,
        events,
        mantleProps({ user: { id: "person", role: "admin", ...user }, target: "probe", targetHash: "probe" }),
      );
      // The routes that dispatch to a named variant, from describe: an `anyOf` names them, and the optional developer
      // route lists every View conservatively. Every other route answers with a null variant.
      const perName = new Set(
        describe.targets
          .filter(t => /^admin:[A-Z]+ /.test(t._meta.id) && t.inputSchema.anyOf)
          .map(t => t._meta.id)
          .filter(id => id !== "admin:GET /developer/views/:name"),
      );
      const ids = describe.targets.map(t => t._meta.id).filter(id => /^admin:[A-Z]+ /.test(id)),
        literals = literalsOf(describe, "admin:");
      let served = 0;
      const unmounted = new Set<string>();
      for (const id of ids) {
        const [method, template] = id.slice(6).split(" ") as [string, string];
        const resolved = await probe(
          new Request("https://app.test/admin/api" + fill(template), {
            method,
            body: method === "GET" ? undefined : "{}",
          }),
        );
        if (resolved === null && optional.has(id)) {
          unmounted.add(id);
          continue;
        }
        expect([id, resolved]).toEqual([id, id]);
        served++;
        const verbs = [method, method.toLowerCase(), "HEAD", "PUT", "DELETE", "OPTIONS"];
        for (const [path, sent] of [
          ...[
            ...variants(template).map(path => "/admin/api" + path),
            fill(template),
            "/admin/%61pi" + fill(template),
            "/admin/api/" + fill(template),
          ].map(path => [path, verbs] as const),
          ...overlaps(template, literals).map(path => ["/admin/api" + path, [method]] as const),
        ])
          for (const verb of sent) {
            const request = new Request("https://app.test" + path, {
              method: verb,
              body: ["GET", "HEAD"].includes(verb.toUpperCase()) ? undefined : "{}",
            });
            const sent = { surface: "admin", method: request.method, path: new URL(request.url).pathname } as const;
            const routed = await probe(request),
              target = matchTarget(describe, sent),
              matched = target?.id ?? null,
              both = matchVariant(describe, sent);
            // The same metadata object; only a per-name route names a variant.
            expect(both?.target ?? null).toBe(target);
            if (!perName.has(matched ?? "")) expect(both?.variant ?? null).toBeNull();
            if (routed === null && matched !== null && unmounted.has(matched)) continue;
            // Admin's mount refuses an encoded separator before routing, so no target is selected for it.
            expect([id, path, verb, /%2f/i.test(path) ? null : matched]).toEqual([id, path, verb, routed]);
          }
      }
      for (const path of [
        "/admin/api",
        "/admin/api/",
        "/admin/api/missing",
        "/admin/apix/me",
        "/admin/me",
        "/admin/api/entries/a/b/c",
      ])
        expect(matchTarget(describe, { surface: "admin", method: "GET", path }) ?? null).toBe(
          (await probe(new Request("https://app.test" + path))) as null,
        );
      // Per-name routes: the router's dispatch is the target it asks `authorize` about, pinned to the generic route.
      const asked: { kind: string; name: string }[] = [];
      const dispatcher = admin(bindings.metadata, bindings.views, bindings.operations, {
        ...options,
        authorize: (target: { kind: string; name: string }) => {
          asked.push(target);
          return false;
        },
      } as never) as (request: Request, env: unknown, ctx: unknown) => Promise<Response | undefined>;
      // Explicit user-field values: a restrict is not lifted by `{ all: true }`, and the tool's check refuses it first.
      const fields = Object.fromEntries(
        Object.entries(describe.access).map(([field, spec]) => {
          const value = spec.enum?.[0] ?? (spec.type === "number" ? 1 : "x");
          return [field, spec.multiple ? [value] : value];
        }),
      );
      // Every name an Admin route lists, so a name of another route kind or of developer Views is sent too.
      const named = describe.targets.filter(t => perName.has(t._meta.id)),
        consts = describe.targets
          .filter(t => t._meta.id.startsWith("admin:"))
          .flatMap(t =>
            (t.inputSchema.anyOf ?? []).flatMap(o => Object.values(o.properties ?? {}).map(p => String(p.const))),
          ),
        names = [
          ...new Set([
            ...consts,
            ...consts.map(n => `%${n.charCodeAt(0).toString(16)}${n.slice(1)}`),
            ...consts.map(n => encodeURIComponent(n + " ")),
            "missing",
            "constructor",
            "%2E",
            "a%20b",
          ]),
        ];
      // A media tool runs as the Procedure named after it.
      const asProcedure = (id: string) => (id.startsWith("admin:tool:") ? "procedure:" + id.slice(11) : id);
      const mediaIds = new Set(
        describe.targets.filter(t => t._meta.id.startsWith("admin:tool:")).map(t => asProcedure(t._meta.id)),
      );
      let dispatched = 0;
      const seen = new Set<string>();
      for (const route of named) {
        const [method, template] = route._meta.id.slice(6).split(" ") as [string, string];
        for (const value of names) {
          const request = new Request("https://app.test/admin/api" + fill(template, value), {
            method,
            body: method === "GET" ? undefined : "{}",
          });
          asked.length = 0;
          const response = await dispatcher(
            request,
            {},
            {
              props: {
                mantle: mantleProps({
                  user: { id: "person", role: "admin", ...fields },
                  target: route._meta.id,
                  targetHash: route._meta.targetHash,
                }),
              },
            },
          );
          const sent = { surface: "admin", method, path: new URL(request.url).pathname } as const,
            found = matchVariant(describe, sent);
          // Describe lists the optional media tools on `/webmcp/:tool`; only the media app mounts them.
          if (!media.length && response?.status === 404 && mediaIds.has(found?.variant?.id ?? "")) continue;
          const routed = asked.length ? `${asked[0]!.kind}:${asked[0]!.name}` : null;
          expect(found?.target ?? null).toBe(matchTarget(describe, sent));
          expect([route._meta.id, value, found?.variant?.id ?? null]).toEqual([route._meta.id, value, routed]);
          if (routed) {
            dispatched++;
            seen.add(route._meta.id + " " + routed);
          }
        }
        // Each listed variant is one the router dispatches to; media tools only where they are mounted.
        for (const variant of route._meta.variants)
          if (media.length || !variant.id.startsWith("admin:tool:"))
            expect(seen).toContain(route._meta.id + " " + asProcedure(variant.id));
      }
      counts[name] = served;
      dispatches[name] = dispatched;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  expect(Object.values(counts).every(n => n >= 30)).toBe(true);
  expect(Object.values(dispatches).some(n => n > 0)).toBe(true);
  console.log(JSON.stringify({ counts, dispatches }));
}, 180_000);
