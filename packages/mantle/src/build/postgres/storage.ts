import { indexDefinitions } from "../core/sql/storage.js";
import { q, lit, parenthesized } from "../core/sql/ast.js";
import { NativeDeparser } from "../core/sql/print.js";
/** Build-time initial PostgreSQL DDL; applications own migrations. */
import {
  checkShapeProblem,
  dbTriggerIdent,
  notNullColumns,
  safeDollarTag,
  storageColumns,
  transitionCheckIdent,
  type PlanDbTrigger,
  type SqlNode,
} from "../spec/domain/index.js";
import type { StorageSchema } from "../core/dialect.js";
import { pgType } from "./codec.js";
import { print, typed } from "./print.js";
import { fnv } from "../spec/domain/service/PlanFingerprint.js";

/**
 * PostgreSQL string literal safe under any `standard_conforming_strings` setting:
 * uses `E'...'` when backslashes are present, otherwise ordinary `'...'` with doubled apostrophes.
 */
function pgLit(value: string): string {
  if (value.includes("\\")) {
    return `E'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
  }
  return lit(value);
}

/** Qualify built-in PG cast types with `pg_catalog.` so `pg_temp` cannot shadow them under `SET search_path = ''`. */
function pgCatalogType(mantleType: string): string {
  return `pg_catalog.${pgType(mantleType)}`;
}

class PgTriggerDeparser extends NativeDeparser {
  override A_Expr(n: SqlNode, ctx: any) {
    return super.A_Expr(parenthesized("A_Expr", n) as never, ctx);
  }
  override A_Const(n: SqlNode, ctx: any) {
    if (n.sval !== undefined) return pgLit(String(n.sval.sval ?? ""));
    // Cast numeric literals to pg_catalog.int8 / pg_catalog.float8 so 64-bit integer arithmetic
    // never overflows int4 and decimal arithmetic matches SQLite IEEE-754 float8 instead of PG numeric.
    if (n.ival !== undefined) return `CAST(${n.ival.ival ?? 0} AS pg_catalog.int8)`;
    if (n.fval !== undefined) {
      const raw = String(n.fval.fval);
      return /^-?\d+$/.test(raw) ? `CAST(${raw} AS pg_catalog.int8)` : `CAST(${raw} AS pg_catalog.float8)`;
    }
    return super.A_Const(n, ctx);
  }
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
  override FuncCall(n: SqlNode, ctx: any) {
    if (n.funcname?.length === 1 && n.funcname[0]?.String?.sval) {
      const fn = String(n.funcname[0].String.sval).toLowerCase();
      const rawArgs = (n.args ?? []).map((a: SqlNode) => this.visit(a as never, ctx));
      if ((fn === "lower" || fn === "upper") && rawArgs.length === 1) {
        return `pg_catalog.${fn}(CAST((${rawArgs[0]}) AS pg_catalog.text) COLLATE pg_catalog."C")`;
      }
      return `pg_catalog.${fn}(${rawArgs.join(", ")})`;
    }
    return super.FuncCall(n, ctx);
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
  return new PgTriggerDeparser([select] as any, { pretty: false }).deparseQuery().replace(/^SELECT\s+/i, "");
}

// PostgreSQL identifiers are limited to 63 bytes; retain the existing deterministic names.
const ident = (n: string) => (new TextEncoder().encode(n).length <= 63 ? n : `${n.slice(0, 50)}_${fnv(n)}`);
interface Column {
  readonly name: string;
  readonly type: string;
  readonly native: boolean;
}

function columns(s: StorageSchema): Column[] {
  return [
    ...(s.scope ? [{ name: s.scope, type: "text", native: true }] : []),
    ...(s.publishing
      ? [
          { name: "status", type: "text", native: true },
          { name: "published_at", type: "timestamptz", native: false },
        ]
      : []),
    ...Object.entries(s.fields)
      .filter(([f]) => f !== s.scope)
      .flatMap(([f, ty]): Column[] =>
        ty === "geo"
          ? [
              { name: `${f}_lat`, type: "float8", native: false },
              { name: `${f}_lng`, type: "float8", native: false },
            ]
          : [{ name: f, type: pgType(ty), native: false }],
      ),
  ];
}

function indexes(name: string, s: StorageSchema) {
  return indexDefinitions(name, s).map(i => ({
    ...i,
    name: ident(i.name),
    sql: `CREATE ${i.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${q(ident(i.name))} ON ${q(name)} (${i.columns.map(q).join(", ")})`,
  }));
}

/** A check's expression as PostgreSQL prints it, over the row's own columns. */
function checkText(expr: SqlNode, s: StorageSchema): string {
  const problem = checkShapeProblem(expr, storageColumns(s));
  if (problem) throw new Error(problem);
  return print(
    typed(
      {
        SelectStmt: {
          targetList: [{ ResTarget: { val: expr } }],
          limitOption: "LIMIT_OPTION_DEFAULT",
          op: "SETOP_NONE",
        },
      },
      {},
    ),
  ).replace(/^SELECT\s+/i, "");
}

/**
 * Newly created text columns retain C for compatibility (#1400). Existing columns keep their actual collation;
 * paging and indexes follow it (ADR-0039). A future default change is a separate compatibility decision,
 * and any existing-column/index migration belongs to the operator (ADR-0040).
 */
const ddlType = (type: string) => (type === "text" ? 'text COLLATE "C"' : type);
/** `notNull`: the columns the initial artifact (not convergence) also declares NOT NULL. */
const createTable = (name: string, s: StorageSchema, notNull: ReadonlySet<string> = new Set()) =>
  `CREATE TABLE ${q(name)} (${[
    "_rid bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY",
    `id ${ddlType("text")} NOT NULL UNIQUE`,
    "version int8 NOT NULL DEFAULT 1",
    "created_at timestamptz NOT NULL",
    "updated_at timestamptz NOT NULL DEFAULT now()",
    `author_id ${ddlType("text")}`,
    ...columns(s).map(
      c =>
        `${q(c.name)} ${ddlType(c.type)}${c.name === "status" ? " NOT NULL DEFAULT 'draft'" : c.native || notNull.has(c.name) ? " NOT NULL" : ""}`,
    ),
  ].join(", ")})`;

/** Emit PostgreSQL BEFORE UPDATE PL/pgSQL function + trigger for named transitionChecks (ADR-0048). */
function transitionCheckSql(name: string, schema: StorageSchema): string[] {
  const out: string[] = [];
  for (const tc of schema.transitionChecks ?? []) {
    const { trigger, fn } = transitionCheckIdent(name, tc.name);
    const whenExpr = triggerExprText(tc.when);
    const body = `BEGIN IF (${whenExpr}) IS NOT TRUE THEN RAISE check_violation USING MESSAGE = ${pgLit(`MANTLE_CHECK ${name}: ${tc.name}`)}, CONSTRAINT = ${pgLit(tc.name)}, TABLE = ${pgLit(name)}; END IF; RETURN NEW; END;`;
    const tag = safeDollarTag(body);
    out.push(
      `CREATE OR REPLACE FUNCTION ${q(fn)}() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS ${tag} ${body} ${tag}`,
      `CREATE TRIGGER ${q(trigger)} BEFORE UPDATE ON ${q(name)} FOR EACH ROW EXECUTE FUNCTION ${q(fn)}()`,
    );
  }
  return out;
}

/** Emit PostgreSQL AFTER -> INSERT PL/pgSQL function + trigger for database-event Triggers (ADR-0048). */
function dbTriggerSql(
  plan: Readonly<Record<string, StorageSchema>>,
  dbTriggers?: Readonly<Record<string, PlanDbTrigger>>,
): string[] {
  if (!dbTriggers) return [];
  const out: string[] = [];
  for (const [triggerName, dbt] of Object.entries(dbTriggers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const sourceTable = dbt.on.schema.toLowerCase();
    const targetTable = dbt.insert.schema.toLowerCase();
    const targetSchema = plan[targetTable];
    const { trigger, fn } = dbTriggerIdent(triggerName, sourceTable);
    const colsSql = ["id", "created_at", "updated_at", "version", "author_id", ...dbt.insert.values.map(v => v.column)]
      .map(q)
      .join(", ")
      .replace(/%/g, "%%");
    const placeholders = dbt.insert.values.map((_, i) => `$${i + 1}`).join(", ");
    const insertTemplate = `INSERT INTO %I.%I (${colsSql}) VALUES (pg_catalog.replace(pg_catalog.gen_random_uuid()::pg_catalog.text, '-', ''), pg_catalog.statement_timestamp(), pg_catalog.statement_timestamp(), 1, NULL, ${placeholders})`;
    const usingExprs = dbt.insert.values
      .map(v => {
        const exprSql = triggerExprText(v.expr);
        const colType = targetSchema?.fields[v.column];
        return colType ? `CAST((${exprSql}) AS ${pgCatalogType(colType)})` : `(${exprSql})`;
      })
      .join(", ");
    const execStmt = `EXECUTE pg_catalog.format(${pgLit(insertTemplate)}, TG_TABLE_SCHEMA, ${pgLit(targetTable)}) USING ${usingExprs};`;
    const inner = dbt.when ? `IF (${triggerExprText(dbt.when)}) IS TRUE THEN ${execStmt} END IF;` : execStmt;
    const body = `BEGIN ${inner} RETURN NULL; END;`;
    const tag = safeDollarTag(body);
    const evClause =
      dbt.on.events.length === 1 && dbt.on.events[0] === "update" && dbt.on.of?.length
        ? `UPDATE OF ${dbt.on.of.map(q).join(", ")}`
        : dbt.on.events.map(e => e.toUpperCase()).join(" OR ");
    out.push(
      `CREATE OR REPLACE FUNCTION ${q(fn)}() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS ${tag} ${body} ${tag}`,
      `CREATE TRIGGER ${q(trigger)} AFTER ${evClause} ON ${q(sourceTable)} FOR EACH ROW EXECUTE FUNCTION ${q(fn)}()`,
    );
  }
  return out;
}

/** Build-time initial schema artifact. Applying or migrating it is the application's responsibility. */
export function initialStorageSql(
  plan: Readonly<Record<string, StorageSchema>>,
  dbTriggers?: Readonly<Record<string, PlanDbTrigger>>,
): readonly string[] {
  return [
    ...Object.entries(plan).flatMap(([name, schema]) => [
      // No Admin surface is selected by this SQL-only artifact; emit authored indexes only.
      createTable(name, schema, notNullColumns(schema)),
      ...indexes(name, schema).map(i => i.sql),
      ...(schema.checks ?? []).map(
        (check, i) =>
          `ALTER TABLE ${q(name)} ADD CONSTRAINT ${q(ident(`_mantle_chk_${name}_${i}`))} CHECK (${checkText(check, schema)})`,
      ),
      ...transitionCheckSql(name, schema),
    ]),
    ...dbTriggerSql(plan, dbTriggers),
  ];
}
