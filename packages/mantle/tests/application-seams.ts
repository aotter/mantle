/**
 * Required application seams. Each entry is a public entry point applications depend on; it must not be removed, moved or
 * narrowed because Core has no internal use. Changing one needs an accepted ADR or ADR-lite and a migration note; new
 * public surface for applications adds an entry, its id in `application-seams.ids.json` and its consumer module in the
 * same PR (CONTRIBUTING.md, "Application seams").
 *
 * `check` is a consumer module (public imports only, no casts) that `application-seams.test.ts` of its package
 * typechecks against the built package on each stack in `stacks` and, unless `run` is false, executes there.
 * `stacks: []`: the seam uses no database and is checked once.
 */

/** The four stacks Mantle commits to. */
export const STACKS = ["cloudflare-d1", "cloudflare-postgres", "bun-postgres", "bun-sqlite"] as const;
export type Stack = (typeof STACKS)[number];

export interface Seam {
  readonly id: string;
  readonly package: "@aotter/mantle" | "@aotter/mantle-admin";
  /** The exports-map key and the names it must export, when the seam is a module export. */
  readonly subpath?: string;
  readonly exports?: readonly string[];
  /** The entry point: a signature, parameter or option. */
  readonly entry: string;
  readonly stacks: readonly Stack[];
  /** The accepted decision that keeps it. */
  readonly decided: string;
  /** The consumer module, from the repository root. */
  readonly check: string;
  /** A stack whose dialect needs its own consumer module. */
  readonly stackChecks?: Partial<Record<Stack, string>>;
  /** false: typechecked only; executed by the test named in `decided`'s change. */
  readonly run?: false;
}

const ALL = STACKS;
const SEAM = "docs/adr/adr-lite-application-seams.md";
/** ADR-0029; its #2100 amendment covers ref handler results, `ToolCall.signal` and `ToolCall.progress`. */
const ADR_0029 = "docs/adr/0029-mcp-apps-interaction-contracts.md";
/** ADR-lite 1376; its #1943 amendment covers `Brand` outside the console and the consent pages' brand. */
const ADR_1376 = "docs/adr/adr-lite-1376-admin-extensions.md";

