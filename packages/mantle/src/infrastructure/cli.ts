#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { configureWrangler } from "./wrangler.js";
import { writeArtifacts } from "./artifacts.js";
import { INPUTS_FILE, inputsFingerprint } from "./inputs.js";
import type { Target } from "../domain/model.js";

/**
 * A TypeScript option module imports its siblings as `./db.js`, which TypeScript and Bun resolve to `./db.ts` and
 * Node's type stripping does not: an unresolved relative `.js`/`.mjs` from a `.ts`/`.mts` module tries `.ts`/`.mts`.
 * Bun has no `registerHooks`, and needs none.
 */
let typescriptSiblings = false;
const tsSibling: import("node:module").ResolveHookSync = (specifier, context, next) => {
  try {
    return next(specifier, context);
  } catch (error) {
    const missing = (error as { code?: string }).code === "ERR_MODULE_NOT_FOUND";
    if (!missing || !/^\.\.?\/.*\.m?js$/.test(specifier) || !/\.m?ts$/.test(context.parentURL ?? "")) throw error;
    try {
      return next(specifier.slice(0, -2) + "ts", context);
    } catch {
      throw error;
    }
  }
};

/** Option modules are often .ts, which older Node rejects with a bare "Unknown file extension". */
async function load(path: string) {
  if (!typescriptSiblings) nodeModule.registerHooks?.({ resolve: tsSibling });
  typescriptSiblings = true;
  try {
    return await import(pathToFileURL(resolve(path)).href);
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_UNKNOWN_FILE_EXTENSION")
      throw new Error(
        `Cannot load ${path}: Node ${process.versions.node} does not run TypeScript. Use Node 22.22 or later, as the package engines say.`,
      );
    throw error;
  }
}
const shown = (path: string) => relative(process.cwd(), resolve(path)).replaceAll("\\", "/") || ".";

/**
 * `--migrations <dir>` (#2199): the leading `--` comment of the newest `<dir>/*.sql` by name (numbers compared as
 * numbers) must hold `-- schema.sql sha256: <hex>` of the generated `schema.sql`. A simplification that guards against
 * forgetting a migration, not a wrong one: it reads no SQL, git or database, and editing the newest migration's header bypasses it
 * (ADR-lite #2108, amendment 2026-12-01).
 */
async function missingMigration(dir: string, schema: string, source: string): Promise<string | undefined> {
  const current = createHash("sha256").update(source).digest("hex");
  const line = `-- schema.sql sha256: ${current}`;
  const head = `the generated ${shown(schema)} has sha256 ${current}, but`;
  const help = "`mantle help migrations` says what each change needs.";
  let entries: import("node:fs").Dirent[] = [];
  let exists = true;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOTDIR")
      return `${head} ${shown(dir)} is not a directory. Pass --migrations the migrations directory.`;
    if (code !== "ENOENT") throw error;
    exists = false;
  }
  const newest = entries
    .filter(entry => entry.isFile() && entry.name.endsWith(".sql"))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .at(-1);
  if (!newest)
    return `${head} ${shown(dir)} ${exists ? "holds no .sql migration" : "does not exist"}. Write the first migration, ${shown(join(dir, "0001_<name>.sql"))}, that brings the database to ${shown(schema)}, and put this line in its leading comment:\n${line}\n${help}`;
  const text = (await readFile(join(dir, newest), "utf8")).replace(/^﻿/, "");
  const comment: string[] = [];
  for (const row of text.split("\n")) {
    if (!row.trim()) continue;
    if (!row.trimStart().startsWith("--")) break;
    comment.push(row);
  }
  const recorded = comment.map(row =>
    /^\s*--\s*schema\.sql sha256:\s*([0-9a-f]{64})\s*$/i.exec(row)?.[1]?.toLowerCase(),
  );
  if (recorded.includes(current)) return undefined;
  const file = shown(join(dir, newest));
  const found = recorded.find(Boolean);
  if (!found)
    return `${head} the newest migration, ${file}, records no hash. If ${file} is not applied yet and brings the database to ${shown(schema)}, add this line to its leading comment; otherwise write a migration named to sort after it that does, with this line in its leading comment:\n${line}\n${help}`;
  const digits = newest.match(/^\d+/)?.[0];
  const example = digits
    ? ` (e.g. ${shown(join(dir, `${String(BigInt(digits) + 1n).padStart(digits.length, "0")}_<name>.sql`))})`
    : "";
  return `${head} the newest migration, ${file}, records ${found}. Write the next migration, named to sort after ${file}${example}, that brings the database to the new ${shown(schema)}, and put this line in its leading comment:\n${line}\n${help}`;
}
const targets: readonly Target[] = ["bun-sqlite", "bun-postgres", "cloudflare-d1", "cloudflare-postgres"];
const usage =
  "Usage: mantle help [topic]   (start here: the installed docs, one topic at a time)\n       mantle init [directory] [--dry-run]\n       mantle generate <target> <output-directory> <manifest>... [--check] [--admin] [--site <module>] [--erasure <module>] [--auth <module>]... (one per Better Auth instance) [--wrangler <path>] [--entry <worker entry>] [--outdir <bundle directory>] [--assets <static assets directory>] [--migrations <directory>]\n       mantle bundle <entry> <outdir> [--assets <static assets directory>]\n       mantle describe <target> <manifest>... [--diff <old.json>]";
