import { expect, test } from "bun:test";
import { checkSiteTheme, readSiteTheme, siteThemeCss } from "../src/kernel/site-theme.js";
import { SITE_THEME_TOKENS } from "../src/kernel/site-types.js";
import { readFileSync } from "node:fs";

test("a site theme is the public colour tokens, a radius and a font, checked on write", () => {
  const theme = {
    light: { primary: "#0f766e", "primary-foreground": "oklch(0.98 0.01 180)" },
    dark: { primary: "rgb(45 212 191 / 90%)" },
    radius: "0.5rem",
    font: "rounded",
  } as const;
  expect(checkSiteTheme(theme)).toEqual(theme);
  for (const bad of [
    null,
    [],
    { other: 1 },
    { light: { "--primary": "#fff" } },
    { light: { primary: "red" } },
    { light: { primary: "#fff;}body{display:none" } },
    { light: { primary: "var(--x)" } },
    { dark: { "app-background": "#000" } },
    { radius: "3rem" },
    { radius: "33px" },
    { radius: "1vw" },
    { font: "Comic Sans" },
  ])
    expect(() => checkSiteTheme(bad)).toThrow(expect.objectContaining({ code: "INPUT_VALIDATION_FAILED" }));
});

test("the stylesheet outranks application CSS: light for a root that is not dark, dark for a dark root", () => {
  expect(siteThemeCss({})).toBe("");
  expect(siteThemeCss({ light: { primary: "#0f766e" }, dark: { primary: "#2dd4bf" }, radius: "0", font: "mono" })).toBe(
    ':root:not(.dark):not([data-theme="dark"]){--primary:#0f766e;}\n' +
      ':root.dark,:root[data-theme="dark"]{--primary:#2dd4bf;}\n' +
      ":root:root{--radius:0;--font-sans:ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;}",
  );
  expect(() => siteThemeCss({ light: { primary: "}" } } as never)).toThrow();
});

test("a stored theme that no longer validates reads as no theme", () => {
  expect(readSiteTheme(undefined)).toEqual({});
  expect(readSiteTheme("{")).toEqual({});
  expect(readSiteTheme('{"light":{"retired-token":"#fff"}}')).toEqual({});
  expect(readSiteTheme('{"radius":"1rem"}')).toEqual({ radius: "1rem" });
});

test("the token list is the colour tokens tokens.css defines", () => {
  const tokens = readFileSync(new URL("../../mantle-ui/src/kit/styles/tokens.css", import.meta.url), "utf8");
  const root = /^:root \{([^}]*)\}/m.exec(tokens)![1]!;
  const colour = [...root.matchAll(/--([\w-]+):/g)]
    .map(m => m[1]!)
    .filter(name => !/^(?:mantle-|chrome-glass$|radius$|app-background$)/.test(name));
  expect<string[]>([...SITE_THEME_TOKENS].sort()).toEqual(colour.sort());
});