export const SEAMS: readonly Seam[] = [
  {
    id: "singleton-store",
    package: "@aotter/mantle",
    entry: "generated singleton get(), update(values, { lock, live? })",
    stacks: ALL,
    decided: "docs/adr/0045-next-runtime-core.md",
    check: "packages/mantle/tests/seams/singleton.ts",
  },
  {
    id: "transaction-handle",
    package: "@aotter/mantle",
    entry: "generated store(db, caller).transaction(fn, options): fn(tx, db)",
    stacks: ["cloudflare-postgres", "bun-postgres", "bun-sqlite"], // D1 has no interactive transaction
    decided: "docs/adr/adr-lite-2015-application-sql-in-transactions.md",
    check: "packages/mantle/tests/seams/transaction.ts",
    stackChecks: { "bun-sqlite": "packages/mantle/tests/seams/transaction-sqlite.ts" },
  },
  {
    id: "json-body",
    package: "@aotter/mantle",
    subpath: "./rest",
    exports: ["body"],
    entry: "body(request, limit?, refuse?)",
    stacks: ALL,
    decided: SEAM,
    check: "packages/mantle/tests/seams/json-body.ts",
  },
  {
    id: "origin-rule-and-errors",
    package: "@aotter/mantle",
    subpath: "./contracts",
    exports: ["checkOrigin", "surfaceFailure", "ContractError"],
    entry: "checkOrigin(request, caller), surfaceFailure(error)",
    stacks: ALL,
    decided: SEAM,
    check: "packages/mantle/tests/seams/origin-rule.ts",
  },
  {
    id: "call-tool",
    package: "@aotter/mantle",
    subpath: "./mcp",
    exports: ["callTool"],
    entry: "callTool(tool, input, db, caller, handlers)",
    stacks: ALL,
    decided: SEAM,
    check: "packages/mantle/tests/seams/call-tool.ts",
  },
  {
    id: "input-conversion",
    package: "@aotter/mantle",
    subpath: "./contracts",
    exports: ["convertInput"],
    entry: "convertInput(input, convert)",
    stacks: ALL,
    decided: SEAM,
    check: "packages/mantle/tests/seams/input-conversion.ts",
  },
  {
    id: "procedure-input",
    package: "@aotter/mantle",
    entry: "generated validation/procedures/<name>.ts input(raw)",
    stacks: ALL,
    decided: SEAM,
    check: "packages/mantle/tests/seams/procedure-input.ts",
  },
  {
    id: "tool-meta",
    package: "@aotter/mantle",
    subpath: "./mcp",
    exports: ["mcp", "withResult", "withResultMeta"],
    entry:
      "Tool.meta, Tool.icons, Tool.annotations.title, serverInfo.description and websiteUrl, withResult(data, { content, _meta }), withResultMeta(data, meta)",
    stacks: ALL,
    decided: SEAM,
    check: "packages/mantle/tests/seams/tool-meta.ts",
  },
  {
    id: "ref-handler-result",
    package: "@aotter/mantle",
    subpath: "./mcp",
    exports: ["withResult", "resultData", "callTool"],
    entry:
      "generated Handlers[name]: (ctx, input) => Promise<Output | ResultWith<Output>>; store(...).procedures[name] returns Output; callTool returns the wrapper, resultData(value) its data",
    stacks: ALL,
    decided: ADR_0029,
    check: "packages/mantle/tests/seams/ref-result.ts",
  },
  {
    id: "tool-call-signal-progress",
    package: "@aotter/mantle",
    subpath: "./mcp",
    exports: ["mcp"],
    entry: "Tool.run(db, caller, input, handlers, call): call.signal, call.progress(progress, total?, message?)",
    stacks: [],
    decided: ADR_0029,
    check: "packages/mantle/tests/seams/tool-call.ts",
    run: false, // executed in tests/mcp.test.ts
  },
  {
    id: "mcp-host-challenge",
    package: "@aotter/mantle",
    subpath: "./mcp",
    exports: ["mcp"],
    entry: "mcp(tools, { resourceMetadata: false })",
    stacks: [],
    decided: "docs/adr/adr-lite-2277-mcp-host-challenge.md",
    check: "packages/mantle/tests/seams/mcp-host-challenge.ts",
    run: false, // executed in tests/mcp.test.ts
  },
  {
    id: "mcp-server-hook",
    package: "@aotter/mantle",
    subpath: "./mcp",
    exports: ["mcp"],
    entry: "mcp(tools, { server(server: McpServer, { request, env, caller, surface }) })",
    stacks: [],
    decided: "docs/adr/adr-lite-2189-mcp-server-hook.md",
    check: "packages/mantle/tests/seams/mcp-server.ts",
    run: false, // executed in tests/mcp-server-hook.test.ts
  },
  {
    id: "app-resource-meta",
    package: "@aotter/mantle",
    subpath: "./mcp",
    exports: ["mcp"],
    entry: "McpAppResource.meta, McpAppResource.icons, McpAppResource.annotations",
    stacks: ALL,
    decided: "#1995",
    check: "packages/mantle/tests/seams/resource-meta.ts",
  },
  {
    id: "managed-grant",
    package: "@aotter/mantle",
    subpath: "./auth/oauth",
    exports: ["issueManagedGrant", "oauthGrantExtension"],
    entry: "issueManagedGrant(input, grant), oauthGrantExtension",
    stacks: [],
    decided: "#1998",
    check: "packages/mantle/tests/seams/managed-grant.ts",
    run: false, // executed in tests/auth-caller.test.ts and tests/auth-oauth-postgres.test.ts
  },
  {
    id: "grant-ended",
    package: "@aotter/mantle",
    subpath: "./auth/oauth",
    exports: ["oauthGrantRevocation"],
    entry: "oauthGrantRevocation({ onGrantEnded })",
    stacks: [],
    decided: "#2254",
    check: "packages/mantle/tests/seams/grant-ended.ts",
    run: false, // executed in tests/auth-caller.test.ts and tests/auth-oauth-postgres.test.ts
  },
  {
    id: "host-tools",
    package: "@aotter/mantle-admin",
    subpath: "./hooks",
    exports: ["useHost"],
    entry: "useHost().registerTools(tools)",
    stacks: [],
    decided: "#2005",
    check: "packages/mantle-admin/test/seams/host-tools.ts",
    run: false, // executed in the Admin MCP App tests
  },
  {
    id: "admin-app-tools",
    package: "@aotter/mantle-admin",
    subpath: "./mcp",
    exports: ["adminMcpApps"],
    entry: "adminMcpApps({ tools })",
    stacks: [],
    decided: "#1969",
    check: "packages/mantle-admin/test/seams/admin-app-tools.ts",
  },
  {
    id: "page-renders-tool",
    package: "@aotter/mantle-admin",
    subpath: "./app",
    exports: ["defineAdmin"],
    entry: "interface AdminMcpTools; defineAdmin(meta, { pages: [{ mcp: { renders } }] })",
    stacks: [],
    decided: SEAM,
    check: "packages/mantle-admin/test/seams/page-renders.ts",
  },
  {
    id: "mcp-app-inspect",
    package: "@aotter/mantle-admin",
    subpath: "./testing",
    exports: ["checkMcpApp"],
    entry: "checkMcpApp({ catalogue, html, inspect })",
    stacks: [],
    decided: SEAM,
    check: "packages/mantle-admin/test/seams/mcp-app-inspect.ts",
    run: false, // executed in test/testing.test.ts (a browser test)
  },
  {
    id: "upload-card-tool",
    package: "@aotter/mantle-admin",
    subpath: "./mcp",
    exports: ["mediaUploadCard"],
    entry: "mediaUploadCard({ tool, forward, inputTimeoutMs })",
    stacks: [],
    decided: "#1965",
    check: "packages/mantle-admin/test/seams/upload-card.ts",
  },
  {
    id: "mcp-app-host-context",
    package: "@aotter/mantle-admin",
    subpath: "./mcp-app",
    exports: ["applyHostContext"],
    entry: "applyHostContext(context, document)",
    stacks: [],
    decided: "#2072",
    check: "packages/mantle-admin/test/seams/mcp-app-host-context.ts",
    run: false, // executed with a document fixture in test/postmessage.test.ts
  },
  {
    id: "client-entries",
    package: "@aotter/mantle",
    entry: "mantle bundle <entry> <outdir>: client/<name>.ts|tsx beside the entry -> <assets>/assets/client/<name>.js",
    stacks: [],
    decided: "#2036",
    check: "packages/mantle/tests/seams/client-entry.ts",
    run: false, // built and read back in tests/bundle-client.test.ts
  },
  {
    id: "client-assets",
    package: "@aotter/mantle",
    subpath: "./client-assets",
    exports: ["clientAssets"],
    entry:
      "clientAssets[<name>] = { js, css? }: mantle bundle's content-hashed copies <assets>/assets/client/h/<name>-<hash>.js|css and their _headers rule",
    stacks: [],
    decided: "docs/adr/adr-lite-2097-hashed-client-entries.md",
    check: "packages/mantle/tests/seams/client-assets.ts",
    run: false, // bundled into a Worker and run in tests/bundle-client.test.ts
  },
  {
    id: "admin-brand-placement",
    package: "@aotter/mantle-admin",
    subpath: "./app",
    exports: ["defineAdmin"],
    entry: "defineAdmin(meta, { components: { Brand } }): BrandProps.placement, BrandPlacement",
    stacks: [],
    decided: ADR_1376,
    check: "packages/mantle-admin/test/seams/brand-placement.ts",
  },
  {
    id: "consent-page-brand",
    package: "@aotter/mantle",
    subpath: "./auth/routes",
    exports: ["authRoutes"],
    entry: "authRoutes(loader, { brand: { name, logo, primary, primaryForeground } }), ConsentPageBrand",
    stacks: [],
    decided: ADR_1376,
    check: "packages/mantle/tests/seams/consent-brand.ts",
    run: false, // the pages it brands need a session: rendered in tests/auth-caller.test.ts
  },
  {
    id: "describe-match-variant",
    package: "@aotter/mantle",
    subpath: "./describe",
    exports: ["matchTarget", "matchVariant"],
    entry:
      "matchVariant(describe, request): { target, variant: { id } | null } | null; target is matchTarget(describe, request)",
    stacks: [],
    decided: "#2187",
    check: "packages/mantle/tests/seams/describe-match.ts",
  },
  {
    id: "cron-cloudflare-mapping",
    package: "@aotter/mantle",
    subpath: "./cron",
    exports: ["toCloudflareCron", "fromCloudflareCron", "normalizePosixCron"],
    entry:
      "toCloudflareCron(posix), fromCloudflareCron(cloudflare), normalizePosixCron(posix): invert Cloudflare 1-7 and POSIX 0-6 weekdays",
    stacks: [],
    decided: "docs/adr/0049-scheduled-triggers.md",
    check: "packages/mantle/tests/seams/cron-cloudflare.ts",
  },
  {
    id: "site-theme-css",
    package: "@aotter/mantle",
    subpath: "./site",
    exports: ["siteThemeCss", "SITE_THEME_TOKENS", "SITE_THEME_FONTS"],
    entry: "siteThemeCss(theme: SiteTheme): string, SITE_THEME_TOKENS, SITE_THEME_FONTS",
    stacks: [],
    decided: "docs/adr/0050-site-theme-settings.md",
    check: "packages/mantle/tests/seams/site-theme.ts",
  },
  {
    id: "account-deletion",
    package: "@aotter/mantle",
    subpath: "./auth/identity",
    exports: ["accountDeletion"],
    entry:
      "accountDeletion(erase, { planHash, sendDeleteAccountVerification?, deleteTokenExpiresIn? }): Better Auth user.deleteUser",
    stacks: [],
    decided: "docs/adr/0051-account-erasure.md",
    check: "packages/mantle/tests/seams/account-deletion.ts",
  },
];
