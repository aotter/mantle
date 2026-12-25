import { expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, delimiter } from "node:path";
import { parse } from "jsonc-parser";

const base = resolve(import.meta.dir, "..");
const cli = join(base, "dist/infrastructure/cli.js");
const manifest = join(base, "tests/apps/purchase.yaml");

const runNode = async (args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv }) => {
  const env = options.env
    ? Object.fromEntries(
        Object.entries(options.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      )
    : undefined;
  const proc = Bun.spawn(["node", ...args], { cwd: options.cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { status, stdout, stderr };
};

const execNode = async (args: string[], options: { cwd: string }) => {
  const result = await runNode(args, options);
  if (result.status !== 0) throw new Error(`node ${args.join(" ")} failed (${result.status}): ${result.stderr}`);
  return result.stdout;
};

const generate = (cwd: string, ...args: string[]) =>
  execNode([cli, "generate", "cloudflare-d1", "generated", manifest, ...args], { cwd });

test.concurrent("generate lists the Handlers keys ref Procedures need once, and not under --check", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-cli-handlers-"));
  try {
    const names = ["send-email", "app.notify"];
    const source = join(dir, "refs.yaml");
    await writeFile(
      source,
      names
        .map(name =>
          JSON.stringify({
            apiVersion: "cms.mantle.aotter.net/v2",
            kind: "Procedure",
            metadata: { name },
            spec: { input: { type: "object" }, output: { type: "object" }, handler: { ref: "app.handler" } },
          }),
        )
        .join("\n---\n"),
    );
    const output = await execNode([cli, "generate", "bun-sqlite", "generated", source], { cwd: dir });
    expect(JSON.parse(await readFile(join(dir, "generated/.mantle-inputs.json"), "utf8")).target).toBe("bun-sqlite"); // mantle bundle builds only Admin for it
    const line = output.trim().split("\n").at(-1)!;
    expect(
      line.startsWith(
        "Ref Procedures need these Handlers keys (tsc --noEmit checks them; pass them at store(db, caller, { handlers })): ",
      ),
    ).toBe(true);
    for (const name of names) expect(line).toContain(JSON.stringify(name));
    expect(output).not.toContain("implement");
    // --check is the CI path: an unchanged tree prints nothing about handlers.
    expect(await execNode([cli, "generate", "bun-sqlite", "generated", source, "--check"], { cwd: dir })).not.toContain(
      "Handlers",
    );
    expect(await generate(dir)).not.toContain("Ref Procedures");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test.concurrent("generate points to mantle help migrations only when an existing schema.sql changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-cli-schema-"));
  try {
    const source = join(dir, "notes.yaml");
    const notes = (properties: object) =>
      writeFile(
        source,
        JSON.stringify({
          apiVersion: "cms.mantle.aotter.net/v2",
          kind: "Schema",
          metadata: { name: "notes" },
          spec: { title: "Notes", schema: { type: "object", required: ["label"], properties } },
        }),
      );
    const run = (...args: string[]) =>
      runNode([cli, "generate", "bun-sqlite", "generated", source, ...args], { cwd: dir });
    const hint = "warning: generated/schema.sql changed. Databases built from the earlier generated/schema.sql";
    const quiet = (r: Awaited<ReturnType<typeof run>>) => [r.status, r.stderr.includes(hint)];
    await notes({ label: { type: "string" } });
    expect(quiet(await run())).toEqual([0, false]); // a first generation has no earlier database
    expect(quiet(await run())).toEqual([0, false]); // unchanged
    await notes({ label: { type: "string" }, body: { type: "string" } });
    const check = await run("--check");
    expect(quiet(check)).toEqual([1, false]); // --check reports staleness only
    const changed = await run();
    expect(changed.status).toBe(0);
    expect(changed.stderr).toContain(
      `${hint} do not change: generate and the runtime run no DDL. If \`git diff -- generated/schema.sql\` shows a change, write a migration from that diff and apply it with your own tooling; \`mantle help migrations\` says what each change needs and when to apply it, since a tightening change waits until the new code is live.`,
    );
    expect(quiet(await run())).toEqual([0, false]); // once per change
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test.concurrent("generate --migrations fails --check until the newest migration records the schema.sql hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-cli-migrations-"));
  try {
    const source = join(dir, "notes.yaml");
    const notes = (properties: object) =>
      writeFile(
        source,
        JSON.stringify({
          apiVersion: "cms.mantle.aotter.net/v2",
          kind: "Schema",
          metadata: { name: "notes" },
          spec: {
            title: "Notes",
            schema: { type: "object", required: ["label"], properties },
          },
        }),
      );
    const run = (...args: string[]) =>
      runNode([cli, "generate", "bun-sqlite", "generated", source, ...args], { cwd: dir });
    const sha = async () =>
      createHash("sha256")
        .update(await readFile(join(dir, "generated/schema.sql")))
        .digest("hex");
    const hint = "warning: generated/schema.sql changed.";
    await notes({ label: { type: "string" } });
    expect((await run()).status).toBe(0);
    expect((await run("--check", "--migrations", "migrations")).stderr).toContain("migrations does not exist");
    await writeFile(join(dir, "file"), "");
    expect((await run("--check", "--migrations", "file")).stderr).toContain("file is not a directory");
    const sameDir = await run("--check", "--migrations", "generated");
    expect(sameDir.status).toBe(1);
    expect(sameDir.stderr).toContain("must not be inside or equal to the generate output directory");
    const nestedDir = await run("--check", "--migrations", "generated/migrations");
    expect(nestedDir.status).toBe(1);
    expect(nestedDir.stderr).toContain("must not be inside or equal to the generate output directory");
    const siblingDir = await run("--check", "--migrations", "generated-migrations");
    expect(siblingDir.status).toBe(1);
    expect(siblingDir.stderr).toContain("generated-migrations does not exist");
    await mkdir(join(dir, "migrations/x.sql"), { recursive: true }); // a directory, not a migration
    const empty = await run("--check", "--migrations", "migrations");
    expect(empty.status).toBe(1);
    expect(empty.stderr).toContain("migrations holds no .sql migration");
    expect(empty.stderr).toContain("migrations/0001_<name>.sql");
    // A BOM, upper-case hex and CRLF are accepted.
    await writeFile(
      join(dir, "migrations/0001_baseline.sql"),
      `\uFEFF-- schema.sql sha256: ${(await sha()).toUpperCase()}\r\n`,
    );
    expect((await run("--check", "--migrations", "migrations")).status).toBe(0);
    await notes({ label: { type: "string" }, body: { type: "string" } });
    // --check hashes the schema.sql it would write, so a stale file on disk does not hide the gap.
    const stale = await run("--check", "--migrations", "migrations");
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("Generated output is stale");
    expect(stale.stderr).toContain("the newest migration, migrations/0001_baseline.sql, records ");
    const written = await run("--migrations", "migrations");
    expect(written.status).toBe(0);
    const header = `-- schema.sql sha256: ${await sha()}`;
    expect(written.stderr).toContain(`warning: the generated generated/schema.sql has sha256 ${await sha()}`);
    expect(written.stderr).toContain(
      "named to sort after migrations/0001_baseline.sql (e.g. migrations/0002_<name>.sql)",
    );
    expect(written.stderr).toContain(`\n${header}\n`);
    expect(written.stderr).not.toContain(hint); // one warning, not both
    expect((await run("--migrations", "migrations")).stderr).toContain(`\n${header}\n`); // every run until it is written
    expect((await run("--migrations=")).stderr).toContain("Usage: mantle");
    const missing = await run("--check", "--migrations", "migrations");
    expect([missing.status, missing.stderr.includes(`\n${header}\n`)]).toEqual([1, true]);
    expect(missing.stderr).not.toContain("Generated output is stale");
    await writeFile(join(dir, "migrations/0002_body.sql"), "ALTER TABLE notes ADD COLUMN body TEXT;\n");
    expect((await run("--check", "--migrations", "migrations")).stderr).toContain(
      `records no hash. If migrations/0002_body.sql is not applied yet and brings the database to generated/schema.sql, add this line to its leading comment; otherwise write a migration named to sort after it that does, with this line in its leading comment:\n${header}\n`,
    );
    // The header may follow another comment line, as `wrangler d1 migrations create` writes one; not after SQL.
    await writeFile(
      join(dir, "migrations/0002_body.sql"),
      `-- Migration number: 0002\nALTER TABLE notes ADD COLUMN body TEXT;\n${header}\n`,
    );
    expect((await run("--check", "--migrations", "migrations")).status).toBe(1);
    await writeFile(
      join(dir, "migrations/0002_body.sql"),
      `-- Migration number: 0002\n\n  --  schema.sql sha256: ${(await sha()).toUpperCase()}  \nALTER TABLE notes ADD COLUMN body TEXT;\n`,
    );
    expect((await run("--check", "--migrations", "migrations")).status).toBe(0); // a blank line and loose spacing are fine
    await writeFile(join(dir, "migrations/0002_body.sql"), `\n${header}\nALTER TABLE notes ADD COLUMN body TEXT;\n`);
    const passed = await run("--check", "--migrations", "migrations");
    expect([passed.status, passed.stderr]).toEqual([0, ""]);
    expect((await run("--migrations", "migrations")).stderr).toBe("");
    // Names compare numbers as numbers: 9_ sorts after 0002_, and 10_ after 9_.
    await writeFile(join(dir, "migrations/9_x.sql"), "-- schema.sql sha256: " + "0".repeat(64) + "\n");
    expect((await run("--check", "--migrations", "migrations")).stderr).toContain(
      "named to sort after migrations/9_x.sql (e.g. migrations/10_<name>.sql)",
    );
    await writeFile(join(dir, "migrations/10_x.sql"), `${header}\n`);
    expect((await run("--check", "--migrations", "migrations")).status).toBe(0);
    // Without the option nothing changes: --check judges staleness only.
    await notes({ label: { type: "string" } });
    expect((await run()).stderr).toContain(hint);
    expect((await run("--check")).status).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);

test.concurrent("generate creates valid Wrangler config; edits preserve unrelated keys, comments and idempotence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-cli-"));
  try {
    expect(await generate(dir)).toContain("Set name and compatibility_date");
    const config = parse(await readFile(join(dir, "wrangler.jsonc"), "utf8"));
    expect(config).toEqual({
      name: "your-worker-name",
      compatibility_date: "2026-09-28",
      compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
      main: "dist/worker/worker.js",
      no_bundle: true,
      find_additional_modules: true,
      base_dir: "dist/worker",
      rules: [{ type: "ESModule", globs: ["**/*.js"], fallthrough: true }],
      build: { command: "mantle bundle src/worker.ts dist", watch_dir: ["src", "generated"] },
    });
    const original =
      '{\r\n\t// keep this comment\r\n\t"name": "existing", // same line\r\n\t"vars": { "VALUE": "untouched" },\r\n\t"d1_databases": [{ "binding": "DB", "database_id": "id" }],\r\n\t"compatibility_flags": ["other_flag" /* keep flag comment */],\r\n\t"main": "old.ts",\r\n\t"rules": [{ "type": "Text", "globs": ["**/*.md"] }, { "globs": ["**/*.js"], /* keep rule comment */ "fallthrough": true, "type": "ESModule" }],\r\n\t"build": { "cwd": "app" },\r\n}\r\n';
    await writeFile(join(dir, "wrangler.jsonc"), original);
    await generate(dir, "--entry", "worker/index.ts", "--outdir", "build");
    const edited = await readFile(join(dir, "wrangler.jsonc"), "utf8");
    for (const line of original.split("\r\n").filter(line => /keep this|name|vars|d1_databases|rules/.test(line)))
      expect(edited).toContain(line);
    expect(edited).not.toMatch(/(?<!\r)\n/);
    expect(edited).toContain("/* keep flag comment */");
    const updated = parse(edited);
    expect(updated.compatibility_flags).toEqual(["other_flag", "nodejs_compat", "global_fetch_strictly_public"]);
    expect(updated.main).toBe("build/worker/index.js");
    expect(updated.build).toEqual({
      cwd: "app",
      command: "mantle bundle worker/index.ts build",
      watch_dir: ["worker", "generated"],
    });
    expect(updated.rules).toEqual([
      { type: "Text", globs: ["**/*.md"] },
      { type: "ESModule", globs: ["**/*.js"], fallthrough: true },
    ]);
    await generate(dir, "--entry", "worker/index.ts", "--outdir", "build");
    expect(await readFile(join(dir, "wrangler.jsonc"), "utf8")).toBe(edited);
    await rename(join(dir, "wrangler.jsonc"), join(dir, "wrangler.json"));
    await generate(dir, "--entry", "worker/index.ts", "--outdir", "build");
    expect(await readFile(join(dir, "wrangler.json"), "utf8")).toBe(edited);
    expect(await readFile(join(dir, "wrangler.jsonc"), "utf8").catch(() => undefined)).toBeUndefined();
    await mkdir(join(dir, "config"));
    for (const [name, version] of [
      ["wrangler", "4.0.0"],
      ["miniflare", "4.20260102.0"],
      ["workerd", "1.20260102.0"],
    ] as const) {
      await mkdir(join(dir, "node_modules", name), { recursive: true });
      await writeFile(join(dir, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
    }
    await generate(dir, "--wrangler", "config/worker.jsonc");
    const nested = parse(await readFile(join(dir, "config/worker.jsonc"), "utf8"));
    expect(nested.compatibility_date).toBe("2026-01-02");
    expect(nested.main).toBe("../dist/worker/worker.js");
    expect(nested.build).toEqual({
      command: "mantle bundle src/worker.ts dist",
      watch_dir: ["../src", "../generated"],
    });
    await writeFile(join(dir, "wrangler.jsonc"), '{"name": "bad",');
    const failed = await runNode([cli, "generate", "cloudflare-d1", "generated", manifest], { cwd: dir });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("valid JSONC");
    expect(await readFile(join(dir, "wrangler.jsonc"), "utf8")).toBe('{"name": "bad",');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test.concurrent.each(["cloudflare-d1", "cloudflare-postgres"])(
  "%s repairs public fetch flags and checks environment overrides without writing",
  async target => {
    const dir = await mkdtemp(join(tmpdir(), "next-public-fetch-"));
    try {
      const args = [cli, "generate", target, "generated", manifest];
      await execNode(args, { cwd: dir });
      const path = join(dir, "wrangler.jsonc"),
        config = parse(await readFile(path, "utf8"));
      config.compatibility_flags = ["nodejs_compat", "other_flag"];
      config.env = {
        production: { compatibility_flags: ["nodejs_compat", "production_flag"] },
        preview: { vars: { KEEP: "value" } },
      };
      const original = JSON.stringify(config);
      await writeFile(path, original);
      expect((await runNode([...args, "--check"], { cwd: dir })).status).toBe(1);
      expect(await readFile(path, "utf8")).toBe(original);
      await execNode(args, { cwd: dir });
      const repaired = parse(await readFile(path, "utf8"));
      expect(repaired.compatibility_flags).toEqual(["nodejs_compat", "other_flag", "global_fetch_strictly_public"]);
      expect(repaired.env.production.compatibility_flags).toEqual([
        "nodejs_compat",
        "production_flag",
        "global_fetch_strictly_public",
      ]);
      expect(repaired.env.preview).toEqual(config.env.preview);
      expect((await runNode([...args, "--check"], { cwd: dir })).status).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.concurrent("generate --auth under Node loads the PostgreSQL handbook's src/auth.ts, which imports ./db.js", async () => {
  // Under the gitignored .generated directory: the page's imports (@aotter/mantle, better-auth, postgres) resolve here.
  await mkdir(join(base, "tests/apps/.generated"), { recursive: true });
  const dir = await mkdtemp(join(base, "tests/apps/.generated/auth-node-"));
  try {
    const page = await readFile(join(base, "../../docs/handbook/cloudflare/postgres-hyperdrive.md"), "utf8");
    await mkdir(join(dir, "src"));
    for (const [, code, name] of page.matchAll(/^```ts\n(\/\/ (src\/(?:db|auth)\.ts)[\s\S]*?)^```$/gm))
      await writeFile(join(dir, name!), code!);
    expect(await readFile(join(dir, "src/auth.ts"), "utf8")).toContain('import { requestDb } from "./db.js";');
    const run = (auth: string) =>
      runNode([cli, "generate", "cloudflare-postgres", "generated", manifest, "--auth", auth], { cwd: dir });
    const generated = await run("src/auth.ts");
    expect(generated.stderr).not.toContain("Cannot find module");
    expect(generated.status).toBe(0);
    expect(await readFile(join(dir, "generated/schema.sql"), "utf8")).toContain('CREATE TABLE IF NOT EXISTS "user"');
    // A sibling that exists under neither extension still fails with the specifier the module wrote.
    await writeFile(join(dir, "src/missing.ts"), 'import "./nope.js";\nexport const authOptions = () => ({});\n');
    const missing = await run("src/missing.ts");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("src/nope.js");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test.concurrent("explicit private fetch routing survives without OAuth and conflicts fail without rewriting config", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-private-fetch-"));
  try {
    const path = join(dir, "wrangler.jsonc"),
      auth = join(dir, "auth.mjs");
    for (const inEnvironment of [false, true]) {
      await writeFile(
        auth,
        `export const authOptions = () => ({ plugins: [{ id: "${inEnvironment ? "cimd" : "oauth-provider"}" }, { id: "mantle-oauth-grant-revocation" }] });`,
      );
      const flags = { compatibility_flags: ["global_fetch_private_origin"] };
      await writeFile(path, JSON.stringify(inEnvironment ? { env: { production: flags } } : flags));
      await generate(dir);
      const original = await readFile(path, "utf8"),
        config = parse(original);
      expect((inEnvironment ? config.env.production : config).compatibility_flags).toEqual([
        "global_fetch_private_origin",
        "nodejs_compat",
      ]);
      const failed = await runNode([cli, "generate", "cloudflare-d1", "generated", manifest, "--auth", auth], {
        cwd: dir,
      });
      expect(failed.status).toBe(1);
      expect(failed.stderr).toContain("global_fetch_private_origin");
      expect(await readFile(path, "utf8")).toBe(original);
    }
    const contradictory = JSON.stringify({
      compatibility_flags: ["global_fetch_private_origin", "global_fetch_strictly_public"],
    });
    await writeFile(path, contradictory);
    expect((await runNode([cli, "generate", "cloudflare-d1", "generated", manifest], { cwd: dir })).status).toBe(1);
    expect(await readFile(path, "utf8")).toBe(contradictory);
    const malformed = JSON.stringify({ env: { production: { compatibility_flags: "nodejs_compat" } } });
    await writeFile(path, malformed);
    const invalid = await runNode([cli, "generate", "cloudflare-d1", "generated", manifest], { cwd: dir });
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("env.production.compatibility_flags must be an array of strings");
    expect(await readFile(path, "utf8")).toBe(malformed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test.concurrent("every shipped Cloudflare example enables public fetch routing", async () => {
  const examples = resolve(base, "../../docs/examples");
  for (const example of await readdir(examples, { withFileTypes: true })) {
    if (!example.isDirectory()) continue;
    for (const file of await readdir(join(examples, example.name))) {
      if (!/^wrangler\.jsonc?$/.test(file)) continue;
      const path = join(examples, example.name, file);
      const config = parse(await readFile(path, "utf8"));
      expect(config.compatibility_flags, path).toContain("global_fetch_strictly_public");
      for (const [name, environment] of Object.entries(config.env ?? {}) as [
        string,
        { compatibility_flags?: string[] },
      ][]) {
        if (environment.compatibility_flags !== undefined)
          expect(environment.compatibility_flags, `${path}: env.${name}`).toContain("global_fetch_strictly_public");
      }
    }
  }
});

test.concurrent("generate leaves Wrangler TOML untouched and prints the exact build keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-toml-"));
  try {
    const original = '# keep\nname = "existing"\nmain = "src/worker.ts"\n';
    await writeFile(join(dir, "wrangler.toml"), original);
    const instructions = await generate(dir);
    expect(await readFile(join(dir, "wrangler.toml"), "utf8")).toBe(original);
    for (const key of [
      'main = "dist/worker/worker.js"',
      "no_bundle = true",
      "find_additional_modules = true",
      'base_dir = "dist/worker"',
      'compatibility_flags = ["nodejs_compat","global_fetch_strictly_public"]',
      "[[rules]]",
      "fallthrough = true",
      'command = "mantle bundle src/worker.ts dist"',
      'watch_dir = ["src","generated"]',
    ])
      expect(instructions).toContain(key);
    expect(
      (
        await runNode([cli, "generate", "cloudflare-postgres", "generated", manifest, "--wrangler", "wrangler.toml"], {
          cwd: dir,
        })
      ).status,
    ).toBe(0);
    expect(await readFile(join(dir, "wrangler.toml"), "utf8")).toBe(original);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test.concurrent("generate --admin wires fresh assets, preserves explicit routing, and repairs environment directories", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-cli-assets-"));
  try {
    await writeFile(
      join(dir, "wrangler.jsonc"),
      '{ "name": "app", "assets": { "directory": "node_modules/old", "binding": "ASSETS", "run_worker_first": true } }',
    );
    await generate(dir, "--admin");
    const config = parse(await readFile(join(dir, "wrangler.jsonc"), "utf8"));
    expect(config.assets).toEqual({
      directory: "dist/client",
      binding: "ASSETS",
      run_worker_first: true,
      html_handling: "none",
    });
    expect(config.build.command).toBe("mantle bundle src/worker.ts dist");
    await generate(dir, "--admin", "--assets", "public");
    const custom = parse(await readFile(join(dir, "wrangler.jsonc"), "utf8"));
    expect(custom.assets.directory).toBe("public");
    expect(custom.build.command).toBe("mantle bundle src/worker.ts dist --assets public");
    await writeFile(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({ name: "fresh", env: { production: { assets: { directory: "stale" } } } }),
    );
    await generate(dir, "--admin");
    const fresh = parse(await readFile(join(dir, "wrangler.jsonc"), "utf8"));
    expect(fresh.assets).toEqual({
      directory: "dist/client",
      binding: "ASSETS",
      run_worker_first: ["/*", "!/admin/assets/*", "!/assets/*"],
      html_handling: "none",
    });
    expect(fresh.env.production.assets).toEqual(fresh.assets);
    await generate(dir, "--admin", "--check");
    await writeFile(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({
        name: "custom",
        assets: { binding: "MY_FILES", run_worker_first: false, html_handling: "auto-trailing-slash" },
      }),
    );
    await generate(dir, "--admin");
    expect(parse(await readFile(join(dir, "wrangler.jsonc"), "utf8")).assets).toEqual({
      directory: "dist/client",
      binding: "MY_FILES",
      run_worker_first: false,
      html_handling: "auto-trailing-slash",
    });
    await writeFile(
      join(dir, "wrangler.jsonc"),
      JSON.stringify({ name: "static-first", assets: { directory: "public", binding: "ASSETS" } }),
    );
    await generate(dir, "--admin", "--assets", "public");
    expect(parse(await readFile(join(dir, "wrangler.jsonc"), "utf8")).assets).toEqual({
      directory: "public",
      binding: "ASSETS",
    });
    await writeFile(join(dir, "wrangler.jsonc"), '{ "name": "api" }');
    await generate(dir);
    expect(parse(await readFile(join(dir, "wrangler.jsonc"), "utf8")).assets).toBeUndefined();
    await rm(join(dir, "wrangler.jsonc"));
    await writeFile(join(dir, "wrangler.toml"), 'name = "app"\n');
    expect(await generate(dir, "--admin")).toContain(
      '[assets]\ndirectory = "dist/client"\nbinding = "ASSETS"\nrun_worker_first = ["/*","!/admin/assets/*","!/assets/*"]\nhtml_handling = "none"',
    );
    expect(await readFile(resolve(base, "../../docs/handbook/cloudflare/service-entry.md"), "utf8")).toContain(
      "Existing blocks keep their binding and routing",
    );
    expect(await readFile(resolve(base, "../../docs/handbook/start/project-and-cli.md"), "utf8")).toContain(
      "existing blocks keep their binding/routing",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test.skipIf(!process.env.MANTLE_NATIVE_TESTS)(
  "workspace consumer bin: plain Wrangler deploy/dev run the split build",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "next-workers-"));
    try {
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ private: true, type: "module", dependencies: { "@aotter/mantle": `link:${base}` } }),
      );
      execFileSync("pnpm", ["install", "--offline"], { cwd: dir, stdio: "pipe" });
      const bin = join(dir, "node_modules/.bin/mantle");
      await mkdir(join(dir, "src"));
      await writeFile(
        join(dir, "src/worker.ts"),
        `export { default } from ${JSON.stringify(join(base, "tests/apps/auth/worker.ts"))};`,
      );
      execFileSync(bin, ["generate", "cloudflare-d1", "generated", manifest], { cwd: dir, stdio: "pipe" });
      await mkdir(join(dir, "config"));
      execFileSync(bin, ["generate", "cloudflare-d1", "generated", manifest, "--wrangler", "config/worker.jsonc"], {
        cwd: dir,
        stdio: "pipe",
      });
      const env = {
        ...process.env,
        PATH: join(dir, "node_modules/.bin") + delimiter + process.env.PATH,
        WRANGLER_SEND_METRICS: "false",
      };
      const wrangler = join(base, "node_modules/wrangler/bin/wrangler.js");
      const dry = execFileSync(
        "node",
        [wrangler, "deploy", "--config", "config/worker.jsonc", "--dry-run", "--outdir", "out"],
        { cwd: dir, env, encoding: "utf8", timeout: 60_000 },
      );
      expect(dry).toContain("mantle bundle src/worker.ts dist");
      expect(dry).toMatch(/chunks\/.*\.js/);
      expect(dry).toContain("dry-run");
      const worker = spawn(
        "node",
        [wrangler, "dev", "--config", "config/worker.jsonc", "--local", "--port", "0", "--inspector-port", "0"],
        { cwd: dir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      const exited = once(worker, "exit");
      let log = "";
      worker.stdout.on("data", chunk => {
        log += chunk;
      });
      worker.stderr.on("data", chunk => {
        log += chunk;
      });
      try {
        let url: string | undefined;
        for (let attempt = 0; attempt < 100; attempt++) {
          url = log.match(/Ready on (http:\/\/[^\s]+)/)?.[1];
          if (url || worker.exitCode !== null) break;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        expect(url, log).toBeDefined();
        expect(log).toContain("mantle bundle src/worker.ts dist");
        expect(execFileSync("curl", ["--fail", "--silent", `${url}/public`], { encoding: "utf8", timeout: 5000 })).toBe(
          "public",
        );
      } finally {
        try {
          process.kill(-worker.pid!, "SIGTERM");
        } catch {}
        await exited;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.concurrent("bundle refuses stale generated output: a failed build, or under wrangler dev one line and exit 0 without Worker output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-cli-stale-"));
  try {
    const source = join(dir, "app.yaml");
    await writeFile(source, await readFile(manifest, "utf8"));
    await execNode([cli, "generate", "cloudflare-d1", "generated", source], { cwd: dir });
    await mkdir(join(dir, "src"));
    await writeFile(
      join(dir, "src/worker.ts"),
      'import * as generated from "../generated/generated.js";\nexport default { fetch: () => new Response(String(Object.keys(generated))) };\n',
    );
    await mkdir(join(dir, "dist/worker"), { recursive: true });
    await writeFile(join(dir, "dist/worker/worker.js"), "export default {};\n");
    await writeFile(source, `${await readFile(source, "utf8")}\n# edited\n`);
    const bundle = (env: NodeJS.ProcessEnv) =>
      runNode([cli, "bundle", "src/worker.ts", "dist"], {
        cwd: dir,
        env: { ...process.env, WRANGLER_COMMAND: undefined, ...env },
      });
    for (const command of [undefined, "types", "deploy"]) {
      const failed = await bundle({ WRANGLER_COMMAND: command });
      expect(failed.status).toBe(1);
      expect(failed.stderr.trim()).toBe(
        "Generated output in generated is stale (app.yaml changed). Run your generate script (mantle generate ...) and rebuild.",
      );
    }
    expect(await readFile(join(dir, "dist/worker/worker.js"), "utf8")).toBe("export default {};\n");
    const dev = await bundle({ WRANGLER_COMMAND: "dev" });
    expect(dev.status).toBe(0);
    expect(dev.stdout).toBe("");
    expect(dev.stderr.trim().split("\n")).toEqual([
      `Generated output in generated is stale (app.yaml changed). Run your generate script (mantle generate ...). ${join("dist", "worker")} is removed, so Wrangler reports its entry missing; a running wrangler dev holds requests and rebuilds when generated changes.`,
    ]);
    expect((await readdir(dir)).includes("dist") && (await readdir(join(dir, "dist"))).includes("worker")).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test.concurrent("generate no longer takes --admin-extensions, and a widget naming an extension contribution is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "next-cli-extensions-"));
  try {
    const source = join(dir, "schema.json"),
      module = join(dir, "extensions.mjs");
    await writeFile(
      source,
      JSON.stringify({
        apiVersion: "cms.mantle.aotter.net/v2",
        kind: "Schema",
        metadata: { name: "posts" },
        spec: {
          title: "Posts",
          lifecycle: "operational",
          schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
        },
      }),
    );
    await writeFile(module, "export const adminExtensions=[];");
    const args = [cli, "generate", "bun-sqlite", "generated", source];
    expect((await runNode(args, { cwd: dir })).status).toBe(0);
    const flag = await runNode([...args, "--admin-extensions", module], { cwd: dir });
    expect(flag.status).toBe(1);
    expect(flag.stderr).toContain("--admin-extensions");
    await writeFile(
      source,
      JSON.stringify({
        apiVersion: "cms.mantle.aotter.net/v2",
        kind: "Schema",
        metadata: { name: "posts" },
        spec: {
          title: "Posts",
          lifecycle: "operational",
          schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
          uiSchema: { fields: { title: { widget: "audit/color" } } },
        },
      }),
    );
    const named = await runNode(args, { cwd: dir });
    expect(named.status).toBe(1);
    expect(named.stderr).toContain("widget must be 'textarea'");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test("generate and --check require an application implementation for declared erasure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mantle-erasure-"));
  try {
    const args = [cli, "generate", "bun-sqlite", "generated", "notes.yaml"];
    const run = (...flags: string[]) => runNode([...args, ...flags], { cwd: dir });
    await writeFile(
      join(dir, "notes.yaml"),
      `apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: notes }
spec:
  title: Notes
  erasure: { action: custom, reason: Delete private notes }
  schema: { type: object, properties: { body: { type: string } } }`,
    );
    const flags = ["--erasure", "policy.ts"];
    for (const extra of [[], ["--check"]]) {
      const absent = await run(...extra);
      expect(absent.status).toBe(1);
      expect(absent.stderr).toContain("--erasure");
      await writeFile(join(dir, "policy.ts"), "export const erase=1");
      const bad = await run(...flags, ...extra);
      expect(bad.status).toBe(1);
      expect(bad.stderr).toContain("must export a function");
    }
    const policy = join(dir, "policy.ts");
    await writeFile(policy, 'export function erase(){throw Error("never run during generation")}');
    expect((await run(...flags)).status).toBe(0);
    expect((await run(...flags, "--check")).status).toBe(0);
    expect(await readFile(join(dir, "generated/erasure.ts"), "utf8")).toContain('"../policy.js"');
    const sibling = join(dir, "policy.js");
    await writeFile(sibling, "export function erase(){return {}}");
    for (const extra of [[], ["--check"]]) {
      const result = await run(...flags, ...extra);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("shadowed");
    }
    await rm(sibling);
    await rm(policy);
    expect((await run(...flags, "--check")).status).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
