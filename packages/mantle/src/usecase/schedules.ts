/** Standalone host-agnostic schedule runner (ADR-0049): emitted only when `plan.schedules` is non-empty. */
import type { RuntimePlan } from "../build/compiler.js";
import type { Target } from "../domain/model.js";
import { databaseImport, literal, q } from "../domain/entry.js";
import type { TypedInput } from "./validation.js";

export function emitSchedules(
  plan: RuntimePlan,
  target: Target,
  typed: Readonly<Record<string, TypedInput>>,
): Record<string, string> {
  const entries = Object.entries(plan.schedules ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (!entries.length) return {};

  const procOf = (name: string) => (Object.hasOwn(plan.procedures, name) ? plan.procedures[name] : undefined);
  const needsHandlers = entries.some(([, s]) => !s.sweep && "ref" in (procOf(s.procedure)?.handler ?? {}));
  const crons = [...new Set(entries.map(([, s]) => s.cron))].sort();
  const byCron = new Map<string, string[]>();
  for (const [name, s] of entries) {
    const list = byCron.get(s.cron);
    if (list) list.push(name);
    else byCron.set(s.cron, [name]);
  }

  const imports = [
    databaseImport(target),
    ...(needsHandlers ? ['import { store, type Handlers } from "./generated.js";'] : []),
  ];

  const runnerLines = entries.map(([name, s]) => {
    const caller = `{ kind: "system", reason: ${q(`schedule:${name}`)} } as const`;
    const inputExpr = literal(s.input ?? {});
    const isRef = !s.sweep && "ref" in (procOf(s.procedure)?.handler ?? {});
    const encoded = encodeURIComponent(s.procedure);
    const body = isRef
      ? `await store(db, ${caller}, { handlers: options.handlers }).procedures[${q(s.procedure)}](${inputExpr});`
      : !s.sweep && typed[s.procedure]?.convert
        ? `const raw = (await import("./validation/procedures/${encoded}.js")).input(${inputExpr}); await (await import("./procedures/${encoded}.js")).default(db, ${caller}, raw);`
        : `await (await import("./procedures/${encoded}.js")).default(db, ${caller}, ${inputExpr});`;
    return `  [${q(name)}]: async (db${needsHandlers ? ", options" : ""}) => { ${body} },`;
  });

  const optionsParam = needsHandlers
    ? ", options: { readonly handlers: H & Record<Exclude<keyof H, keyof Handlers>, never> }"
    : "";
  const genericParam = needsHandlers ? "<const H extends Handlers>" : "";
  const runnerType = needsHandlers
    ? "(db: Database, options: { readonly handlers: Handlers }) => Promise<void>"
    : "(db: Database) => Promise<void>";

  const schedulesList = entries
    .map(([name, s]) => `  { name: ${q(name)}, cron: ${q(s.cron)}, procedure: ${q(s.procedure)} },`)
    .join("\n");
  const byCronLines = [...byCron.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([cron, names]) => `  [${q(cron)}]: ${q(names)},`)
    .join("\n");

  return {
    "schedules.ts": `${imports.join("\n")}

export const schedules = [
${schedulesList}
] as const;

export type ScheduleName = (typeof schedules)[number]["name"];
export type ScheduleCron = (typeof schedules)[number]["cron"];
export const crons: readonly ScheduleCron[] = ${q(crons)};

export type ScheduleError = Error & { readonly schedule: string; readonly code?: string | number };

const runners: Readonly<Record<ScheduleName, ${runnerType}>> = {
${runnerLines.join("\n")}
};

const byCron: Readonly<Record<ScheduleCron, readonly ScheduleName[]>> = {
${byCronLines}
};

const BAD_CRON_WS = /[\\x00-\\x08\\x0a-\\x1f\\x7f\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]/;

function wrapError(name: string, error: unknown): ScheduleError {
  let reason: string;
  try {
    reason = error instanceof Error ? error.message : String(error);
  } catch {
    reason = "Unknown error";
  }
  const wrapped = new Error(\`Schedule '\${name}' failed: \${reason}\`, { cause: error }) as Error & {
    schedule: string;
    code?: string | number;
  };
  wrapped.schedule = name;
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" || typeof code === "number") wrapped.code = code;
  }
  return wrapped;
}

/** Run one declared schedule Trigger by name as the fixed system caller. Rejects on unknown name or execution failure. */
export async function runScheduleByName${genericParam}(db: Database, name: string${optionsParam}): Promise<void> {
  if (!Object.hasOwn(runners, name)) throw new Error(\`Unknown schedule '\${name}'.\`);
  try {
    await runners[name as ScheduleName](db${needsHandlers ? ", options" : ""});
  } catch (error) {
    throw wrapError(name, error);
  }
}

/** Run every declared schedule Trigger matching a 5-field UTC POSIX cron expression in trigger-name order. */
export async function runSchedule${genericParam}(db: Database, cron: string${optionsParam}): Promise<void> {
  if (BAD_CRON_WS.test(cron)) throw new Error(\`No scheduled work for cron '\${cron}'.\`);
  const normalized = cron.replace(/^[ \\t]+|[ \\t]+$/g, "").replace(/[ \\t]+/g, " ").toUpperCase();
  if (!Object.hasOwn(byCron, normalized)) throw new Error(\`No scheduled work for cron '\${cron}'.\`);
  const names = byCron[normalized as ScheduleCron];
  const settled = await Promise.allSettled(names.map(name => runScheduleByName(db, name${needsHandlers ? ", options" : ""})));
  const errors = settled.flatMap(result => (result.status === "rejected" ? [result.reason] : []));
  if (errors.length) {
    const failed = errors
      .map(err => (err && typeof err === "object" && "schedule" in err ? String((err as { schedule: unknown }).schedule) : "unknown"))
      .join(", ");
    throw new AggregateError(errors, \`Scheduled jobs failed for '\${normalized}': \${failed}\`);
  }
}
`,
  };
}
