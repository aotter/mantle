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
// The routes that dispatch to a named variant; every other route answers with a null variant.
const perName = new Set([
  "admin:GET /views/:name",
  "admin:GET /views/:name/export",
  "admin:POST /operations/:name",
  "admin:POST /webmcp/:tool",
]);

test("matchTarget and matchVariant resolve what the Admin router resolves, for every Admin route of the example apps", async () => {
  const { generateFromSources } = await import("../../../mantle/src/infrastructure/generate.js");
  const counts: Record<string, number> = {},
    dispatches: Record<string, number> = {};
  for (const [name, sources] of await apps()) {
    const { target, describe } = await describeOf(name, sources);
    const generated = await generateFromSources({ target, admin: true, sources: { sources } });
    if (!generated.ok) throw Error(name + JSON.stringify(generated.diagnostics));
    const dir = await mkdtemp(resolve(import.meta.dir, "../.match-"));
    try {
      await writeAdminFixture(dir, generated.files);
      const bindings = (await import(resolve(dir, "admin-bindings.ts"))).adminBindings({ handlers: {} });
      const tools = generated.files["mcp.ts"] ? (await import(resolve(dir, "mcp.ts"))).tools : [];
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
          ...webmcpRoutes(bindings.metadata.webmcp, tools, {} as never),
        ],
      };
      const user = Object.fromEntries(Object.keys(describe.access).map(field => [field, { all: true }]));
      const probe = prober(
        admin(bindings.metadata, bindings.views, bindings.operations, options as never) as never,
        events,
        mantleProps({ user: { id: "person", role: "admin", ...user }, target: "probe", targetHash: "probe" }),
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
      const named = describe.targets.filter(t => perName.has(t._meta.id)),
        consts = named.flatMap(t =>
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
          // The optional media tools describe lists on `/webmcp/:tool` are not mounted here.
          if (response?.status === 404 && found?.variant?.id.startsWith("admin:tool:")) continue;
          const routed = asked.length ? `${asked[0]!.kind}:${asked[0]!.name}` : null;
          expect(found?.target ?? null).toBe(matchTarget(describe, sent));
          expect([route._meta.id, value, found?.variant?.id ?? null]).toEqual([route._meta.id, value, routed]);
          if (routed) {
            dispatched++;
            seen.add(route._meta.id + " " + routed);
          }
        }
        // Each listed variant, media tools aside, is one the router dispatches to.
        for (const variant of route._meta.variants)
          if (!variant.id.startsWith("admin:tool:")) expect(seen).toContain(route._meta.id + " " + variant.id);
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
