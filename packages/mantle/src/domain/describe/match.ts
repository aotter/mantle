import { ADMIN_API_BASE, canonicalPath, routeOrder, routePath, routeSource } from "../../kernel/route-pattern.js";
import { adminRoutes } from "./targets.js";

/** A request as a gateway sees it: a REST or Admin method and URL pathname, or an MCP `tools/call` tool name and optional endpoint path. */
export type TargetRequest =
  | { readonly surface: "rest" | "admin"; readonly method: string; readonly path: string }
  | { readonly surface: "mcp"; readonly tool: string; readonly path?: string };
interface MatchMeta {
  readonly id: string;
  readonly triggers?: readonly { readonly source: { readonly kind: string; readonly surface?: string } }[];
  readonly surfaces?: readonly string[];
  readonly variants?: readonly { readonly id: string }[];
}
interface MatchDescription<Meta extends MatchMeta> {
  readonly targets: readonly {
    readonly name?: string;
    /** An Admin route's `anyOf`: the const each of its variants answers to, in `_meta.variants` order. */
    readonly inputSchema?: unknown;
    readonly _meta: Meta;
  }[];
}
interface Table<Meta extends MatchMeta> {
  rest: { method: string; pattern: RegExp; view: boolean; meta: Meta }[];
  // A per-name route's variants by the path segment the router dispatches on.
  admin: { method: string; pattern: RegExp; meta: Meta; variants: Map<unknown, { readonly id: string }> }[];
  tools: { name: string; endpoints: string[]; meta: Meta }[];
}

const tables = new WeakMap<object, Table<MatchMeta>>();
const route = /^(rest|admin):([A-Z]+) (\/.*)$/;
// Fetch upper-cases these methods and keeps any other spelling; the routers compare the result exactly.
const normalized = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"]);
// The Admin routes that dispatch on their one path segment to exactly the variants describe lists. The optional
// `/developer/views/:name` lists every View conservatively and is left out.
const perName = new Set([
  "admin:GET /views/:name",
  "admin:GET /views/:name/export",
  "admin:POST /operations/:name",
  "admin:POST /webmcp/:tool",
]);

function compile<Meta extends MatchMeta>(describe: MatchDescription<Meta>): Table<Meta> {
  const table: Table<Meta> = { rest: [], admin: [], tools: [] };
  for (const { name, inputSchema, _meta: meta } of describe.targets) {
    const [, surface, method, template] = route.exec(meta.id) ?? [];
    if (surface === "rest") {
      // Only a View's generated route answers HEAD; a GET View Trigger's route answers GET only (ADR-0047).
      const variant = meta.variants?.[0]?.id;
      table.rest.push({
        method: method!,
        pattern: new RegExp(routeSource(routePath(template!)).source),
        view: variant?.startsWith("view:") === true && meta.id === `rest:GET /api/views/${variant.slice(5)}`,
        meta,
      });
    } else if (surface === "admin") {
      const { source, keys } = routeSource(routePath(template!), ADMIN_API_BASE),
        anyOf = (inputSchema as { anyOf?: unknown } | undefined)?.anyOf,
        variants = new Map<unknown, { readonly id: string }>();
      if (perName.has(meta.id) && Array.isArray(anyOf))
        anyOf.forEach((option, i) => {
          const variant = meta.variants?.[i],
            value = option?.properties?.[keys[0]!]?.const;
          // A declared View or Procedure comes first and keeps its name: a media tool of the same name is refused at
          // generation when media is mounted, and not routed otherwise. A media tool runs as the Procedure named after
          // it, the target the router asks `authorize`.
          if (variant && value !== undefined && !variants.has(value))
            variants.set(
              value,
              variant.id.startsWith("admin:tool:") ? { id: "procedure:" + variant.id.slice(11) } : variant,
            );
        });
      table.admin.push({ method: method!, pattern: new RegExp(source), meta, variants });
    } else if (name !== undefined && meta.surfaces) {
      // The generated MCP tools: Views on their own surface, Procedures on their `mcp` Trigger surfaces (publishing on admin), media tools on admin.
      const s = meta.surfaces,
        endpoints = meta.id.startsWith("admin:tool:")
          ? ["admin"]
          : meta.id.startsWith("view:")
            ? s.includes("public")
              ? ["public"]
              : s.includes("internal")
                ? []
                : ["admin"]
            : meta.id.startsWith("procedure:")
              ? meta.triggers && !meta.id.includes(".")
                ? meta.triggers.flatMap(({ source }) =>
                    source.kind === "mcp" && source.surface ? [source.surface] : [],
                  )
                : s.filter(x => x === "public" || x === "admin")
              : [];
      if (endpoints.length) table.tools.push({ name, endpoints, meta });
    }
  }
  // The routers' own order: generated REST precedence, and Admin's declared route order.
  const order = (id: string) => adminRoutes.indexOf(id.slice(6) as (typeof adminRoutes)[number]) >>> 0;
  const path = (id: string) => routePath(id.slice(id.indexOf(" ") + 1));
  table.rest.sort((a, b) => routeOrder(path(a.meta.id), path(b.meta.id)));
  table.admin.sort((a, b) => order(a.meta.id) - order(b.meta.id));
  return table;
}

