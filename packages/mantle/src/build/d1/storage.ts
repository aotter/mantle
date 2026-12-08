import { indexDefinitions } from "../core/sql/storage.js";
import { q, lit } from "../core/sql/ast.js";
/** Build-time initial SQLite DDL; applications own migrations. */
import {
  ftsTableName,
  geoTreeName,
  checkShapeProblem,
  dbTriggerIdent,
  notNullColumns,
  storageColumns,
  transitionCheckIdent,
  type PlanDbTrigger,
  type SqlNode,
} from "../spec/domain/index.js";
import { sqliteType } from "./codec.js";
import type { StorageSchema } from "../core/dialect.js";
import { SqliteDeparser, print } from "./print.js";

export type { StorageSchema };

class SqliteTriggerDeparser extends SqliteDeparser {
  override ColumnRef(n: SqlNode, ctx: any) {
    const f = n.fields;
    if (f?.length === 2 && f[0]?.String?.sval && f[1]?.String?.sval) {
      const qual = String(f[0].String.sval).toLowerCase();
      if (qual === "old" || qual === "new") {
        return `${qual.toUpperCase()}.${q(String(f[1].String.sval))}`;
      }
    }
    return super.ColumnRef(n, ctx);
  }
}

function triggerExprText(expr: SqlNode): string {
  const select: SqlNode = {
    SelectStmt: {
      targetList: [{ ResTarget: { val: expr } }],
      limitOption: "LIMIT_OPTION_DEFAULT",
      op: "SETOP_NONE",
    },
  };
  return new SqliteTriggerDeparser([select] as any, { pretty: false }).deparseQuery().replace(/^SELECT\s+/i, "");
}

/** `stock >= 0` as IR -> `"new"."stock" >= 0`: the same printer as everything else. */
function checkText(expr: SqlNode, s: StorageSchema): string {
  const problem = checkShapeProblem(expr, storageColumns(s));
  if (problem) throw new Error(problem);
  const qualify = (v: any): any => {
    if (Array.isArray(v)) return v.map(qualify);
    if (!v || typeof v !== "object") return v;
    if (v.ColumnRef?.fields?.length === 1)
      return { ColumnRef: { fields: [{ String: { sval: "new" } }, v.ColumnRef.fields[0]] } };
    return Object.fromEntries(Object.entries(v).map(([k, c]) => [k, qualify(c)]));
  };
  const select: SqlNode = {
    SelectStmt: {
      targetList: [{ ResTarget: { val: qualify(expr) } }],
      limitOption: "LIMIT_OPTION_DEFAULT",
      op: "SETOP_NONE",
    },
  };
  return print(select).replace(/^SELECT\s+/i, "");
}

