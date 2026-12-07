#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const packages = JSON.parse(
  execFileSync("pnpm", ["--filter", "@aotter/mantle*", "list", "--depth", "-1", "--json"], {
    cwd: root,
    encoding: "utf8",
  }),
)
  .filter(pkg => !pkg.private)
  .map(pkg => [pkg.name, pkg.path]);
const separator = process.argv.indexOf("--");
const args = separator < 0 ? process.argv.slice(2) : process.argv.slice(2, separator);
// --pm npm | pnpm@<exact>: install the consumer (no lockfile either way) and run the command with that package
// manager instead of the pnpm on PATH, as a user copying an example would.
const pmAt = args.indexOf("--pm");
const pm = pmAt < 0 ? null : args.splice(pmAt, 2)[1];
if (pm !== null && pm !== "npm" && !/^pnpm@\d+\.\d+\.\d+$/.test(pm ?? ""))
  throw new Error("--pm takes npm or pnpm@<exact version>");
const npm = pm === "npm";
// pnpm's `minimumReleaseAge` for the consumer install, in minutes (see `before`).
const MIN_RELEASE_AGE_MINUTES = "120";
// Wrangler 4.171.0 fixes the scaffold's npm audit blocker. The default 14-day cutoff supersedes this date as it advances.
const NPM_SECURITY_FIX_CUTOFF = Date.UTC(2026, 11, 5);
const command = separator < 0 ? [] : process.argv.slice(separator + 1);
const help = args.some(arg => arg === "-h" || arg === "--help");

if (args.length === 1 && args[0] === "--self-test" && command.length === 0) {
  let rejected = false;
  try {
    assertExactTarballResolutions("version: 0.0.11-alpha.63", new Map([["@aotter/mantle", "/tmp/exact-mantle.tgz"]]));
  } catch (error) {
    rejected = error.message.includes("exact tarball");
  }
  if (!rejected) throw new Error("packed-consumer provenance self-test accepted a registry install");
  if (before(0).length !== 0 || before(14, Date.UTC(2026, 0, 15))[0] !== "--before=2026-01-01T00:00:00.000Z") {
    throw new Error("packed-consumer release-age self-test failed");
  }
  if (
    before(14, Date.UTC(2026, 11, 7), NPM_SECURITY_FIX_CUTOFF)[0] !== "--before=2026-12-05T00:00:00.000Z" ||
    before(14, Date.UTC(2026, 11, 20), NPM_SECURITY_FIX_CUTOFF)[0] !== "--before=2026-12-06T00:00:00.000Z"
  ) {
    throw new Error("packed-consumer security fix cutoff self-test failed");
  }
  const tarball404 =
    " ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/@tiptap/core/-/core-3.35.0.tgz: Not Found - 404";
  const metadata404 = " ERR_PNPM_FETCH_404  GET https://registry.npmjs.org/@tiptap%2Fcore: Not Found - 404";
  const waits = output => [1, 2, 3, 4, 5, 6].map(attempt => retryWait(output, attempt));
  if (
    waits(tarball404).join() !== "90000,90000,90000,90000,90000," ||
    waits(metadata404).join() !== "60000,60000,,,," ||
    waits("ERR_PNPM_PEER_DEP_ISSUES").join() !== "60000,60000,,,,"
  ) {
    throw new Error("packed-consumer install retry self-test failed");
  }
  const source = join(tmpdir(), "source");
  if (!isWithin(source, join(source, "output")) || isWithin(source, join(tmpdir(), "output"))) {
    throw new Error("packed-consumer output boundary self-test failed");
  }
  const archived = archiveProject(join(root, "docs/examples/reference-service"));
  const entries = execFileSync("tar", ["-tf", "-"], { input: archived.bytes, encoding: "utf8" }).split("\n");
  if (
    !entries.includes("package.json") ||
    entries.some(
      entry =>
        entry.includes("node_modules/") || /^(?:generated|dist)\//.test(entry) || entry === "worker-configuration.d.ts",
    )
  ) {
    throw new Error(
      "packed-consumer reference archive must contain authored source without dependencies or generated/build output",
    );
  }
  const probe = join(tmpdir(), "packed-consumer-peer-rules.json");
  writeFileSync(probe, `${JSON.stringify({ name: "probe", private: true }, null, 2)}\n`);
  addOverrides(probe, new Map([["@aotter/mantle", "/tmp/exact-mantle.tgz"]]));
  const patched = JSON.parse(readFileSync(probe, "utf8"));
  rmSync(probe);
  if (!patched.pnpm?.peerDependencyRules?.allowAny?.includes("@aotter/mantle")) {
    throw new Error("packed-consumer peer-rule self-test failed");
  }
  console.log("packed-consumer provenance and subtree self-test passed");
  process.exit(0);
}
if (help) {
  console.log(
    "Usage: node scripts/check-packed-consumer.mjs [--pm npm|pnpm@<version>] --project <path> [--output <path>] -- <command> [args...]",
  );
  process.exit(0);
}
const output = args.length === 4 && args[2] === "--output" && args[3] ? resolve(root, args[3]) : null;
if ((args.length !== 2 && !output) || args[0] !== "--project" || !args[1] || command.length === 0) {
  throw new Error(
    "Usage: node scripts/check-packed-consumer.mjs [--pm npm|pnpm@<version>] --project <path> [--output <path>] -- <command> [args...]",
  );
}
const project = resolve(root, args[1]);
if (!statSync(project, { throwIfNoEntry: false })?.isDirectory()) {
  throw new Error(`consumer project does not exist: ${project}`);
}
if (output && (isWithin(root, output) || isWithin(project, output))) {
  throw new Error("output must be outside the Core and consumer checkouts");
}
if (output && existsSync(output)) throw new Error(`output already exists: ${output}`);
const coreSha = gitSha(root);
const consumerSha = gitSha(project);

