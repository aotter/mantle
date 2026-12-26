// Once, after the shell has generated the complete schema including Better Auth.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const schema = readFileSync("generated/schema.sql", "utf8");
const hash = createHash("sha256").update(schema).digest("hex");
mkdirSync("migrations");
writeFileSync("migrations/0001_initial.sql", `-- schema.sql sha256: ${hash}\n${schema}`, { flag: "wx" });
