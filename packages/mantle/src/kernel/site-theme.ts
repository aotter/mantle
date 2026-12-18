/** A site's stored theme: checked on write, read leniently, and written as a stylesheet ranked above application CSS. */
import { CSS_COLOR, CSS_COLOR_FORMS } from "./css-color.js";
import { invalid } from "./surface.js";
import { SITE_THEME_FONTS, SITE_THEME_TOKENS, type SiteTheme, type SiteThemeFont } from "./site-types.js";

const TOKENS = new Set<string>(SITE_THEME_TOKENS);
const RADIUS = /^(?:0|(\d+(?:\.\d+)?|\.\d+)(rem|em|px))$/;
const FONT_STACKS: Record<SiteThemeFont, string> = {
  system: "ui-sans-serif, system-ui, sans-serif",
  serif: 'ui-serif, Georgia, Cambria, "Times New Roman", Times, serif',
  rounded: 'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", Quicksand, Comfortaa, Manjari, sans-serif',
  mono: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
};
const PATH = "site/settings";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));

function colors(value: unknown, scheme: "light" | "dark"): Record<string, string> {
  if (!isRecord(value)) invalid(`theme.${scheme} must be an object of token colours.`, PATH);
  for (const [token, color] of Object.entries(value)) {
    if (!TOKENS.has(token)) invalid(`theme.${scheme} has no token ${JSON.stringify(token)}.`, PATH);
    if (typeof color !== "string" || !CSS_COLOR.test(color))
      invalid(`theme.${scheme}.${token} must be ${CSS_COLOR_FORMS}.`, PATH);
  }
  return { ...(value as Record<string, string>) };
}

/** The theme as stored, or `INPUT_VALIDATION_FAILED` at `site/settings`. */
export function checkSiteTheme(value: unknown): SiteTheme {
  if (!isRecord(value)) invalid("theme must be an object.", PATH);
  const { light, dark, radius, font, ...rest } = value;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) invalid(`theme has no setting ${JSON.stringify(unknown)}.`, PATH);
  if (radius !== undefined) {
    const match = typeof radius === "string" ? RADIUS.exec(radius) : null;
    if (!match || Number(match[1] ?? 0) > (match[2] === "px" ? 32 : 2))
      invalid("theme.radius must be a length from 0 to 2rem (rem, em or px).", PATH);
  }
  if (font !== undefined && !(SITE_THEME_FONTS as readonly unknown[]).includes(font))
    invalid(`theme.font must be one of ${SITE_THEME_FONTS.join(", ")}.`, PATH);
  return {
    ...(light === undefined ? {} : { light: colors(light, "light") }),
    ...(dark === undefined ? {} : { dark: colors(dark, "dark") }),
    ...(radius === undefined ? {} : { radius: radius as string }),
    ...(font === undefined ? {} : { font: font as SiteThemeFont }),
  };
}

/** The stored JSON as a theme; a value that no longer validates reads as no theme. */
export function readSiteTheme(stored: string | undefined): SiteTheme {
  if (!stored) return {};
  try {
    return checkSiteTheme(JSON.parse(stored));
  } catch {
    return {};
  }
}

/**
 * The theme as CSS, ranked above the application's own stylesheet whatever their order: light values for a root that is
 * not dark, dark values for a dark root (`.dark` or `data-theme="dark"`), radius and font for both. Empty for `{}`.
 * The theme is checked first, so a value can never leave its declaration.
 */
export function siteThemeCss(theme: SiteTheme): string {
  const { light = {}, dark = {}, radius, font } = checkSiteTheme(theme);
  const declarations = (values: Record<string, string>) =>
    Object.entries(values)
      .map(([name, value]) => `--${name}:${value};`)
      .join("");
  const both = { ...(radius ? { radius } : {}), ...(font ? { "font-sans": FONT_STACKS[font] } : {}) };
  return [
    [':root:not(.dark):not([data-theme="dark"])', declarations(light)],
    [':root.dark,:root[data-theme="dark"]', declarations(dark)],
    [":root:root", declarations(both)],
  ]
    .filter(([, body]) => body)
    .map(([selector, body]) => `${selector}{${body}}`)
    .join("\n");
}