const temp = output ?? mkdtempSync(join(tmpdir(), "mantle-packed-consumer-"));
const artifacts = join(temp, "artifacts");
const consumer = join(temp, "consumer");
let complete = false;
try {
  if (output) mkdirSync(temp);
  mkdirSync(artifacts);
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const tarballs = new Map();
  for (const [name, directory] of packages) {
    run("pnpm", ["-C", directory, "pack", "--pack-destination", artifacts], root, true);
    const tarball = join(artifacts, `${name.replace("@", "").replace("/", "-")}-${version}.tgz`);
    if (!existsSync(tarball)) throw new Error(`pack did not create ${tarball}`);
    tarballs.set(name, tarball);
  }

  const { prefix, bytes } = archiveProject(project);
  mkdirSync(consumer);
  execFileSync("tar", ["-x", "-C", consumer], { input: bytes });
  let env;
  if (pm) {
    // Public registry only: a user ~/.npmrc may scope @aotter to a private registry.
    const npmrc = join(temp, "npmrc");
    writeFileSync(npmrc, "registry=https://registry.npmjs.org/\n");
    env = { npm_config_userconfig: npmrc, npm_config_registry: "https://registry.npmjs.org/" };
  }
  if (pm?.startsWith("pnpm@")) {
    // That exact pnpm, first on PATH for both the install and the command.
    const tool = join(temp, "tool");
    mkdirSync(tool);
    writeFileSync(join(tool, "package.json"), '{"private":true}\n');
    run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", pm], tool, true, env);
    env.PATH = `${join(tool, "node_modules", ".bin")}${delimiter}${process.env.PATH}`;
    env.npm_config_manage_package_manager_versions = "false"; // keep the requested pnpm when the example pins a different version
  }
  if (npm) {
    addNpmOverrides(join(consumer, "package.json"), tarballs);
    await install("npm", ["install", "--no-audit", "--no-fund", "--prefer-online", ...before()], consumer, env);
    const lock = JSON.parse(readFileSync(join(consumer, "package-lock.json"), "utf8"));
    for (const [name, tarball] of tarballs) {
      const resolved = lock.packages?.[`node_modules/${name}`]?.resolved;
      if (
        !resolved?.startsWith("file:") ||
        realpathSync(resolve(consumer, resolved.slice(5))) !== realpathSync(tarball)
      ) {
        throw new Error(`consumer lock did not resolve ${name} from its exact tarball (got ${resolved})`);
      }
    }
  } else {
    addOverrides(join(consumer, "package.json"), tarballs);
    // pnpm 10.16+ resolves only versions published MIN_RELEASE_AGE_MINUTES ago; pnpm 9 ignores the setting.
    await install("pnpm", ["install", "--no-frozen-lockfile"], consumer, {
      npm_config_minimum_release_age: process.env.npm_config_minimum_release_age ?? MIN_RELEASE_AGE_MINUTES,
      ...env,
    });
    const lockfile = readFileSync(join(consumer, "pnpm-lock.yaml"), "utf8");
    assertExactTarballResolutions(lockfile, tarballs);
  }

  const installed = findInstalled(
    consumer,
    packages.map(([name]) => name),
  );
  let installedCount = 0;
  for (const [name] of packages) {
    const paths = installed.get(name) ?? [];
    installedCount += paths.length;
    for (const path of paths) {
      const actual = realpathSync(path);
      if (actual.startsWith(`${root}/`)) throw new Error(`consumer workspace-linked ${name}: ${actual}`);
      const manifest = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
      if (manifest.version !== version) {
        throw new Error(`consumer installed ${name}@${manifest.version}; expected ${version}`);
      }
      if (JSON.stringify(manifest).includes("workspace:")) {
        throw new Error(`${name} tarball leaked a workspace: dependency`);
      }
    }
  }
  if (installedCount === 0) throw new Error("consumer did not install any Mantle package");

  run(command[0], command.slice(1), consumer, false, env);
  complete = true;
  console.log(
    JSON.stringify(
      {
        core_sha: coreSha,
        consumer_sha: consumerSha,
        consumer: basename(project),
        consumer_path: prefix || ".",
        package_manager: pm ?? "pnpm",
        package_version: version,
        run_artifact_sha256: Object.fromEntries([...tarballs].map(([name, path]) => [name, sha256(path)])),
      },
      null,
      2,
    ),
  );
} finally {
  if (!output || !complete) rmSync(temp, { recursive: true, force: true });
}