interface Column {
  readonly name: string;
  readonly type: string;
  readonly native: boolean;
}
function desired(name: string, s: StorageSchema) {
  const t = q(name);
  const columns: Column[] = [
    { name: "_rid", type: "INTEGER", native: true },
    { name: "id", type: "TEXT", native: true },
    { name: "version", type: "INTEGER", native: true },
    { name: "created_at", type: "INTEGER", native: true },
    { name: "updated_at", type: "INTEGER", native: true },
    { name: "author_id", type: "TEXT", native: true },
    ...(s.scope ? [{ name: s.scope, type: "TEXT", native: true }] : []),
    ...(s.publishing
      ? [
          { name: "status", type: "TEXT", native: true },
          { name: "published_at", type: "INTEGER", native: false },
        ]
      : []),
    // the scope field is a declared property too, but it is the native column above
    ...Object.entries(s.fields)
      .filter(([f]) => f !== s.scope)
      .flatMap(([f, ty]): Column[] =>
        ty === "geo"
          ? [
              { name: `${f}_lat`, type: "REAL", native: false },
              { name: `${f}_lng`, type: "REAL", native: false },
            ]
          : [{ name: f, type: sqliteType(ty).toUpperCase(), native: false }],
      ),
  ];
  const indexes = indexDefinitions(name, s).map(i => ({
    sql: `CREATE ${i.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${q(i.name)} ON ${t} (${i.columns.map(q).join(", ")})`,
  }));

  const triggers: { sql: string }[] = [];
  (s.checks ?? []).forEach((c, i) => {
    const e = checkText(c, s);
    for (const ev of ["INSERT", "UPDATE"])
      triggers.push({
        sql: `CREATE TRIGGER ${q(`_mantle_chk_${name}_${i}_${ev[0]!.toLowerCase()}`)} BEFORE ${ev} ON ${t} WHEN NOT (${e}) BEGIN SELECT RAISE(ABORT, ${lit(`MANTLE_CHECK ${name}: ${e.replace(/\bnew\./g, "")}`)}); END`,
      });
  });
  for (const tc of s.transitionChecks ?? []) {
    const { trigger } = transitionCheckIdent(name, tc.name);
    const e = triggerExprText(tc.when);
    triggers.push({
      sql: `CREATE TRIGGER ${q(trigger)} BEFORE UPDATE ON ${t} WHEN (${e}) IS NOT TRUE BEGIN SELECT RAISE(ABORT, ${lit(`MANTLE_CHECK ${name}: ${tc.name}`)}); END`,
    });
  }
  const virtuals: { sql: string }[] = [];
  if (s.search?.length) {
    const fts = q(ftsTableName(name));
    const f = s.search.map(q).join(", ");
    const n = s.search.map(c => `new.${q(c)}`).join(", ");
    const o = s.search.map(c => `old.${q(c)}`).join(", ");
    virtuals.push({
      sql: `CREATE VIRTUAL TABLE ${fts} USING fts5(${f}, content=${lit(name)}, content_rowid='_rid', tokenize='trigram')`,
    });
    triggers.push(
      {
        sql: `CREATE TRIGGER ${q(`_mantle_fts_${name}_i`)} AFTER INSERT ON ${t} BEGIN INSERT INTO ${fts} (rowid, ${f}) VALUES (new._rid, ${n}); END`,
      },
      {
        sql: `CREATE TRIGGER ${q(`_mantle_fts_${name}_d`)} AFTER DELETE ON ${t} BEGIN INSERT INTO ${fts} (${fts}, rowid, ${f}) VALUES ('delete', old._rid, ${o}); END`,
      },
      {
        sql: `CREATE TRIGGER ${q(`_mantle_fts_${name}_u`)} AFTER UPDATE OF ${f} ON ${t} BEGIN INSERT INTO ${fts} (${fts}, rowid, ${f}) VALUES ('delete', old._rid, ${o}); INSERT INTO ${fts} (rowid, ${f}) VALUES (new._rid, ${n}); END`,
      },
    );
  }
  // one R*Tree per geo field: near() reads the tree of the field it names
  for (const [geo, ty] of Object.entries(s.fields)) {
    if (ty !== "geo") continue;
    const tree = geoTreeName(name, geo);
    const g = q(tree);
    const la = q(`${geo}_lat`);
    const ln = q(`${geo}_lng`);
    virtuals.push({ sql: `CREATE VIRTUAL TABLE ${g} USING rtree(id, minLat, maxLat, minLng, maxLng)` });
    triggers.push(
      {
        sql: `CREATE TRIGGER ${q(`${tree}_i`)} AFTER INSERT ON ${t} WHEN new.${la} IS NOT NULL AND new.${ln} IS NOT NULL BEGIN INSERT INTO ${g} VALUES (new._rid, new.${la}, new.${la}, new.${ln}, new.${ln}); END`,
      },
      {
        sql: `CREATE TRIGGER ${q(`${tree}_d`)} AFTER DELETE ON ${t} BEGIN DELETE FROM ${g} WHERE id = old._rid; END`,
      },
      {
        sql: `CREATE TRIGGER ${q(`${tree}_u`)} AFTER UPDATE OF ${la}, ${ln} ON ${t} BEGIN DELETE FROM ${g} WHERE id = old._rid; INSERT INTO ${g} SELECT new._rid, new.${la}, new.${la}, new.${ln}, new.${ln} WHERE new.${la} IS NOT NULL AND new.${ln} IS NOT NULL; END`,
      },
    );
  }
  return { table: name, columns, indexes, triggers, virtuals };
}

