/** `mantle init`: copy the installed app shell once. The app owns every file afterwards; init never overwrites one. */
import { execSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { toCloudflareCron } from "../kernel/cron.js";
import { docsRoot, packageRoot } from "./help.js";

// Local state a docs checkout may hold after someone ran the shell in place; sync-package-docs excludes the same names.
const LOCAL = new Set(["node_modules", ".wrangler", ".dev.vars", "pnpm-lock.yaml", "generated", "dist"]);

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    LOCAL.has(entry.name)
      ? []
      : entry.isDirectory()
        ? files(join(directory, entry.name)).map(file => join(entry.name, file))
        : [entry.name],
  );
}

export async function init(destination: string, dryRun = false): Promise<string> {
  const shell = resolve(docsRoot(), "examples/app-shell");
  const sdk = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8")) as { version: string };
  const target = resolve(destination);
  // A packed shell carries `gitignore` (npm drops .gitignore); a workspace checkout has .gitignore itself.
  const all = files(shell).map(file => (file === "gitignore" ? ".gitignore" : file));
  const source = (file: string) =>
    file === ".gitignore" && !existsSync(join(shell, file)) ? join(shell, "gitignore") : join(shell, file);
  const existing = all.filter(file => existsSync(join(target, file)));
  if (existing.length)
    throw new Error(
      `mantle init writes the app shell once and never overwrites. These files already exist in ${target}:\n${existing.map(f => `  ${f}`).join("\n")}\nMove them aside or run mantle init in an empty directory; to use generated code inside an existing app, skip init and run mantle help typed-queries.`,
    );
  const paths = globSync("manifests/*.yaml", { cwd: target }).sort();
  let crons: string[] = [];
  let needsHandlers = false;
  if (paths.length) {
    // Only a fresh app gets an install. Never inherit project hooks, a lockfile or generated output.
    const extra = readdirSync(target).filter(name => name !== "manifests" && name !== ".git");
    if (extra.length)
      throw new Error(
        `Start with only manifests/ in a new directory. Found: ${extra.join(", ")}. For an existing app, skip init and run mantle help typed-queries.`,
      );
    // The shell's auth module needs its dependencies. Check the manifests before writing or installing anything.
    const { generateFromSources } = await import("./generate.js");
    const sources = paths.map(sourceId => ({ sourceId, text: readFileSync(join(target, sourceId), "utf8") }));
    const result = await generateFromSources({ target: "cloudflare-d1", admin: true, sources: { sources } });
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics, null, 2));
    const jobs = Object.values(result.schedules ?? {});
    crons = [...new Set(jobs.map(job => toCloudflareCron(job.cron)))].sort();
    needsHandlers = jobs.some(job => result.refProcedures.includes(job.procedure));
  }
  const notes: string[] = [];
  if (!paths.length)
    notes.push("  manifests/*.yaml: the app's Schemas, Views, Procedures and Triggers (mantle help four-atoms)");
  for (const file of all) {
    let text = readFileSync(source(file), "utf8");
    // Pin the shell's Mantle packages to the installed SDK.
    if (file === "package.json") {
      const pkg = JSON.parse(text);
      for (const name of Object.keys(pkg.dependencies))
        if (name.startsWith("@aotter/mantle")) pkg.dependencies[name] = sdk.version;
      if (paths.length) {
        pkg.scripts["db:init"] = "wrangler d1 migrations apply DB --local";
        pkg.scripts.check = pkg.scripts.check.replace("--check", "--check --migrations migrations");
      }
      text = JSON.stringify(pkg, null, 2) + "\n";
    }
    // Only the first copy belongs to init. Later schedule changes belong to the Worker.
    if (crons.length && file === "wrangler.jsonc") {
      const config = JSON.parse(text);
      config.triggers.crons = crons;
      text = JSON.stringify(config, null, 2) + "\n";
    }
    if (crons.length && file === join("src", "schedule.ts"))
      text = `import { fromCloudflareCron } from "@aotter/mantle/cron";
import { runSchedule } from "../generated/schedules.js";
${needsHandlers ? 'import { handlers } from "./handlers.js";\n' : ""}
export async function scheduled(controller: ScheduledController, env: Env): Promise<void> {
  await runSchedule(env.DB, fromCloudflareCron(controller.cron)${needsHandlers ? ", { handlers }" : ""});
}
`;
    if (!file.endsWith(".md"))
      text.split("\n").forEach((line, index) => {
        if (line.includes("AGENT:"))
          notes.push(`  ${file}:${index + 1}: ${line.slice(line.indexOf("AGENT:") + 6).trim()}`);
      });
    if (dryRun) continue;
    mkdirSync(dirname(join(target, file)), { recursive: true });
    writeFileSync(join(target, file), text, { flag: "wx" });
  }
  if (!dryRun) mkdirSync(join(target, "manifests"), { recursive: true });
  const where = relative(process.cwd(), target) || ".";
  const bootstrap = "pnpm install --ignore-scripts && pnpm run generate && node first-d1.mjs";
  let next = paths.length
    ? `Would run ${bootstrap} && pnpm run check.`
    : `Next: cd ${where} && pnpm install. Then follow README.md.`;
  if (paths.length && !dryRun) {
    try {
      execSync(bootstrap, { cwd: target, stdio: "inherit" });
    } catch {
      throw new Error(`The shell is in ${target}. Fix the error above and resume there with ${bootstrap}.`);
    }
    execSync("pnpm run check", { cwd: target, stdio: "inherit" });
    next = `Checked the app and first D1 migration. In ${where} run pnpm smoke, then pnpm exec wrangler deploy --dry-run.`;
  }
  return [
    `${dryRun ? "Would write" : "Wrote"} the Mantle ${sdk.version} app shell to ${where}:`,
    ...all.map(file => `  ${file}`),
    "  manifests/",
    "",
    "AGENT: the app must fill in these before it is done (each is marked in the file):",
    ...notes,
    "",
    next,
    "mantle help examples shows the patterns to take for each need. Accept with mantle help agent-workflow-acceptance before reporting done.",
    "",
    "Docs: https://mantle.tools/docs/",
    "If this was useful, star the project: https://github.com/aotter/mantle",
  ].join("\n");
}
