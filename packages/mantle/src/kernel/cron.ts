/** Validate POSIX cron expressions and map weekdays to and from Cloudflare’s numbering. */
const PART = /^(\*|\d+|[A-Za-z]{3})(?:-(\d+|[A-Za-z]{3}))?(?:\/(\d+))?$/;
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

interface CronFieldSpec {
  readonly label: string;
  readonly min: number;
  readonly max: number;
  readonly names: readonly string[] | null;
}

const POSIX_FIELDS: readonly CronFieldSpec[] = [
  { label: "minute", min: 0, max: 59, names: null },
  { label: "hour", min: 0, max: 23, names: null },
  { label: "day of month", min: 1, max: 31, names: null },
  { label: "month", min: 1, max: 12, names: MONTHS },
  { label: "weekday", min: 0, max: 6, names: DAYS },
];

const CLOUDFLARE_FIELDS: readonly CronFieldSpec[] = [
  ...POSIX_FIELDS.slice(0, 4),
  { label: "weekday", min: 1, max: 7, names: DAYS },
];

const NON_ASCII_OR_CTRL = /[^\x20-\x7e\t]/;

function parseAndMapCron(
  cron: string,
  mode: "posix" | "to-cloudflare" | "from-cloudflare",
  refuse: (why: string) => never,
): string {
  if (NON_ASCII_OR_CTRL.test(cron)) refuse("a cron must contain printable ASCII characters only");
  const fields = cron
    .replace(/^[ \t]+|[ \t]+$/g, "")
    .split(/[ \t]+/)
    .filter(Boolean);
  if (fields.length !== 5) refuse("a cron has five fields (minute hour day-of-month month weekday)");
  const specs = mode === "from-cloudflare" ? CLOUDFLARE_FIELDS : POSIX_FIELDS;
  const weekdayShift = mode === "to-cloudflare" ? 1 : mode === "from-cloudflare" ? -1 : 0;
  const normalizedFields: string[] = [];
  fields.forEach((field, i) => {
    const { label, min, max, names } = specs[i]!;
    // a value as a number: a name counts as its number, and a number must be written plainly (`01` and `1` are one value)
    const value = (token: string): number => {
      if (/^\d+$/.test(token)) {
        if (token.length > 1 && token.startsWith("0")) refuse(`'${token}' has a leading zero`);
        const n = Number(token);
        if (i === 4 && mode !== "from-cloudflare" && n > 6) refuse(`weekday ${token} is not POSIX (0-6, 0 = Sunday)`);
        if (i === 4 && mode === "from-cloudflare" && (n < 1 || n > 7))
          refuse(`weekday ${token} is not Cloudflare (1-7, 1 = Sunday)`);
        if (n < min || n > max) refuse(`${label} ${token} is outside ${min}-${max}`);
        return n;
      }
      const at = names?.indexOf(token.toUpperCase()) ?? -1;
      if (at < 0) refuse(`'${token}' is not a valid ${label}`);
      return at + min;
    };
    const formatToken = (token: string | undefined) => {
      if (token === undefined) return "";
      if (i === 4 && weekdayShift !== 0 && /^\d+$/.test(token)) return String(Number(token) + weekdayShift);
      return /^[A-Za-z]{3}$/.test(token) ? token.toUpperCase() : token;
    };
    const out = field.split(",").map(p => {
      const [, start, end, step] = PART.exec(p) ?? refuse(`'${p}' is not a number, name, *, range or step`);
      if (start === "*") {
        if (end) refuse(`'${p}' is not a range`);
      } else {
        const a = value(start!);
        if (end && value(end) < a) refuse(`'${p}' is a range that runs backwards`);
        if (step !== undefined && !end && !/^\d+$/.test(start!)) refuse(`'${p}' is a name with a step`);
      }
      if (step !== undefined && (/^0\d/.test(step) || !Number.isSafeInteger(Number(step)) || Number(step) < 1))
        refuse(`'${p}' has a step of '${step}'`);
      return `${formatToken(start)}${end ? `-${formatToken(end)}` : ""}${step ? `/${step}` : ""}`;
    });
    normalizedFields.push(out.join(","));
  });
  // POSIX runs on either day when both are restricted; Cloudflare does not document that rule, so only one may be
  if (fields[2] !== "*" && fields[4] !== "*") refuse("restrict the day of month or the weekday, not both");
  return normalizedFields.join(" ");
}

/** Validate a 5-field UTC POSIX cron (0 = Sunday .. 6 = Saturday) and normalize whitespace. */
export function normalizePosixCron(cron: string): string {
  return parseAndMapCron(cron, "posix", why => {
    throw new Error(`Invalid POSIX cron '${cron}': ${why}`);
  });
}

/** Validate a 5-field UTC POSIX cron and map numeric weekdays to Cloudflare's numbering (1 = Sunday .. 7 = Saturday). */
export function toCloudflareCron(cron: string): string {
  return parseAndMapCron(cron, "to-cloudflare", why => {
    throw new Error(`Cannot map the cron '${cron}' to Cloudflare: ${why}`);
  });
}

// Application seam: applications depend on this. Do not remove or narrow it because Core has no internal use (CONTRIBUTING.md, "Application seams").
/** Validate a 5-field UTC Cloudflare cron (1 = Sunday .. 7 = Saturday) and map numeric weekdays back to POSIX (0 = Sunday .. 6 = Saturday). */
export function fromCloudflareCron(cron: string): string {
  return parseAndMapCron(cron, "from-cloudflare", why => {
    throw new Error(`Cannot map the cron '${cron}' from Cloudflare: ${why}`);
  });
}
