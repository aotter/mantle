#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import ts from "typescript";

const ROOT = process.cwd();

const failures = [];

function listFiles(dir, predicate) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(path, predicate));
    else if (entry.isFile() && predicate(path)) files.push(path);
  }
  return files;
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function rel(path) {
  return relative(ROOT, path);
}

function fail(path, message) {
  failures.push(`${rel(path)}: ${message}`);
}

/** The browser package stays host- and framework-neutral where it promises to (ADR-0029). */
function checkUiTokens() {
  const uiPackage = join(ROOT, "packages/mantle-ui/package.json");
  const metadata = JSON.parse(readFileSync(uiPackage, "utf8"));
  const sdk = /^@aotter\/mantle(?:-next|-admin)?(?:\/|$)/;
  for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const name of Object.keys(metadata[key] ?? {}))
      if (sdk.test(name)) fail(uiPackage, `pure UI ${key} may not depend on '${name}'`);
  }
  for (const file of listFiles(join(ROOT, "packages/mantle-ui/src"), p => /\.tsx?$/.test(p))) {
    for (const [, specifier] of stripComments(readFileSync(file, "utf8")).matchAll(
      /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g,
    )) {
      if (sdk.test(specifier)) fail(file, `pure UI may not import '${specifier}'`);
    }
  }
  const rules = [
    [
      "packages/mantle-ui/src/controller",
      ["window.", "document.", "localStorage", "sessionStorage"],
      "ui controller must stay framework- and host-free",
    ],
    [
      "packages/mantle-ui/src/react",
      [
        "@aotter/mantle/admin",
        "@tanstack/",
        "@modelcontextprotocol/",
        "fetch(",
        "location.",
        "localStorage",
        "document.cookie",
      ],
      "ui components must not depend on Admin, a query cache, a transport or host globals",
    ],
    [
      "packages/mantle-ui/src/kit",
      ["@aotter/", "@tanstack/", "@modelcontextprotocol/", "fetch(", "localStorage", '"@/'],
      "ui kit must stay domain-neutral: no Mantle packages, query cache, transport, storage or Admin aliases",
    ],
  ];
  for (const [dir, forbidden, message] of rules) {
    for (const file of listFiles(join(ROOT, dir), p => p.endsWith(".ts") || p.endsWith(".tsx"))) {
      const source = stripComments(readFileSync(file, "utf8"));
      for (const token of forbidden) if (source.includes(token)) fail(file, `${message}: '${token}'`);
    }
  }
}

/** Core holds no engine or platform code (ADR-0035 decision 3): no Cloudflare primitive appears in `src/core`. */
function checkCoreCloudflareFree() {
  for (const file of listFiles(join(ROOT, "packages/mantle/src/build/core"), p => p.endsWith(".ts"))) {
    const source = stripComments(readFileSync(file, "utf8"));
    for (const token of [
      "@cloudflare/",
      "cloudflare:",
      "D1Database",
      "KVNamespace",
      "R2Bucket",
      "ExecutionContext",
      "Bun.",
      "bun:",
    ]) {
      if (source.includes(token)) fail(file, `core must not reference Cloudflare primitive '${token}'`);
    }
  }
}

/**
 * Every folder of src is one subpath and reaches only the folders it needs, and a heavy library belongs to the one
 * folder that is its integration (ADR-0032 decision 13, enforced per module now that there is one package): a folder that is not
 * `auth` may not import Better Auth, one that is not `mcp` may not import the MCP SDK, and so on.
 */
