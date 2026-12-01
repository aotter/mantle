#!/usr/bin/env node
// Stable quickstart pin = the newest ## X.Y.Z section in the releases page that is not "in preparation".
// README and docs may run `npx @aotter/mantle@` only at that version. Historical pages are allowlisted.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const releases = "docs/handbook/releases/index.md";
const allow = [/^docs\/handbook\/releases\//, /^docs\/handbook\/guides\/size-and-startup\.md$/];

function stableVersion(markdown) {
  for (const line of markdown.split("\n")) {
    const match = /^## (\d+\.\d+\.\d+)\b(.*)$/.exec(line);
    if (match && !/in preparation/.test(match[2])) return match[1];
  }
  return undefined;
}

function pins(text) {
  return [...text.matchAll(/npx @aotter\/mantle@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/g)].map(match => match[1]);
}

function problems(version, entries) {
  const found = [];
  for (const [path, text] of entries) {
    if (allow.some(pattern => pattern.test(path))) continue;
    for (const pin of pins(text))
      if (pin !== version) found.push(`${path}: npx @aotter/mantle@${pin} (stable is ${version})`);
  }
  return found;
}

function markdownFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : markdownFiles(path);
    return entry.name.endsWith(".md") ? [path] : [];
  });
}

if (process.argv.includes("--self-test")) {
  const version = stableVersion("## 0.2.3 — in preparation\n## 0.2.2 (2026-11-23)\n## 0.2.1 (2026-10-30)\n");
  const bad = problems(version, [
    ["README.md", "npx @aotter/mantle@0.2.1 init my-app"],
    ["docs/handbook/releases/index.md", "npx @aotter/mantle@0.1.2 init"],
    ["docs/handbook/guides/size-and-startup.md", "npx @aotter/mantle@0.2.1 init"],
    [
      "docs/handbook/start/quickstart-worker.md",
      "npx @aotter/mantle@0.2.2 init .\nnpx @aotter/mantle@0.2.3-alpha.4 init",
    ],
  ]);
  if (version !== "0.2.2" || bad.length !== 2 || !bad[0].startsWith("README.md") || !bad[1].includes("0.2.3-alpha.4")) {
    console.error(`check-stable-pin self-test failed\n  version=${version}\n  ${bad.join("\n  ")}`);
    process.exit(1);
  }
  console.log("check-stable-pin: self-test ok");
  process.exit(0);
}

const version = stableVersion(readFileSync(join(root, releases), "utf8"));
if (!version) {
  console.error(`check-stable-pin: no stable section in ${releases}`);
  process.exit(1);
}
const entries = [
  ["README.md", readFileSync(join(root, "README.md"), "utf8")],
  ...markdownFiles(join(root, "docs")).map(file => [relative(root, file), readFileSync(file, "utf8")]),
];
const bad = problems(version, entries);
if (bad.length > 0) {
  console.error(
    `check-stable-pin: ${bad.length} pin(s) differ from stable ${version}\n${bad.map(line => `  ${line}`).join("\n")}`,
  );
  process.exit(1);
}
console.log(`check-stable-pin: quickstart pins match stable ${version}`);
