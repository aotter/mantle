// The deploy button builds the committed migrations/ into D1, not generated/schema.sql, so on the pinned 0.2.2
// install the two must match (and migrations/0002 must match seed.sql). A newer SDK (the repo's example check)
// generates its own schema and skips this.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const version = createRequire(import.meta.url)("@aotter/mantle/package.json").version;
if (version !== "0.2.2") {
  console.log(`check-migrations: skipped (installed @aotter/mantle@${version}, pin is 0.2.2)`);
  process.exit(0);
}
const pairs = [
  ["generated/schema.sql", "migrations/0001_initial.sql"],
  ["seed.sql", "migrations/0002_seed.sql"],
];
for (const [generated, committed] of pairs) {
  const left = readFileSync(generated, "utf8");
  const right = readFileSync(committed, "utf8");
  if (left !== right) {
    console.error(`${committed} does not match ${generated}. Copy it again after generate.`);
    process.exit(1);
  }
}
console.log("check-migrations: 0.2.2 schema and seed match migrations/");
