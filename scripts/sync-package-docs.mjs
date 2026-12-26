#!/usr/bin/env node
// Invoked by packages/mantle pre/postpack with cwd = the package dir. Ships the handbook (`mantle help` reads it), the examples and the plugin skill.
import { cpSync, rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const packageRoot = process.cwd();
if (packageRoot !== resolve(repoRoot, "packages/mantle"))
  throw new Error("sync-package-docs must run from packages/mantle");
const target = resolve(packageRoot, "docs");
const DEPLOY_EXAMPLES = ["purchasing", "mcp-backoffice", "inventory-shop"];
const SHIPPED = [
  "handbook",
  "examples/README.md",
  "examples/generated-web",
  "examples/app-shell",
  "examples/recipes",
  "examples/club-events",
  "examples/rate-card",
  ...DEPLOY_EXAMPLES.map(name => `examples/${name}`),
  "examples/frontend-mcp-app",
];
// Runnable docs may have been installed or run locally; never publish that state.
const LOCAL = ["node_modules", ".wrangler", ".dev.vars", "pnpm-lock.yaml", "generated", "dist"];

rmSync(target, { recursive: true, force: true });
rmSync(resolve(packageRoot, "skills"), { recursive: true, force: true });
if (!process.argv.includes("--clean")) {
  for (const path of SHIPPED) {
    cpSync(resolve(repoRoot, "docs", path), resolve(target, path), {
      recursive: true,
      filter: p => !LOCAL.includes(basename(p)),
    });
  }
  const { version } = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8"));
  for (const name of DEPLOY_EXAMPLES) {
    const path = `docs/examples/${name}`;
    const readme = resolve(target, "examples", name, "README.md");
    const repo = "https://github.com/aotter/mantle";
    const button = `[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=${repo}/tree/main/${path})`;
    const source = `[Open the Cloudflare deploy instructions](${repo}/blob/v${version}/${path}/README.md)`;
    const note = "\n\nThe repository's deploy button becomes available once this directory is on `main`.";
    const text = readFileSync(readme, "utf8");
    // a README whose button no longer matches would otherwise ship the untagged `tree/main` button silently
    if (text.split(button).length !== 2)
      throw new Error(`sync-package-docs: ${name}/README.md has no single deploy button`);
    writeFileSync(readme, text.replace(button, source).replace(note, ""));
  }
  cpSync(resolve(repoRoot, "skills"), resolve(packageRoot, "skills"), {
    recursive: true,
    filter: p => !LOCAL.includes(basename(p)),
  });
  // npm pack always drops .gitignore; ship the shell's as `gitignore`, and `mantle init` writes it back as .gitignore.
  cpSync(resolve(repoRoot, "docs/examples/app-shell/.gitignore"), resolve(target, "examples/app-shell/gitignore"));
  const sources = ["scripts/postgres-adapter.ts"];
  for (const source of sources) {
    const destination = resolve(target, "source", source);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, readFileSync(resolve(packageRoot, source), "utf8"));
  }
  const adapter = resolve(target, "handbook/guides/postgres-adapters.md");
  writeFileSync(
    adapter,
    readFileSync(adapter, "utf8").replace(
      "../../../packages/mantle/scripts/postgres-adapter.ts",
      "../../source/scripts/postgres-adapter.ts",
    ),
  );
}
