import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compile } from "tailwindcss";
import { expect, test } from "vitest";

const read = (...path: string[]) => readFileSync(resolve(import.meta.dirname, ...path), "utf8");
const tokens = read("../src/kit/styles/tokens.css");
const names = (css: string) => [...css.matchAll(/(--[\w-]+)\s*:/g)].map(m => m[1]!);
const block = (selector: RegExp) => {
  const m = new RegExp(`^(${selector.source})\\s*\\{([^}]*)\\}`, "m").exec(tokens);
  if (!m) throw new Error(`no ${selector} block`);
  return { selector: m[1]!, names: new Set(names(m[2]!)) };
};
const root = block(/:root/),
  dark = block(/\.dark[^{]*/);
const internal = (name: string) => name.startsWith("--mantle-") || name === "--chrome-glass";

test("the documented public tokens are the non-internal :root tokens", () => {
  const section = read("../../../docs/handbook/guides/admin-ui.md").split("\n## Theme\n")[1]!;
  const documented = [...section.matchAll(/^\| `(--[\w-]+)` \|/gm)].map(m => m[1]!);
  expect(new Set(documented).size, "a token is documented twice").toBe(documented.length);
  expect([...documented].sort()).toEqual([...root.names].filter(name => !internal(name)).sort());
});

test("dark values cover every :root token but the radius and internal palette, and add none", () => {
  expect([...dark.names].filter(name => !root.names.has(name))).toEqual([]);
  expect(
    [...root.names].filter(name => !dark.names.has(name) && name !== "--radius" && !name.startsWith("--mantle-")),
  ).toEqual([]);
});

test("dark tokens and the compiled dark: variant answer to .dark and :root[data-theme]", async () => {
  // no part may outrank `.dark`: an application's `.dark {}` override loaded after the defaults must win
  expect(dark.selector.split(",").map(part => part.trim())).toEqual([".dark", ':where(:root[data-theme="dark"])']);
  for (const css of [read("../src/kit/styles/kit.css"), read("../../mantle-admin/admin/styles.css")]) {
    const out = (await compile(`${/@custom-variant dark [^\n]*;/.exec(css)![0]}\n@tailwind utilities;`)).build([
      "dark:underline",
    ]);
    expect(out).toContain(".dark *");
    expect(out).toContain(':root[data-theme="dark"] *');
  }
});

test("the shipped theme.css is only the @theme mapping and references defined tokens", () => {
  const theme = read("../dist/kit/theme.css")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .trim();
  // the fonts in a plain @theme block (runtime variables), the token mapping inline
  expect(theme).toMatch(/^@theme \{\s*--font-sans:[^{}]*--font-mono:[^{}]*\}\s*@theme inline \{[^{}]*\}$/);
  const defined = new Set(names(read("../dist/kit/tokens.css")));
  const used = [...theme.matchAll(/var\((--[\w-]+)\)/g)].map(m => m[1]!);
  expect(used.length).toBeGreaterThan(0);
  expect(used.filter(name => !defined.has(name))).toEqual([]);
});

test("Mantle's blues are fixed base colours and every semantic token reaches them through --primary", () => {
  const lightRoot = /^:root \{([^}]+)\}/m.exec(tokens)![1]!;
  const darkRoot = /:where\(:root\[data-theme="dark"\]\) \{([^}]+)\}/.exec(tokens)![1]!;
  // the base colours are literals, and only --primary and the fallbacks of the derived shades read them
  for (const name of ["deep", "mid", "light"])
    expect(lightRoot).toMatch(new RegExp(`--mantle-blue-${name}: #[0-9a-f]{6};`));
  const readers = (css: string) => [...css.matchAll(/(--[\w-]+): [^;]*var\(--mantle-blue-/g)].map(m => m[1]).sort();
  expect(readers(lightRoot)).toEqual(["--mantle-primary-light", "--mantle-primary-mid", "--primary"]);
  expect(readers(darkRoot)).toEqual(["--mantle-primary-light", "--primary"]);
  for (const file of ["../src/kit/styles/kit.css", "../../mantle-admin/admin/styles.css"])
    expect(read(file)).not.toContain("--mantle-blue-");
  const supports = tokens.split("@supports (color: oklch(from red l c h))")[1]!;
  expect(supports).toMatch(/--mantle-primary-mid: oklch\(from var\(--primary\)/);
  expect(supports).toMatch(/--mantle-primary-light: oklch\(from var\(--primary\)/);
  // the offsets, applied in OKLCH to the default primaries, land on the literal fallbacks
  const toOklch = (hex: string) => {
    const lin = (c: number) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const [r, g, b] = [1, 3, 5].map(i => lin(Number.parseInt(hex.slice(i, i + 2), 16))) as [number, number, number];
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b),
      m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b),
      s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      Math.hypot(A, B),
      (Math.atan2(B, A) * 180) / Math.PI,
    ];
  };
  const offsets = (css: string, name: string) =>
    new RegExp(
      `${name}: oklch\\(from var\\(--primary\\) calc\\(l ([+-] [\\d.]+)\\) calc\\(c ([+-] [\\d.]+)\\) calc\\(h ([+-] [\\d.]+)\\)\\)`,
    )
      .exec(css)!
      .slice(1)
      .map(value => Number(value.replace(" ", "")));
  const [lightSupports, darkSupports] = supports.split(/\.dark,/);
  const close = (from: string, to: string, by: number[]) =>
    toOklch(from).forEach((value, i) =>
      expect(Math.abs(value + by[i]! - toOklch(to)[i]!)).toBeLessThan([0.001, 0.001, 0.1][i]!),
    );
  close("#1a3062", "#345093", offsets(lightSupports!, "--mantle-primary-mid"));
  close("#1a3062", "#4d6aac", offsets(lightSupports!, "--mantle-primary-light"));
  close("#345093", "#4d6aac", offsets(darkSupports!, "--mantle-primary-light"));
});