function checkNextFolderImports() {
  // Pure kernel leaves (no I/O, no runtime state, relative imports only among themselves) the compiler shares instead of copying.
  const compilerLeaves = [
    "kernel/contract-error.js",
    "kernel/cron.js",
    "kernel/media-type.js",
    "kernel/scalars.js",
    "kernel/search.js",
    "kernel/user-field-name.js",
  ];
  const folders = {
    testing: ["kernel"],
    kernel: [],
    auth: ["kernel"],
    bun: ["kernel"],
    domain: ["build", "kernel"],
    usecase: ["build", "domain", "kernel"],
    infrastructure: ["build", "domain", "usecase", "kernel"],
    build: [],
    // Removed-subpath stubs import nothing, so they cost no surface any bytes.
    removed: [],
  };
  const root = join(ROOT, "packages/mantle/src");
  // `removed` exists only while a stub is registered (CONTRIBUTING.md, "Removed public subpaths").
  for (const [folder, reach] of Object.entries(folders))
    for (const file of existsSync(join(root, folder)) ? listFiles(join(root, folder), p => p.endsWith(".ts")) : []) {
      for (const spec of importSpecifiers(file)) {
        if (spec.startsWith(".")) {
          const target = relative(root, join(dirname(file), spec)).split(sep)[0];
          if (
            target !== folder &&
            !reach.includes(target) &&
            !(
              folder === "build" &&
              compilerLeaves.includes(
                relative(root, join(dirname(file), spec))
                  .split(sep)
                  .join("/"),
              )
            )
          )
            fail(file, `src/${folder} may reach only ${[folder, ...reach].join(", ")}: '${spec}'`);
        } else if (/^(?:better-auth(?:\/|$)|@better-auth\/)/.test(spec)) {
          if (folder !== "auth" && !/infrastructure\/(?:authSchema|generateAuth)\.ts$/.test(rel(file)))
            fail(file, `optional Auth belongs to the selected auth entry: '${spec}'`);
        } else if (spec.startsWith("@modelcontextprotocol/")) {
          if (folder !== "kernel" || !/mcp[^/]*\.ts$/.test(file))
            fail(file, `optional MCP belongs to request-time MCP modules: '${spec}'`);
        } else if (/^(?:libpg-query|pgsql-deparser|@pgsql\/types|yaml|zod)(?:\/|$)/.test(spec)) {
          if (folder !== "build") fail(file, `compiler dependency must stay in src/build: '${spec}'`);
        } else if (spec.startsWith("@aotter/mantle"))
          fail(file, `SDK source may not depend on another Mantle package or its public generator: '${spec}'`);
        else if (
          spec.startsWith("node:") &&
          !["build", "infrastructure", "bun"].includes(folder) &&
          spec !== "node:async_hooks"
        )
          fail(file, `native request code may not import '${spec}'`);
      }
    }
}

/**
 * Inside `src/kernel` the surfaces and media are tops: nothing else in the kernel imports them, and they do not import
 * each other. Files directly in `src/kernel` belong to an area by name, so a new `mcp-*.ts`, `rest-*.ts`, `web-*.ts` or
 * `media-*.ts` is held to it.
 */
function checkKernelAreas() {
  const areas = {
    mcp: /^mcp(?:-|\.ts$)/,
    rest: /^rest(?:-|\.ts$)/,
    web: /^web(?:-|\.ts$)/,
    media: /^(?:media|r2-media|site)(?:-|\.ts$)/,
  };
  // Type and constant leaves any kernel file may read.
  const shared = ["media-type.ts", "site-types.ts"];
  const areaOf = name => (shared.includes(name) ? undefined : Object.keys(areas).find(area => areas[area].test(name)));
  const root = join(ROOT, "packages/mantle/src/kernel");
  for (const file of listFiles(root, p => p.endsWith(".ts"))) {
    const own = areaOf(relative(root, file));
    for (const spec of importSpecifiers(file)) {
      if (!spec.startsWith(".")) continue;
      const target = `${relative(root, join(dirname(file), spec)).replace(/\.js$/, "")}.ts`;
      if (target.startsWith("..")) continue;
      const area = areaOf(target);
      if (area && area !== own) fail(file, `kernel ${own ?? "shared"} code may not import the ${area} area: '${spec}'`);
    }
  }
}