function addOverrides(path, tarballs) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.pnpm ??= {};
  manifest.pnpm.overrides = {
    ...(manifest.pnpm.overrides ?? {}),
    ...Object.fromEntries([...tarballs].map(([name, path]) => [name, `file:${path}`])),
  };
  // file: overrides rewrite peer specifiers to file: paths; pnpm 9 then reports
  // "unmet peer @scope/pkg@file:...tgz: found 0.1.2-..." even when that version
  // is installed. allowedVersions: "*" does not silence it; allowAny does.
  // Disposable consumer only — registry peer checks stay.
  manifest.pnpm.peerDependencyRules = {
    ...(manifest.pnpm.peerDependencyRules ?? {}),
    allowAny: [...new Set([...(manifest.pnpm.peerDependencyRules?.allowAny ?? []), ...tarballs.keys()])],
  };
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
  // pnpm 10+ ignores the package.json "pnpm" field and reads these from pnpm-workspace.yaml.
  const workspace = join(dirname(path), "pnpm-workspace.yaml");
  if (!existsSync(workspace)) return;
  const yaml = readFileSync(workspace, "utf8");
  if (/^(overrides|peerDependencyRules):/m.test(yaml))
    throw new Error(`${workspace} already has overrides; merge them by hand`);
  writeFileSync(
    workspace,
    `${yaml.trimEnd()}\noverrides: ${JSON.stringify(manifest.pnpm.overrides)}\npeerDependencyRules: ${JSON.stringify(manifest.pnpm.peerDependencyRules)}\n`,
  );
}

// npm: a direct dependency and its override must carry the same spec, so both point at the tarball.
// The override also catches @aotter/mantle-ui under @aotter/mantle-admin, which would otherwise hit a registry.
function addNpmOverrides(path, tarballs) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  for (const [name, tarball] of tarballs) {
    if (manifest.dependencies?.[name]) manifest.dependencies[name] = `file:${tarball}`;
  }
  manifest.overrides = {
    ...(manifest.overrides ?? {}),
    ...Object.fromEntries([...tarballs].map(([name, tarball]) => [name, `file:${tarball}`])),
  };
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

function assertExactTarballResolutions(lockfile, tarballs) {
  for (const [name, tarball] of tarballs) {
    if (!lockfile.includes(`file:${tarball}`)) {
      throw new Error(`consumer lock did not resolve ${name} from its exact tarball`);
    }
  }
}

function findInstalled(directory, names, found = new Map()) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === ".git") continue;
    const path = join(directory, entry.name);
    if (entry.name !== "node_modules") {
      findInstalled(path, names, found);
      continue;
    }
    for (const name of names) addIfDirectory(found, name, join(path, ...name.split("/")));
    const store = join(path, ".pnpm");
    if (!existsSync(store)) continue;
    for (const packageEntry of readdirSync(store, { withFileTypes: true })) {
      if (!packageEntry.isDirectory()) continue;
      for (const name of names) {
        addIfDirectory(found, name, join(store, packageEntry.name, "node_modules", ...name.split("/")));
      }
    }
  }
  return found;
}

function addIfDirectory(found, name, path) {
  let stats;
  try {
    stats = statSync(path, { throwIfNoEntry: false });
  } catch {
    return;
  }
  if (!stats?.isDirectory()) return;
  const paths = found.get(name) ?? [];
  if (!paths.includes(path)) paths.push(path);
  found.set(name, paths);
}