/** `notNull`: the columns the initial artifact (not convergence, which never alters an existing column) also declares NOT NULL. */
function createTable(d: ReturnType<typeof desired>, notNull: ReadonlySet<string>): string {
  const cols = d.columns.map(c => {
    if (c.name === "_rid") return "_rid INTEGER PRIMARY KEY";
    if (c.name === "id") return "id TEXT NOT NULL UNIQUE";
    if (c.name === "version") return "version INTEGER NOT NULL DEFAULT 1";
    if (c.name === "created_at") return "created_at INTEGER NOT NULL";
    if (c.name === "updated_at") return "updated_at INTEGER NOT NULL DEFAULT 0";
    if (c.name === "author_id") return "author_id TEXT";
    if (c.name === "status") return "status TEXT NOT NULL DEFAULT 'draft'";
    return `${q(c.name)} ${c.type}${(c.native && c.type === "TEXT") || notNull.has(c.name) ? " NOT NULL" : ""}`;
  });
  // `_rid` aliases rowid: FTS5's content_rowid and the R*Tree key on it, and an unaliased rowid may change on VACUUM
  return `CREATE TABLE IF NOT EXISTS ${q(d.table)} (${cols.join(", ")}) STRICT`;
}

/** System tables every site has. `_mantle_assert` turns a wrong `changes()` into `CONFLICT op=k` and keeps no rows. */
const SYSTEM_DDL = [
  "CREATE TABLE IF NOT EXISTS _mantle_assert (op INTEGER, ok INTEGER)",
  "CREATE TRIGGER IF NOT EXISTS _mantle_assert_t BEFORE INSERT ON _mantle_assert BEGIN SELECT CASE WHEN new.ok IS NOT 1 THEN RAISE(ABORT, 'CONFLICT op=' || new.op) ELSE RAISE(IGNORE) END; END",
  "CREATE TABLE IF NOT EXISTS _mantle_tz (from_us INTEGER PRIMARY KEY, offset_us INTEGER NOT NULL) STRICT",
];

/** Emit SQLite AFTER -> INSERT DDL for database-event Triggers (ADR-0048), after all tables/indexes/check triggers. */
function dbTriggerSql(dbTriggers?: Readonly<Record<string, PlanDbTrigger>>): string[] {
  if (!dbTriggers) return [];
  const out: string[] = [];
  for (const [triggerName, dbt] of Object.entries(dbTriggers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const sourceTable = dbt.on.schema.toLowerCase();
    const targetTable = dbt.insert.schema.toLowerCase();
    const whenClause = dbt.when ? ` WHEN (${triggerExprText(dbt.when)}) IS TRUE` : "";
    const cols = ["id", "created_at", "updated_at", "version", "author_id", ...dbt.insert.values.map(v => v.column)]
      .map(q)
      .join(", ");
    const nowUs = "CAST(unixepoch('subsec') * 1000 AS INTEGER) * 1000";
    const vals = [
      "lower(hex(randomblob(16)))",
      nowUs,
      nowUs,
      "1",
      "NULL",
      ...dbt.insert.values.map(v => triggerExprText(v.expr)),
    ].join(", ");
    for (const ev of dbt.on.events) {
      const evSql =
        ev === "update" && dbt.on.of?.length ? `UPDATE OF ${dbt.on.of.map(q).join(", ")}` : ev.toUpperCase();
      const { trigger } = dbTriggerIdent(triggerName, sourceTable, ev);
      out.push(
        `CREATE TRIGGER ${q(trigger)} AFTER ${evSql} ON ${q(sourceTable)}${whenClause} BEGIN INSERT INTO ${q(targetTable)} (${cols}) VALUES (${vals}); END`,
      );
    }
  }
  return out;
}

/** Build-time initial schema artifact. Applying or migrating it is the application's responsibility. */
export function initialStorageSql(
  plan: Readonly<Record<string, StorageSchema>>,
  dbTriggers?: Readonly<Record<string, PlanDbTrigger>>,
): readonly string[] {
  // This initial artifact compiles with UTC, not an application-selected regional time zone.
  return [
    ...SYSTEM_DDL,
    "INSERT OR IGNORE INTO _mantle_tz (from_us, offset_us) VALUES (-9007199254740991, 0)",
    ...Object.entries(plan).flatMap(([name, schema]) => {
      const d = desired(name, schema);
      return [
        createTable(d, notNullColumns(schema)),
        ...d.indexes.map(i => i.sql),
        ...d.virtuals.map(i => i.sql),
        ...d.triggers.map(i => i.sql),
      ];
    }),
    ...dbTriggerSql(dbTriggers),
  ];
}