/**
 * The access target a generated router resolves for a request, from `mantle describe` JSON alone: no application, database
 * or network. REST and Admin take the URL pathname (Admin's under `/admin/api`) and follow the routers' path, method and
 * precedence rules; MCP takes the `tools/call` name and, optionally, the `/mcp` or `/mcp/admin` path. Unserved is null.
 */
export function matchTarget<Meta extends MatchMeta>(
  describe: MatchDescription<Meta>,
  request: TargetRequest,
): Meta | null {
  return matchVariant(describe, request)?.target ?? null;
}

/**
 * `matchTarget`'s target (the same object), and the named variant of it the Admin router dispatches the request to: on
 * `/views/:name`, `/views/:name/export`, `/operations/:name` and `/webmcp/:tool`, the `_meta.variants` entry whose
 * `anyOf` const equals the path segment, so its `id` is the canonical target id (`view:<name>`, `procedure:<name>`; a
 * media tool's `procedure:<tool>`, as the router asks `authorize`), never the const. Other routes, MCP, and a name no
 * variant answers to have a null variant: the gateway then decides on `target` alone.
 *
 * Application seam: applications depend on this. Do not remove or narrow it because Core has no internal use (CONTRIBUTING.md, "Application seams").
 */
export function matchVariant<Meta extends MatchMeta>(
  describe: MatchDescription<Meta>,
  request: TargetRequest,
): { target: Meta; variant: { readonly id: string } | null } | null {
  // The table holds the original metadata objects from this description.
  let table = tables.get(describe) as Table<Meta> | undefined;
  if (!table) tables.set(describe, (table = compile(describe)));
  if (request.surface === "mcp") {
    const path = request.path?.replace(/\/+$/, ""),
      endpoint = path === undefined ? undefined : path === "/mcp" ? "public" : path === "/mcp/admin" ? "admin" : null;
    const tools = table.tools.filter(
      t => t.name === request.tool && (endpoint === undefined || t.endpoints.includes(endpoint!)),
    );
    return endpoint !== null && tools.length && tools.every(t => t.meta.id === tools[0]!.meta.id)
      ? { target: tools[0]!.meta, variant: null }
      : null;
  }
  const method = normalized.has(request.method.toUpperCase()) ? request.method.toUpperCase() : request.method,
    path = canonicalPath(request.path);
  if (path === undefined) return null;
  if (request.surface === "admin") {
    if (request.path !== ADMIN_API_BASE && !request.path.startsWith(ADMIN_API_BASE + "/")) return null;
    for (const r of table.admin) {
      const captured = r.method === method && r.pattern.exec(path);
      // The canonical path has decoded and re-encoded the segment already, and no name needs an escape.
      if (captured) return { target: r.meta, variant: r.variants.get(captured[1]) ?? null };
    }
    return null;
  }
  // HEAD is served by a View's generated GET route only.
  const target = table.rest.find(
    r => r.pattern.test(path) && (r.method === method || (method === "HEAD" && r.method === "GET" && r.view)),
  )?.meta;
  return target ? { target, variant: null } : null;
}
