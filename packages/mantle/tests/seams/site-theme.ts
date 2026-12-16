/** Required application seam `site-theme-css` (packages/mantle/tests/application-seams.ts). Public imports only, no casts. */
import { SITE_THEME_FONTS, SITE_THEME_TOKENS, siteThemeCss, type SiteTheme } from "@aotter/mantle/site";

export const themeCss = () => {
  const theme: SiteTheme = {
    light: { primary: "#0f766e" },
    radius: "0.5rem",
    font: SITE_THEME_FONTS[0],
  };
  return {
    css: siteThemeCss(theme).includes("--primary:#0f766e;"),
    tokens: SITE_THEME_TOKENS.includes("primary"),
    fonts: SITE_THEME_FONTS.includes("system"),
  };
};