try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      diff: { type: "string" },
      check: { type: "boolean" },
      admin: { type: "boolean" },
      site: { type: "string" },
      erasure: { type: "string" },
      auth: { type: "string", multiple: true },
      wrangler: { type: "string" },
      entry: { type: "string", default: "src/worker.ts" },
      outdir: { type: "string", default: "dist" },
      assets: { type: "string" },
      migrations: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const named = ["bundle", "generate", "describe", "help", "init"].includes(positionals[0]!)
    ? positionals.shift()!
    : undefined;
  // `-h` prints usage and never runs a command; bare `mantle` starts at help, but options with no positionals stay a usage error.
  const command = values.help ? "usage" : (named ?? (process.argv.length > 2 ? "generate" : "help"));
  if (values.erasure !== undefined && command !== "generate") throw new Error(usage);
  if (command === "usage") console.log(`${usage}\n\nStart with mantle help: the installed docs, one topic at a time.`);
  else if (command === "help") {
    const { help, topicList } = await import("./help.js");
    if (positionals.length > 1) throw new Error(usage);
    console.log(positionals[0] === "topics" ? topicList() : help(positionals[0]));
  } else if (command === "init") {
    if (positionals.length > 1) throw new Error(usage);
    const { init } = await import("./init.js");
    console.log(await init(positionals[0] ?? ".", values["dry-run"]));
  } else if (command === "describe") {
    const target = positionals.shift();
    if (!target || !targets.includes(target as Target) || !positionals.length) throw new Error(usage);
    const { compilePlan, d1Dialect, postgresDialect } = await import("../build/compiler.js");
    const { describeApp, diffApp } = await import("../domain/describe/index.js");
    const sources = await Promise.all(
      positionals.map(async path => ({ sourceId: path, text: await readFile(path, "utf8") })),
    );
    const compiled = await compilePlan(
      { sources },
      target.endsWith("postgres") ? postgresDialect() : d1Dialect,
      "operational",
    );
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.diagnostics, null, 2));
    const report = await describeApp(compiled.plan);
    if (values.diff) {
      const changes = diffApp(JSON.parse(await readFile(values.diff, "utf8")), report);
      console.log(JSON.stringify(changes, null, 2));
    } else console.log(JSON.stringify(report, null, 2));
  } else if (command === "bundle") {
    const [entry, outdir] = positionals;
    if (
      !entry ||
      !outdir ||
      positionals.length !== 2 ||
      values.admin ||
      values.site ||
      values.auth ||
      values.wrangler ||
      values.migrations ||
      values.check
    )
      throw new Error(usage);
    // Wrangler names the command running a custom build; under `wrangler dev` it reruns on every watched change.
    await (await import("./bundle.js")).bundleApp(entry, outdir, values.assets, {
      watch: process.env.WRANGLER_COMMAND === "dev",
    });
  } else {
    const [target, destination, ...paths] = positionals;
    if (!target || !targets.includes(target as Target) || !destination || !paths.length || values.migrations === "")
      throw new Error(usage);
    const migrationsRel =
      values.migrations !== undefined ? relative(resolve(destination), resolve(values.migrations)) : undefined;
    if (
      migrationsRel !== undefined &&
      (migrationsRel === "" ||
        (migrationsRel !== ".." && !migrationsRel.startsWith(`..${sep}`) && !isAbsolute(migrationsRel)))
    )
      throw new Error(
        `--migrations ${shown(values.migrations!)} must not be inside or equal to the generate output directory (${shown(destination)}).`,
      );
    // A shell leaves an unmatched glob as is; say what is missing instead of ENOENT.
    for (const path of paths)
      if (/[*?]/.test(path) && !existsSync(path))
        throw new Error(
          `No manifest matches ${path}. Add one (mantle help four-atoms, mantle help manifest), then run generate again.`,
        );
    const sources = await Promise.all(
      paths.map(async path => ({ sourceId: path, text: await readFile(path, "utf8") })),
    );
    // Read plain options without constructing Better Auth, which can touch the database.
    // One --auth per Better Auth instance; their tables are merged into one migration.
    const auth = await Promise.all(
      (values.auth ?? []).map(async path => {
        const loaded = await load(path);
        const options = loaded.authOptions?.(new Proxy({}, { get: () => undefined })) ?? loaded.auth?.options;
        if (!options)
          throw new Error(`${path} must export \`authOptions(env)\` (or \`auth\`, a betterAuth() instance).`);
        return options;
      }),
    );
    let erasureModule: string | undefined;
    if (values.erasure !== undefined) {
      const path = relative(resolve(destination), resolve(values.erasure));
      if (!path.startsWith(`..${sep}`) || !/\.[cm]?[jt]s$/.test(path))
        throw new Error("--erasure expects a JS or TS module outside the generated directory.");
      const emitted = path.replace(/ts$/, "js");
      if (emitted !== path && existsSync(resolve(destination, emitted)))
        throw new Error(
          `--erasure ${values.erasure} is shadowed by ${emitted}. Remove the sibling or select it explicitly.`,
        );
      if (!existsSync(values.erasure) || typeof (await load(values.erasure)).erase !== "function")
        throw new Error(
          `--erasure ${values.erasure} must export a function named erase (mantle help account-erasure).`,
        );
      erasureModule = emitted.split(sep).join("/");
    }
    const site = values.site ? (await load(values.site)).siteDefaults : undefined;
    if (values.site && !site) throw new Error(`${values.site} must export siteDefaults.`);
    const { generateFromSources } = await (auth.length ? import("./generateAuth.js") : import("./generate.js"));
    const result = await generateFromSources({
      target: target as Target,
      sources: { sources },
      erasureModule,
      admin: values.admin,
      auth,
      site,
    });
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics, null, 2));
    for (const warning of result.warnings ?? []) console.warn(`warning: ${warning}`);
    const read = [
      ...paths,
      ...(values.erasure ? [values.erasure] : []),
      ...(values.auth ?? []),
      ...(values.site ? [values.site] : []),
    ];
    const schema = join(destination, "schema.sql");
    const hadSchema = existsSync(schema);
    // Hashed from the generated bytes, so --check judges the schema.sql it expects, stale on disk or not; read before
    // writing, so a failed read leaves no half-written output.
    const migration =
      values.migrations === undefined
        ? undefined
        : await missingMigration(values.migrations, schema, result.files["schema.sql"]!);
    const changed = await writeArtifacts(
      destination,
      { ...result.files, [INPUTS_FILE]: inputsFingerprint(destination, read, target) },
      values.check,
    );
    if (migration && !values.check) console.warn(`warning: ${migration}`);
    // A hint, not a classification (ADR-lite #2108): generate cannot see the databases built from the earlier file.
    // `changed` holds join(destination, name), as writeArtifacts builds it, so `schema` compares equal.
    // --migrations replaces it: a matching header means the migration is written.
    if (!values.check && values.migrations === undefined && hadSchema && changed.includes(schema)) {
      const path = shown(schema);
      console.warn(
        `warning: ${path} changed. Databases built from the earlier ${path} do not change: generate and the runtime run no DDL. If \`git diff -- ${path}\` shows a change, write a migration from that diff and apply it with your own tooling; \`mantle help migrations\` says what each change needs and when to apply it, since a tightening change waits until the new code is live.`,
      );
    }
    // After writing: the entry's imports of generated modules only resolve once they exist.
    for (const warning of await (await import("./mounts.js")).unmountedWarnings(
      values.entry!,
      destination,
      result.files,
    ))
      console.warn(`warning: ${warning}`);
    if (target.startsWith("cloudflare-")) {
      const wrangler =
        values.wrangler ?? ["wrangler.jsonc", "wrangler.json", "wrangler.toml"].find(existsSync) ?? "wrangler.jsonc";
      const assets = values.admin ? (values.assets ?? join(values.outdir!, "client")) : undefined;
      const publicFetchRequired = auth.some(options =>
        options.plugins?.some((plugin: { id: string }) => plugin.id === "oauth-provider" || plugin.id === "cimd"),
      );
      if (
        configureWrangler(
          wrangler,
          values.entry!,
          values.outdir!,
          destination,
          values.check,
          assets,
          publicFetchRequired,
        )
      )
        changed.push(wrangler);
    }
    if (values.check && (changed.length || migration))
      throw new Error(
        [
          ...(changed.length
            ? [`Generated output is stale. Run mantle generate with the same options:\n${changed.join("\n")}`]
            : []),
          ...(migration ? [migration] : []),
        ].join("\n\n"),
      );
    if (!values.check)
      console.log(
        `Commit generated output and Wrangler config edits; keep dist/ untracked. Add to .gitattributes: ${JSON.stringify(relative(process.cwd(), resolve(destination)).replaceAll("\\", "/") + "/**")} linguist-generated=true`,
      );
    // A contract, not a to-do: the CLI does not read the app's handlers; tsc checks them against Handlers.
    if (!values.check && result.refProcedures.length)
      console.log(
        `Ref Procedures need these Handlers keys (tsc --noEmit checks them; pass them at store(db, caller, { handlers })): ${result.refProcedures.map(name => JSON.stringify(name)).join(", ")}`,
      );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