function importSpecifiers(file) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const specifiers = [];
  const visit = node => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      specifiers.push(node.moduleSpecifier.text);
    else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    )
      specifiers.push(node.arguments[0].text);
    else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      specifiers.push(node.argument.literal.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

/** The UI controller imports nothing: its Mantle shapes are structural,
 *  so it installs and bundles alone. Checked on the AST, so re-exports,
 *  side-effect and dynamic imports count too. */
function checkUiControllerImports() {
  const files = listFiles(join(ROOT, "packages/mantle-ui/src/controller"), p => p.endsWith(".ts"));
  for (const file of files) {
    const specifiers = importSpecifiers(file);
    for (const specifier of specifiers.filter(value => !value.startsWith("."))) {
      fail(file, `ui controller must not import '${specifier}'`);
    }
  }
}

/**
 * Admin's plumbing debt (#1971): each entry is a hand-written Admin module importing `@aotter/mantle/internal/*`, which
 * no application can do with a compatibility promise. Every line is a candidate extension point; remove it when the
 * developer API offers what Admin needs. An entry that no longer matches an import fails the check.
 */
const ADMIN_PLUMBING_DEBT = {
  // The runtime half of generated `admin-bindings.ts`: caller-mode SQL, bind recipes, cursors and page limits.
  "packages/mantle-admin/src/server/native.ts": ["binds", "paging", "user-fields", "validation"],
  // The role-name syntax the member routes validate against.
  "packages/mantle-admin/src/server/site.ts": ["user-fields"],
};

/**
 * Layering (#1971): the first-party packages are applications of Core. Their hand-written sources import only subpaths
 * Core exports outside `./internal/*` (the developer API and the host platform contract), so whatever Admin does an
 * application can do. Tests are exempt; generated Admin bindings live in the application, not here.
 */
function checkFirstPartyLayering() {
  const exported = Object.keys(JSON.parse(readFileSync(join(ROOT, "packages/mantle/package.json"), "utf8")).exports);
  const isSource = path =>
    /\.(?:ts|tsx|mts|mjs)$/.test(path) && !/\.test\.[a-z]+$/.test(path) && !/[\\/]tests?[\\/]/.test(path);
  const used = new Set();
  for (const pkg of ["packages/mantle-admin", "packages/mantle-ui"]) {
    for (const file of listFiles(join(ROOT, pkg), isSource)) {
      const name = rel(file).split(sep).join("/");
      for (const specifier of importSpecifiers(file)) {
        if (specifier !== "@aotter/mantle" && !specifier.startsWith("@aotter/mantle/")) continue;
        const subpath = specifier === "@aotter/mantle" ? "." : `.${specifier.slice("@aotter/mantle".length)}`;
        if (!exported.includes(subpath)) fail(file, `'${specifier}' is not an exported subpath of @aotter/mantle`);
        else if (subpath.startsWith("./internal/")) {
          const plumbing = subpath.slice("./internal/".length);
          if (ADMIN_PLUMBING_DEBT[name]?.includes(plumbing)) used.add(`${name} ${plumbing}`);
          else
            fail(
              file,
              `first-party packages use only the developer API: '${specifier}' is generated-code plumbing (see #1971)`,
            );
        }
      }
    }
  }
  for (const [name, plumbing] of Object.entries(ADMIN_PLUMBING_DEBT)) {
    for (const module of plumbing) {
      if (!used.has(`${name} ${module}`))
        fail(
          join(ROOT, name),
          `plumbing allowance 'internal/${module}' is no longer used; remove it from ADMIN_PLUMBING_DEBT`,
        );
    }
  }
}

function checkSkillDocsVersioned() {
  const files = listFiles(join(ROOT, "skills"), path => path.endsWith("SKILL.md"));
  const floatingCoreDoc =
    /(?:raw\.githubusercontent\.com\/aotter\/mantle\/develop|github\.com\/aotter\/mantle\/(?:blob|raw)\/develop)\//;
  for (const file of files) {
    if (floatingCoreDoc.test(readFileSync(file, "utf8"))) {
      fail(file, "consumer skills must use the installed Mantle docs, not floating develop docs");
    }
  }
}

function checkRepositoryGuidance() {
  const agentsPath = join(ROOT, "AGENTS.md");
  const claudePath = join(ROOT, "CLAUDE.md");
  const contributingPath = join(ROOT, "CONTRIBUTING.md");
  const releaseSkillPath = join(ROOT, ".agents/skills/mantle-release/SKILL.md");
  const claudeReleasePath = join(ROOT, ".claude/skills/mantle-release/SKILL.md");
  const agents = readFileSync(agentsPath, "utf8");
  const claude = readFileSync(claudePath, "utf8");
  const contributing = readFileSync(contributingPath, "utf8");
  const releaseSkill = readFileSync(releaseSkillPath, "utf8");
  const claudeRelease = readFileSync(claudeReleasePath, "utf8");

  if (!agents.includes("CONTRIBUTING.md") || agents.split("\n").length > 30) {
    fail(agentsPath, "AGENTS.md must remain a small router to CONTRIBUTING.md");
  }
  if (!claude.includes("CONTRIBUTING.md") || claude.split("\n").length > 12) {
    fail(claudePath, "CLAUDE.md must remain a small compatibility pointer");
  }
  for (const heading of ["Mantle thesis", "Hard invariants", "Clean architecture", "Build / test"]) {
    if (claude.includes(heading)) {
      fail(claudePath, `duplicate contributor guidance returned: '${heading}'`);
    }
  }
  for (const text of [
    "Mantle Core is an embeddable manifest engine",
    "ManifestSourceSet -> parse",
    "human engineers",
    "skills/*",
  ]) {
    if (!contributing.includes(text)) {
      fail(contributingPath, `contributor authority is missing '${text}'`);
    }
  }
  if (!releaseSkill.includes("All three npmjs artifacts")) {
    fail(releaseSkillPath, "canonical release skill must match the three-package topology");
  }
  if (
    !claudeRelease.includes("../../../.agents/skills/mantle-release/SKILL.md") ||
    claudeRelease.split("\n").length > 8 ||
    /^## (?:Contract|Prepare|Run|Recovery)/m.test(claudeRelease)
  ) {
    fail(claudeReleasePath, "Claude release entry must only point to the canonical skill");
  }

  for (const stalePath of [
    "starters",
    "starters/blank/README.md",
    "packages/adapters/netlify/README.md",
    "packages/adapters/netlify/package.json",
  ]) {
    const path = join(ROOT, stalePath);
    if (existsSync(path)) fail(path, "obsolete repository stub remains");
  }

  const activeDocs = [
    agentsPath,
    claudePath,
    contributingPath,
    join(ROOT, "README.md"),
    join(ROOT, "skills/README.md"),
    ...listFiles(join(ROOT, "packages"), path => path.endsWith("README.md")),
    ...listFiles(
      join(ROOT, "docs"),
      path =>
        path.endsWith(".md") && !path.includes(`${sep}adr${sep}`) && !path.endsWith("sealed-pipeline-ownership.md"),
    ),
  ];
  for (const path of activeDocs) {
    const source = readFileSync(path, "utf8");
    for (const token of [
      "CmsRuntime",
      "bindMantleSite",
      "MantleSite",
      "createCmsRuntime",
      "site.ts",
      "@aotter/mantle-netlify",
      "packages/adapters/netlify",
      "starters/blank",
    ]) {
      if (source.includes(token)) fail(path, `obsolete active-doc reference remains: '${token}'`);
    }
  }

  const rootReadmePath = join(ROOT, "README.md");
  const rootReadme = readFileSync(rootReadmePath, "utf8");
  const releaseWorkflowPath = join(ROOT, ".github/workflows/release.yml");
  const releaseWorkflow = readFileSync(releaseWorkflowPath, "utf8");
  const codeownersPath = join(ROOT, ".github/CODEOWNERS");
  const codeowners = readFileSync(codeownersPath, "utf8");
  const publicPackages = listFiles(join(ROOT, "packages"), path => path.endsWith("package.json"))
    .map(path => ({
      path,
      dir: rel(dirname(path)),
      manifest: JSON.parse(readFileSync(path, "utf8")),
    }))
    .filter(({ manifest }) => !manifest.private);
  for (const { path, dir, manifest } of publicPackages) {
    if (!rootReadme.includes(`\`${manifest.name}\``)) {
      fail(rootReadmePath, `package map is missing '${manifest.name}'`);
    }
    if (!releaseWorkflow.includes(`        ${dir}`)) {
      fail(releaseWorkflowPath, `release package order is missing '${dir}'`);
    }
    if (!codeowners.includes(`/${dir}/`)) {
      fail(codeownersPath, `package ownership is missing '/${dir}/'`);
    }
    if (!existsSync(join(dirname(path), "README.md"))) {
      fail(path, "public package is missing its installed-consumer README");
    }
  }

  for (const relativePath of [
    ".codex-plugin/plugin.json",
    ".claude-plugin/plugin.json",
    ".claude-plugin/marketplace.json",
    ".copilot-plugin/plugin.json",
    ".cursor-plugin/plugin.json",
  ]) {
    const path = join(ROOT, relativePath);
    const source = readFileSync(path, "utf8");
    if (/Mantle sites|ship[^\n"]*Cloudflare/i.test(source)) {
      fail(path, "plugin metadata must describe embeddable, multi-runtime Mantle");
    }
  }
}

checkCoreCloudflareFree();
checkUiTokens();
checkNextFolderImports();
checkKernelAreas();
checkUiControllerImports();
checkFirstPartyLayering();
checkSkillDocsVersioned();
checkRepositoryGuidance();

if (failures.length) {
  console.error("Boundary check failed:");
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log("Boundary check passed.");
