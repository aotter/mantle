import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";

const pkg = resolve(import.meta.dirname, "..");
const temp = mkdtempSync(join(tmpdir(), "mantle-build-admin-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
const { adminVitePlugin, buildAdmin } = (await import(
  resolve(pkg, "dist/build/index.js")
)) as typeof import("../src/build/index.js");
const assets = (dir: string, ext: string) =>
  readdirSync(join(dir, "assets"))
    .filter(file => file.endsWith(ext))
    .map(file => readFileSync(join(dir, "assets", file), "utf8"))
    .join("\n");

describe("@aotter/mantle-admin/build", () => {
  it("refuses an application whose react and react-dom versions differ", async () => {
    const app = join(temp, "skew");
    for (const [name, version] of [
      ["react", "19.3.1"],
      ["react-dom", "19.3.0"],
    ] as const) {
      const dir = join(app, "node_modules", name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
    }
    mkdirSync(join(app, "src"), { recursive: true });
    writeFileSync(join(app, "src/admin.tsx"), "export default {};\n");
    await expect(buildAdmin({ entry: join(app, "src/admin.tsx"), outDir: join(temp, "skew-out") })).rejects.toThrow(
      /react 19\.3\.1 and react-dom 19\.3\.0.*#527/,
    );
  });

  it("builds the built-in entry: shell, preview document, bridge, and public files", async () => {
    const out = join(temp, "default");
    // an installed package sits under the application: an upward search would reach the application's PostCSS config
    const planted = resolve(pkg, "dist/postcss.config.mjs");
    writeFileSync(
      planted,
      'export default { plugins: [{ postcssPlugin: "app", Once() { throw new Error("app postcss plugin ran on Admin CSS"); } }] };\n',
    );
    try {
      await buildAdmin({ outDir: out });
    } finally {
      rmSync(planted, { force: true });
    }
    for (const file of ["index.html", "preview.html", "mcp-app.html", "host-bridge.js", "theme.js", "favicon.svg"])
      expect(existsSync(join(out, file)), file).toBe(true);
    // the built-in entry's App, with none of the browser's transport
    expect(readFileSync(join(out, "mcp-app.html"), "utf8")).not.toContain("/admin/api");
    // the application bundle holds the one React there is: no import map, no shared shim modules
    expect(existsSync(join(out, "shared")), "shared").toBe(false);
    const html = readFileSync(join(out, "index.html"), "utf8");
    expect(html).not.toContain("importmap");
    expect(html).toMatch(/<script type="module" crossorigin src="\.\/assets\/index-[\w-]+\.js"><\/script>/);
    // the site theme and icon, linked as they are: Vite leaves the runtime URLs alone (`vite-ignore`, which it strips)
    expect(html).toMatch(/<link rel="icon" href="\/admin\/api\/site-icon"\s*\/>/);
    expect(html).toMatch(/<link rel="stylesheet" href="\/admin\/api\/site-theme\.css" data-mantle-site-theme\s*\/>/);
    const preview = readFileSync(join(out, "preview.html"), "utf8");
    expect(preview).toContain(
      '<meta name="mantle-admin-preview" content="1"><meta http-equiv="Content-Security-Policy" content="connect-src \'none\'; form-action \'none\'">',
    );
    // the preview's data comes through the host's bridge only, which a link bypasses: Admin's own icon, no site theme
    expect(preview).toContain('<link rel="icon" type="image/svg+xml" sizes="any" href="/admin/favicon.svg" />');
    expect(preview).not.toContain("/admin/api/");
    // Tailwind sees Admin's library and the kit: their classes are generated
    expect(assets(out, ".css")).toMatch(/\.bg-sidebar\{/);
  }, 120_000);

  it("builds an application entry from its own directory, with its own Tailwind classes and React's JSX", async () => {
    const src = join(temp, "app/src");
    mkdirSync(src, { recursive: true });
    // the Worker's tsconfig may set another JSX runtime; Admin's entry is React regardless
    writeFileSync(
      join(temp, "app/tsconfig.json"),
      JSON.stringify({ compilerOptions: { jsx: "react-jsx", jsxImportSource: "hono/jsx" } }),
    );
    writeFileSync(
      join(src, "admin.tsx"),
      [
        `import { defineAdmin } from ${JSON.stringify(resolve(pkg, "dist/admin-app/index.js"))};`,
        'export default defineAdmin({ note: <p className="bg-[#123456]">custom-admin-entry</p> });',
      ].join("\n"),
    );
    const out = join(temp, "app/dist/client/admin");
    await buildAdmin({ entry: join(src, "admin.tsx"), outDir: out });
    expect(assets(out, ".js")).toContain("custom-admin-entry");
    expect(assets(out, ".css")).toContain("#123456");
  }, 120_000);

  it("orders the application's CSS after Admin's default tokens, so its :root and .dark overrides win", async () => {
    const src = join(temp, "themed/src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "admin.css"), ":root { --primary: #0f766e; }\n.dark { --primary: #2dd4bf; }\n");
    writeFileSync(
      join(src, "admin.tsx"),
      [
        'import "./admin.css";',
        `import { defineAdmin } from ${JSON.stringify(resolve(pkg, "dist/admin-app/index.js"))};`,
        "export default defineAdmin({});",
      ].join("\n"),
    );
    const out = join(temp, "themed/dist");
    await buildAdmin({ entry: join(src, "admin.tsx"), outDir: out });
    const css = assets(out, ".css");
    // Admin's defaults are `--primary:var(--mantle-blue-deep)` and `--primary:var(--mantle-blue-mid)`
    for (const [mine, defaults] of [
      ["#0f766e", "--primary:var(--mantle-blue-deep)"],
      ["#2dd4bf", "--primary:var(--mantle-blue-mid)"],
    ] as const) {
      expect(css.indexOf(defaults), defaults).toBeGreaterThan(-1);
      expect(css.lastIndexOf(mine), mine).toBeGreaterThan(css.indexOf(defaults));
    }
  }, 120_000);

  it("builds the MCP App from the same entry: its override, its Tailwind class, its CSS over Admin's tokens, in one file", async () => {
    const src = join(temp, "mcp/src");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "brand.css"), ":root { --primary: #123456; }\n");
    writeFileSync(
      join(src, "admin.tsx"),
      [
        `import { defineAdmin } from ${JSON.stringify(resolve(pkg, "dist/admin-app/index.js"))};`,
        'import "./brand.css";',
        "export default defineAdmin({}, {",
        '  components: { "cell:view:pending.item": ({ value }) => <b className="bg-[#fedcba] bg-primary bg-background">cell-override:{String(value)}</b> },',
        '  pages: [{ path: "queue", title: "Queue", element: <p className="text-[#abc123]">queue-page</p>, mcp: { renders: "pending" } }],',
        "});",
      ].join("\n"),
    );
    const out = join(temp, "mcp/dist/client/admin");
    await buildAdmin({ entry: join(src, "admin.tsx"), outDir: out });
    const html = readFileSync(join(out, "mcp-app.html"), "utf8");
    // the application's override and its page, and Tailwind classes only the application uses
    expect(html).toContain("cell-override:");
    expect(html).toContain("queue-page");
    expect(html).toContain("#fedcba");
    expect(html).toContain("#abc123");
    // one file: no script, style or asset beside it
    expect(html).not.toMatch(/^\s*<(?:script[^>]*\ssrc=|link[^>]*rel="(?:stylesheet|modulepreload)")/m);
    // theme: Admin's tokens, then the application's CSS, then the host's neutrals over the tokens; the brand colour is never the host's
    const css = /<style[^>]*>([\s\S]*?)<\/style>/.exec(html)![1]!;
    expect(css.indexOf("--primary:var(--mantle-blue-deep)")).toBeGreaterThan(-1);
    expect(css.indexOf("--primary:#123456")).toBeGreaterThan(css.indexOf("--primary:var(--mantle-blue-deep)"));
    expect(css).toContain("background-color:var(--color-background-primary,var(--background))");
    expect(css).toMatch(/\.bg-primary\{background-color:var\(--primary\)\}/);
    // nothing of the browser's transport
    expect(html).not.toContain("/admin/api");
  }, 120_000);

  it("isolates a browser-only integration while sharing opted-in pages, cells and CSS through an explicit MCP entry", async () => {
    const src = join(temp, "split/src");
    mkdirSync(src, { recursive: true });
    const sdk = JSON.stringify(resolve(pkg, "dist/admin-app/index.js"));
    writeFileSync(join(src, "shared.css"), ".shared-host-page { color: #123abc; }\n");
    writeFileSync(
      join(src, "shared.tsx"),
      [
        'import "./shared.css";',
        'export const shared = { components: { "cell:view:pending.item": ({ value }) => <b>shared-host-cell:{String(value)}</b> },',
        'pages: [{ path: "queue", title: "Queue", element: <p className="shared-host-page">shared-host-page</p>, mcp: { renders: "pending" } }],',
        'mcp: { csp: { resourceDomains: ["https://images.example.test"] } } };',
      ].join("\n"),
    );
    writeFileSync(
      join(src, "admin.tsx"),
      [
        `import { defineAdmin } from ${sdk};`,
        'import { shared } from "./shared";',
        'function BrowserOnlyPage() { return <button onClick={() => { void fetch("/admin/api/views/example"); console.log(document.cookie); }}>browser-only-integration</button>; }',
        'export default defineAdmin({}, { ...shared, pages: [...shared.pages, { path: "browser-report", title: "Browser report", element: <BrowserOnlyPage /> }] });',
      ].join("\n"),
    );
    const mcpEntry = join(src, "admin.mcp.tsx");
    writeFileSync(
      mcpEntry,
      `import { defineAdmin } from ${sdk};\nimport { shared } from "./shared";\nexport default defineAdmin({}, shared);\n`,
    );
    const out = join(temp, "split/out");
    // Existing single-entry authoring keeps the guard; page rendering opt-in is not graph isolation.
    await expect(buildAdmin({ entry: join(src, "admin.tsx"), outDir: out })).rejects.toThrow(
      /The Admin MCP App would break.*|Admin's browser route/s,
    );
    await buildAdmin({ entry: join(src, "admin.tsx"), mcpEntry, outDir: out });
    const browser = assets(out, ".js"),
      html = readFileSync(join(out, "mcp-app.html"), "utf8");
    expect(browser).toContain("browser-only-integration");
    expect(browser).toContain("/admin/api/views/example");
    for (const excluded of ["browser-only-integration", "/admin/api", "document.cookie"])
      expect(html).not.toContain(excluded);
    for (const shared of ["shared-host-page", "shared-host-cell:", "#123abc", "https://images.example.test"])
      expect(html).toContain(shared);
    expect(html).toContain('"pages":["pending"]');
    // The selected MCP graph is still checked, not exempted by the separate entry.
    writeFileSync(
      mcpEntry,
      `import { defineAdmin } from ${sdk};\nexport default defineAdmin({}, { pages: [{ path: "bad", title: "Bad", mcp: { renders: "pending" }, element: <button onClick={() => fetch("/admin/api/views/example")}>Bad</button> }] });\n`,
    );
    await expect(buildAdmin({ entry: join(src, "admin.tsx"), mcpEntry, outDir: out })).rejects.toThrow(
      "Admin's browser route",
    );
  }, 180_000);

  it("fails an explicit MCP entry that cannot be read, instead of falling back to the browser entry", async () => {
    const src = join(temp, "broken-mcp/src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "admin.tsx"),
      `import { defineAdmin } from ${JSON.stringify(resolve(pkg, "dist/admin-app/index.js"))};\nexport default defineAdmin({});\n`,
    );
    const mcpEntry = join(src, "admin.mcp.tsx");
    // No config declaration for the older readDefinition fallback to notice.
    writeFileSync(mcpEntry, 'throw new Error("MCP entry unavailable");\nexport default {};\n');
    await expect(
      buildAdmin({ entry: join(src, "admin.tsx"), mcpEntry, outDir: join(temp, "broken-mcp/out") }),
    ).rejects.toThrow(/cannot be built:.*MCP entry unavailable/);
  }, 120_000);

  it("serves Admin with HMR from a Vite dev server, proxying the service's API", async () => {
    const src = join(temp, "dev/src");
    mkdirSync(src, { recursive: true });
    writeFileSync(
      join(src, "admin.tsx"),
      [
        `import { defineAdmin } from ${JSON.stringify(resolve(pkg, "dist/admin-app/index.js"))};`,
        "export default defineAdmin({});",
      ].join("\n"),
    );
    // the "service" echoes what it received; both servers take a free port
    const service = createHttpServer((request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          via: "service",
          url: request.url,
          host: request.headers.host,
          origin: request.headers.origin,
        }),
      );
    });
    await new Promise<void>(done => service.listen(0, "127.0.0.1", done));
    const target = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
    const { createServer } = await import("vite");
    const vite = await createServer({
      configFile: false,
      logLevel: "silent",
      plugins: await adminVitePlugin({ entry: join(src, "admin.tsx"), target, authBasePath: "/auth" }),
      server: { port: 0, host: "127.0.0.1" },
    });
    try {
      await vite.listen();
      const origin = new URL(vite.resolvedUrls!.local[0]!).origin;
      const get = (path: string) => fetch(`${origin}${path}`);
      for (const path of ["/admin/", "/admin/c/requests"]) {
        const html = await (await get(path)).text();
        expect(html, path).toContain("/@vite/client");
        expect(html, path).toContain('<div id="root">');
      }
      // the page's module graph loads the application's entry through Admin's library
      const main = await get("/admin/main.js");
      expect(main.status).toBe(200);
      const code = await main.text();
      // the entry is the application's file, and every module it imports is served
      expect(code).toMatch(/import admin from "\/admin\/@fs\/[^"]+\/dev\/src\/admin\.tsx"/);
      for (const [, url] of code.matchAll(/from "(\/admin\/[^"]+)"/g)) expect((await get(url!)).status, url).toBe(200);
      expect(await (await get("/admin/api/me")).json()).toMatchObject({ via: "service", url: "/admin/api/me" });
      expect(await (await get("/auth/get-session")).json()).toMatchObject({ via: "service", url: "/auth/get-session" });
      expect(await (await get("/admin/")).text()).toContain('<meta name="mantle-auth-base" content="/auth">');
      // a write keeps the browser's Origin and Host together, as the service's same-origin check needs
      const write = (await (
        await fetch(`${origin}/admin/api/operations/x`, { method: "POST", headers: { origin } })
      ).json()) as { host: string; origin: string };
      expect(`http://${write.host}`).toBe(write.origin);
    } finally {
      await vite.close();
      await new Promise(done => service.close(done));
    }
  }, 120_000);

  it("declares every package its shipped build and library import as a dependency or peer", () => {
    const {
      name,
      dependencies: own,
      peerDependencies,
    } = JSON.parse(readFileSync(resolve(pkg, "package.json"), "utf8")) as {
      name: string;
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
    };
    // React is the application's: Admin takes it as a peer
    const dependencies = { ...own, ...peerDependencies };
    const files = [
      resolve(pkg, "dist/build/index.js"),
      resolve(pkg, "dist/admin-build/main.js"),
      resolve(pkg, "dist/admin-build/styles.css"),
      ...readdirSync(resolve(pkg, "dist/admin-app"))
        .filter(file => file.endsWith(".js"))
        .map(file => resolve(pkg, "dist/admin-app", file)),
    ];
    const missing = new Set<string>();
    for (const file of files)
      for (const [, spec] of readFileSync(file, "utf8").matchAll(
        /(?:from|import)\s*\(?\s*["']([^"'./\s][^"'\s]*)["']/g,
      )) {
        const bare = spec!.startsWith("@") ? spec!.split("/").slice(0, 2).join("/") : spec!.split("/")[0]!;
        if (!/^(?:node|virtual):/.test(bare) && bare !== name && !dependencies[bare]) missing.add(bare);
      }
    expect([...missing]).toEqual([]);
  });
});
