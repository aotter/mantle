import type { AppDescription } from "../domain/describe/index.js";
/** Emit the selected MCP boundary; the official transport loads on its first request. */
import {
  mcpToolNameSegment,
  singletonTools,
  procedureAnnotations,
  procedureOutputSchema,
  toolTitle,
  viewAnnotations,
  type RuntimePlan,
  type PlanLowered,
  type LoweredStatement,
} from "../build/compiler.js";
import type { Target } from "../domain/model.js";
import { emitMcpMedia } from "./mcp-media.js";
import type { mediaPolicies } from "./site.js";
import { advertised, emitValidation } from "./validation.js";
import { databaseImport, literal, q } from "../domain/entry.js";
import { authLines, conversions, requiredScopes } from "../domain/input.js";
import {
  mediaDefinitions,
  publishingAnnotations,
  publishingInput,
  publishingTransitions,
} from "../domain/generated-tools.js";
import { versioned } from "./tool-version.js";
import { boundaryPage, outputConversions } from "../domain/columns.js";
export function emitMcp(
  plan: RuntimePlan,
  lowered: PlanLowered,
  target: Target,
  description: AppDescription,
  refuse: (path: string, message: string) => void,
  policies?: ReturnType<typeof mediaPolicies>,
  admin = false,
): Record<string, string> {
  // Always emitted, an empty `tools` table included: an app shell imports this module statically.
  const media = !!policies;
  const reads: { name: string; surface: string }[] = [];
  const imports: string[] = plan.access ? ['import { userBinds } from "@aotter/mantle/internal/user-fields";'] : [],
    tools: { fields: string[]; schema: string }[] = [];
  // A version hashes the listed definition as for every tool; `_meta` (here `openai/fileParams`) is not part of it.
  const mediaTools = policies
    ? mediaDefinitions(policies).map(({ action, ...tool }) => {
        const { meta, ...listed } = tool as typeof tool & { meta?: Record<string, unknown> };
        return { action, ...versioned({ ...listed, title: toolTitle(tool.name) }), ...(meta ? { meta } : {}) };
      })
    : [];
  const files: Record<string, string> = policies ? emitMcpMedia(mediaTools, refuse) : {};
  let hasRef = false,
    hasWire = false;
  const names = new Set<string>(mediaTools.map(tool => "admin:" + tool.name));

  const guard = (
    requires: RuntimePlan["views"][string]["requires"],
    path: string,
    binds: LoweredStatement["binds"] = [],
    trustedOnly = false,
  ) => {
    const lines = authLines(requires, path, binds, !target.endsWith("postgres"), trustedOnly);
    return lines.length ? `, check: (caller) => {${lines.join("")}}` : "";
  };
  const refs = Object.values(plan.procedures).some(p => "ref" in p.handler);
  if (
    Object.values(plan.procedures).some(p => p.trustedOnly) ||
    [...Object.values(plan.views), ...Object.values(plan.procedures)].some(p => p.requires?.auth?.all.length) ||
    Object.values(plan.schemas).some(s => s.publishing)
  )
    imports.push('import { deny, isAdmin, isUser } from "@aotter/mantle/contracts";');
  const add = (
    name: string,
    kind: "views" | "procedures",
    surface: string,
    operation: Pick<RuntimePlan["views"][string], "input" | "title" | "description" | "requires"> & {
      mcp?: RuntimePlan["procedures"][string]["mcp"];
    } = kind === "views" ? plan.views[name]! : plan.procedures[name]!,
    tool = mcpToolNameSegment(name),
  ) => {
    if (kind === "views") reads.push({ name: tool, surface });
    const ref = kind === "procedures" && !!plan.procedures[name] && "ref" in plan.procedures[name]!.handler;
    hasRef ||= ref;
    const statements =
      kind === "views"
        ? [lowered.views[name]?.public ?? lowered.views[name]?.caller]
        : (lowered.procedures[name]?.caller ?? []);
    const binds = statements.flatMap(statement => statement?.binds ?? []);
    const index = tools.length,
      file = encodeURIComponent(name);
    if (kind === "views")
      imports.push(`import { validate as validate${index} } from "./validation/${kind}/${file}.js";`);
    if (kind === "views") {
      const module = `./${outputConversions(plan, name, target).some(([, type]) => type === "int") ? "paged/wire/views" : "paged/views"}/${file}.js`;
      imports.push(
        `const run${index}: typeof import(${q(module)}).default = async (...args) => (await import(${q(module)})).default(...args);`,
      );
    }
    // The kernel adds a View tool's `limit` and `cursor` paging properties.
    const { inputSchema, description: about } = advertised(
        kind === "views" ? (operation.input ?? { type: "object", additionalProperties: false }) : operation.input,
        operation.description ?? operation.title ?? name,
      ),
      schema = literal(inputSchema);
    if (
      kind === "views" &&
      ("limit" in (operation.input?.properties ?? {}) || "cursor" in (operation.input?.properties ?? {}))
    )
      refuse(`views/${name}`, "MCP View input reserves limit and cursor for paging.");
    if (names.has(surface + ":" + tool)) refuse(`${kind}/${name}`, `MCP tool name ${tool} collides on ${surface}.`);
    names.add(surface + ":" + tool);
    const convert = conversions(operation.input?.properties, binds, target),
      scopes = requiredScopes(operation.requires);
    const procedure = kind === "procedures" ? plan.procedures[name] : undefined;
    const output =
      kind === "procedures"
        ? ref
          ? procedureOutputSchema(procedure!)
          : {
              type: "object",
              properties: { results: { type: "array", items: { type: "array", items: { type: "object" } } } },
              required: ["results"],
            }
        : undefined;
    const annotations =
      kind === "views" ? viewAnnotations : procedure ? procedureAnnotations(procedure) : operation.mcp;
    const wire = kind === "views" ? outputConversions(plan, name, target) : [];
    // Hashed as listed: the kernel adds a View tool's paging properties exactly so.
    const listed = versioned({
      name: tool,
      title: operation.title ?? toolTitle(name),
      description: about,
      inputSchema:
        kind === "views"
          ? {
              ...inputSchema,
              properties: {
                ...inputSchema?.properties,
                limit: { type: "integer", minimum: 1, maximum: 500 },
                cursor: { type: "string" },
              },
            }
          : inputSchema,
      outputSchema: output,
      annotations,
    });
    hasWire ||= wire.length > 0;
    const fields = [
      ...(description.targets.find(t => t._meta.id === `${kind === "views" ? "view" : "procedure"}:${name}`)?._meta
        .readOnly
        ? ["readOnly: true"]
        : []),
      `target: ${q({ kind: kind === "views" ? "view" : "procedure", name })}${guard(operation.requires, `${kind}/${name}`, binds, procedure?.trustedOnly)}`,
      `name: ${q(tool)}`,
      `surface: ${q(surface)}`,
      `title: ${q(listed.title)}`,
      `description: ${q(listed.description)}`,
      "inputSchema",
      ...(output ? [`outputSchema: ${literal(output)}`] : []),
      ...(annotations ? [`annotations: ${q(annotations)}`] : []),
      ...((operation.requires?.auth?.all.length ?? 0) > 0 ? ["closed: true"] : []),
      ...(scopes.length ? [`scopes: ${q(scopes)}`] : []),
      `validate: ${kind === "views" ? `validate${index}` : `async (raw) => (await import("./validation/procedures/${file}.js")).validate(raw)`}`,
      ...(convert ? [`convert: ${convert}`] : []),
      ...(kind === "views"
        ? [`path: ${q(`views/${name}`)}`, `page: ${boundaryPage(`run${index}`, wire)}`]
        : [
            // A ref handler's `withResult` wrapper reaches the tool result; Store and REST callers get its data.
            `run: ${ref ? `(db, caller, input, handlers) => handlerResults[${q(name)}](db, caller, input, { handlers, store: store(db, caller, { handlers }) })` : `async (db, caller, input) => (await import("./procedures/${file}.js")).default(db, caller, input)`}`,
          ]),
    ];
    tools.push({ fields: [...fields, `version: ${q(listed.version)}`], schema });
  };
  for (const [name, view] of Object.entries(plan.views))
    if (view.surface !== "internal") add(name, "views", view.surface);
  const exposed = new Set<string>();
  for (const trigger of Object.values(plan.triggers))
    if ("procedure" in trigger && trigger.source.kind === "mcp") {
      const key = trigger.source.surface + ":" + trigger.procedure;
      if (!exposed.has(key)) {
        exposed.add(key);
        add(trigger.procedure, "procedures", trigger.source.surface);
      }
    }
  for (const schema of Object.values(plan.schemas))
    if (schema.publishing)
      for (const [verb] of publishingTransitions) {
        const name = `${schema.name}.${verb}`,
          input = publishingInput;
        Object.assign(files, emitValidation({ views: {}, procedures: { [name]: { input } } }, refuse));
        add(
          name,
          "procedures",
          "admin",
          {
            input,
            title: toolTitle(`${verb}_${schema.name}`),
            requires: { auth: { all: ["ctx.admin"] } },
            mcp: publishingAnnotations(verb),
          },
          mcpToolNameSegment(`${verb}_${schema.name}`),
        );
      }
  if (admin)
    for (const [index, s] of Object.values(plan.schemas).entries()) {
      for (const { read, name, input, description: about, annotations } of singletonTools(s)) {
        if (names.has("admin:" + name)) refuse(`schemas/${s.name}`, `MCP tool name ${name} collides on admin.`);
        names.add("admin:" + name);
        if (read) reads.push({ name, surface: "admin" });
        const path = `${s.name}.${read ? "get" : "update"}`;
        // Its own directory: a Procedure may be named `<schema>.get` or `<schema>.update`.
        for (const [file, source] of Object.entries(
          emitValidation({ views: {}, procedures: { [path]: { input } } }, refuse),
        ))
          files[file.replace("validation/procedures/", "validation/singletons/")] = source;
        const { inputSchema, description } = advertised(input, about);
        const listed = versioned({ name, title: toolTitle(name), description, inputSchema, annotations });
        tools.push({
          schema: literal(inputSchema),
          fields: [
            `target: ${q({ kind: "schema", name: s.name, action: read ? "read" : "update" })}`,
            `name: ${q(name)}`,
            'surface: "admin"',
            "closed: true",
            `readOnly: ${read}`,
            `title: ${q(listed.title)}`,
            `description: ${q(listed.description)}`,
            "inputSchema",
            `annotations: ${q(listed.annotations)}`,
            `version: ${q(listed.version)}`,
            `validate: async raw => (await import("./validation/singletons/${encodeURIComponent(path)}.js")).validate(raw)`,
            `run: async (db,caller${read ? "" : ",input"}) => {const {adapter,singleton${index}}=await import("./admin-bindings.js");return (await import("@aotter/mantle-admin/server/entries")).singletonTool(singleton${index}(),adapter,db,caller${read ? "" : ",input"});}`,
          ],
        });
      }
    }
  if (hasWire) imports.push('import { wireRows } from "@aotter/mantle/contracts";');
  // An input schema several tools share is one constant.
  const uses = new Map<string, number>(),
    shared = new Map<string, string>();
  for (const { schema } of tools) uses.set(schema, (uses.get(schema) ?? 0) + 1);
  for (const [schema, count] of uses) if (count > 1 && schema) shared.set(schema, `schema${shared.size}`);
  return {
    ...files,
    "mcp.ts": `${[
      `import { mcp as serve, type Options as McpOptions, type Tool } from "@aotter/mantle/mcp";`,
      databaseImport(target),
      ...(media ? ['import type { MediaStorageOption } from "@aotter/mantle/site";'] : []),
      'import type { Handlers } from "./generated.js";',
      ...(hasRef ? ['import { handlerResults, store } from "./generated.js";'] : []),
      ...imports,
      ...[...shared].map(([schema, name]) => `const ${name} = ${schema};`),
    ].join("\n")}
export type Options<Env = unknown> = McpOptions<Env, Database, Handlers> & { handlers${refs ? "" : "?"}: Handlers }${media ? " & { media?: (env: Env) => MediaStorageOption }" : ""};
/** The generated tools, exported so an app can compose them with its own tools and MCP Apps. */
export const tools: readonly Tool<Database, Handlers>[] = [
${tools.map(({ fields, schema }) => `  { ${fields.map(field => (field === "inputSchema" ? `inputSchema: ${shared.get(schema) ?? schema}` : field)).join(", ")} },`).join("\n")}
];
export function mcp<Env = unknown>(options: Options<Env>): (request: Request, env: Env, ctx?: import("@aotter/mantle/contracts").RequestContext) => Promise<Response | undefined> {
  return serve<Env, Database, Handlers>(${media ? `async (request, env) => [...tools, ...(options.media && new URL(request.url).pathname.replace(/\\/+$/, "") === "/mcp/admin" ? (await import("./mcp-media.js")).mediaTools<Handlers>(() => options.media!(env)) : [])]` : "tools"}, {...options, fields: ${q(plan.access?.userFields ?? {})}, accessTargets: () => import("./access-targets.js")}, ${media ? `[...${q(reads)}, ...(options.media ? ${q(mediaTools.filter(tool => tool.annotations.readOnlyHint).map(tool => ({ name: tool.name, surface: "admin" })))} : [])]` : q(reads)});
}
`,
  };
}