/**
 * The consumer installs without a lockfile, as a user copying the example would, so it resolves whatever the registry
 * serves at that minute. Three guards keep a check or a release from depending on that minute:
 * - npm resolves only versions published at least MANTLE_CONSUMER_MIN_RELEASE_AGE_DAYS ago (default 14, the Dependabot
 *   cooldown; 0 turns it off). The Mantle tarballs are files, so the cutoff never applies to them.
 * - pnpm 10.16 and newer (`--pm pnpm@10…`) resolve only versions published at least MIN_RELEASE_AGE_MINUTES ago
 *   (`minimumReleaseAge`; `npm_config_minimum_release_age` in the environment overrides it, 0 turns it off). File
 *   tarballs have no publish time, so the Mantle packages install whatever their age; their dependencies do not.
 * - an install that fails is tried again (retryWait), since a dependency published a moment ago may name a peer that
 *   is not on the registry yet, or a tarball that has not reached every registry edge.
 * ponytail: the repository's pnpm 9 has no release-age setting, so on that path only the retry guards; the setting
 * takes effect there by itself once the repository's pnpm is 10.16 or newer.
 */
function before(
  days = Number(process.env.MANTLE_CONSUMER_MIN_RELEASE_AGE_DAYS ?? 14),
  now = Date.now(),
  floor = process.env.MANTLE_CONSUMER_MIN_RELEASE_AGE_DAYS === undefined ? NPM_SECURITY_FIX_CUTOFF : 0,
) {
  if (!Number.isFinite(days) || days < 0)
    throw new Error("MANTLE_CONSUMER_MIN_RELEASE_AGE_DAYS takes a number of days");
  const cutoff = Math.max(now - days * 86_400_000, floor <= now ? floor : 0);
  return days === 0 ? [] : [`--before=${new Date(cutoff).toISOString()}`];
}

async function install(command, args, cwd, env) {
  for (let attempt = 1; ; attempt++) {
    // Streamed as it arrives, so a stalled install shows progress and a killed run keeps its output, and kept to tell
    // a registry tarball that is not there yet from any other failure.
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, CI: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of ["stdout", "stderr"])
      child[stream].on("data", chunk => {
        process[stream].write(chunk);
        output += chunk;
      });
    const [status] = await once(child, "close");
    if (status === 0) return;
    const waitMs = retryWait(output, attempt);
    if (waitMs === undefined) throw new Error(`${command} install failed (exit ${status})`);
    console.error(`[packed-consumer] ${command} install failed (attempt ${attempt}); retrying in ${waitMs / 1000}s`);
    await new Promise(resolve => setTimeout(resolve, waitMs));
  }
}

/**
 * How long to wait after failed install `attempt` before the next, or undefined to give up. A registry tarball that
 * answers 404 (pnpm 9's ERR_PNPM_FETCH_404 on a `.tgz`) was published minutes ago and has not reached every registry
 * edge yet: it gets six attempts 90 s apart. Anything else, a missing package's metadata included, gets three 60 s apart.
 */
function retryWait(output, attempt) {
  const tarball = /ERR_PNPM_FETCH_404\s+GET \S+\.tgz\b/.test(output);
  if (attempt < (tarball ? 6 : 3)) return tarball ? 90_000 : 60_000;
}

function run(command, args, cwd, quiet = false, extraEnv = {}) {
  execFileSync(command, args, {
    cwd,
    env: { ...process.env, CI: "1", ...extraEnv },
    stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
  });
}

function gitSha(directory) {
  const top = execFileSync("git", ["-C", directory, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  if (!isWithin(realpathSync(top), realpathSync(directory))) {
    throw new Error(`${directory} is outside its git checkout`);
  }
  const status = execFileSync("git", ["-C", directory, "status", "--porcelain"], { encoding: "utf8" }).trim();
  if (status) throw new Error(`${directory} is not clean; refusing immutable SHA evidence`);
  const sha = execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`cannot record immutable git SHA for ${directory}`);
  return sha;
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function isWithin(parent, child) {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

function archiveProject(directory) {
  const top = execFileSync("git", ["-C", directory, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const prefix = execFileSync("git", ["-C", directory, "rev-parse", "--show-prefix"], { encoding: "utf8" })
    .trim()
    .replace(/\/$/, "");
  const bytes = execFileSync("git", ["-C", top, "archive", prefix ? `HEAD:${prefix}` : "HEAD"], {
    maxBuffer: 64 * 1024 * 1024,
  });
  return { prefix, bytes };
}

/** One JSON-RPC answer, sent as JSON or as a single-event SSE stream. */
