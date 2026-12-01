import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const passthrough = process.argv.slice(2);

// Explicit file/filter arguments go straight to a single `bun test` process.
if (passthrough.length > 0) {
  const proc = Bun.spawn(["bun", "test", ...passthrough], { cwd: root, stdio: ["inherit", "inherit", "inherit"] });
  process.exit(await proc.exited);
}

const files = readdirSync(join(root, "tests"))
  .filter(name => name.endsWith(".test.ts"))
  .sort()
  .map(name => `tests/${name}`);

// Place the slowest standalone files onto separate shards first, then round-robin the rest for even wall time.
const heavy = [
  "tests/cli.test.ts",
  "tests/auth-adapter.test.ts",
  "tests/admin-bindings.test.ts",
  "tests/request-pipeline-matrix.test.ts",
];
const shardCount = Math.min(4, Math.max(1, availableParallelism()));
const shards: string[][] = Array.from({ length: shardCount }, () => []);

const ordered = [...heavy.filter(file => files.includes(file)), ...files.filter(file => !heavy.includes(file))];
ordered.forEach((file, index) => {
  shards[index % shardCount]!.push(file);
});

const activeShards = shards.filter(shard => shard.length > 0);
const results = await Promise.all(
  activeShards.map(async (shard, index) => {
    const proc = Bun.spawn(["bun", "test", ...shard], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { index, count: shard.length, code, stdout, stderr };
  }),
);

let failed = false;
for (const result of results) {
  if (result.code !== 0) {
    failed = true;
    process.stderr.write(
      `\n--- shard ${result.index + 1}/${activeShards.length} (${result.count} files) FAILED (exit ${result.code}) ---\n`,
    );
    if (result.stdout) process.stderr.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  } else {
    const summary = result.stderr
      .split("\n")
      .filter(line => /^\s*(Ran \d+ tests|\d+ pass|\d+ skip|\d+ fail)/.test(line))
      .join(" | ");
    process.stdout.write(`shard ${result.index + 1}/${activeShards.length} (${result.count} files): ${summary}\n`);
  }
}

if (failed) process.exit(1);
