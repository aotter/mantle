/** Optional site capability. Construction does no database work; deployment facts come from generated constants. */
import { isAdmin, deny, type Caller } from "./contracts.js";
import { invalid } from "./surface.js";
import { mediaLibrary, type MediaDatabase } from "./media.js";
import type { Dialect } from "./dialect/common.js";
import type { MantleSite, SiteDefaults, SiteConfig, MediaPurposePolicy } from "./site-types.js";
import { checkSiteTheme, readSiteTheme } from "./site-theme.js";
import { checkLogo, checkShareImage, imageUrl, readLogo, readShareImage } from "./site-identity.js";
// Application seam: applications depend on this. Do not remove or narrow it because Core has no internal use (CONTRIBUTING.md, "Application seams").
export { siteThemeCss } from "./site-theme.js";
export { SITE_THEME_TOKENS, SITE_THEME_FONTS } from "./site-types.js";
export type {
  MantleSite,
  SiteDefaults,
  SiteConfig,
  MediaStorage,
  MediaStorageOption,
  MediaAsset,
  MediaLibrary,
  MediaPurposePolicy,
  SiteTheme,
  SiteThemeToken,
  SiteThemeFont,
  SiteSettings,
  SiteLogo,
  SiteShareImage,
} from "./site-types.js";
const icons = [
  { src: "/admin/favicon.png", mimeType: "image/png", sizes: ["64x64"] },
  { src: "/admin/favicon.svg", mimeType: "image/svg+xml", sizes: ["any"] },
];
export function createSite(
  db: MediaDatabase,
  d: Pick<Dialect, "param" | "escapeLike" | "likeEscape" | "like">,
  caller: Caller,
  defaults: SiteDefaults,
  policies: readonly MediaPurposePolicy[],
): MantleSite {
  const admin = () => deny(caller, isAdmin(caller), "site");
  const read = async (): Promise<SiteConfig> => {
    const stored = Object.fromEntries(
      (await db.read("SELECT key, value FROM site_config", [])).map(row => [String(row.key), String(row.value)]),
    );
    const locales = defaults.locales ?? [];
    return {
      brand: stored.brand || defaults.brand || "AotterMantle",
      title: stored.title ?? defaults.title ?? "CMS",
      description: stored.description ?? defaults.description ?? "",
      theme: readSiteTheme(stored.theme),
      logo: readLogo(stored.logo),
      shareImage: readShareImage(stored.share_image),
      origin: defaults.origin ?? "",
      locales,
      canonicalLocale: locales[0] ?? null,
      icons: defaults.icons ?? icons,
      media: { purposes: defaults.media?.purposes ?? [] },
    };
  };
  return {
    read,
    async updateSettings(values) {
      admin();
      if (!values || typeof values !== "object" || Array.isArray(values))
        invalid("Site settings must be an object.", "site/settings");
      const upsert = `INSERT INTO site_config (key,value) VALUES (${d.param(1)},${d.param(2)}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
      const steps = (["brand", "title", "description"] as const).flatMap(key =>
        values[key] === undefined ? [] : [{ sql: upsert, binds: [key, values[key]] }],
      );
      for (const key of ["brand", "title", "description"] as const)
        if (
          values[key] !== undefined &&
          (typeof values[key] !== "string" || values[key]!.length > { brand: 80, title: 200, description: 1000 }[key])
        )
          invalid(`Invalid site setting ${key}`, "site/settings");
      // each stored as one key, `null` deleting it; an image's public URL is read from the library once, when its asset
      // is chosen: an unchanged asset keeps its stored URL, so deleting that asset does not block a later save
      let current: Promise<SiteConfig> | undefined;
      const storedUrl = async (name: "logo" | "shareImage", asset: string) => {
        const image = (await (current ??= read()))[name];
        return image?.asset === asset ? image.url : undefined;
      };
      const stored: ["theme" | "logo" | "shareImage", string, (value: unknown) => Promise<string>][] = [
        ["theme", "theme", async value => JSON.stringify(checkSiteTheme(value))],
        [
          "logo",
          "logo",
          async value => {
            const logo = checkLogo(value);
            const url = (await storedUrl("logo", logo.asset)) ?? (await imageUrl(db, d.param, logo.asset, "logo"));
            return JSON.stringify({ ...logo, url });
          },
        ],
        [
          "shareImage",
          "share_image",
          async value => {
            const { asset, ...rest } = checkShareImage(value);
            const url = (await storedUrl("shareImage", asset)) ?? (await imageUrl(db, d.param, asset, "share image"));
            return JSON.stringify({ asset, url, ...rest });
          },
        ],
      ];
      for (const [name, key, write] of stored)
        if (values[name] === null) steps.push({ sql: `DELETE FROM site_config WHERE key=${d.param(1)}`, binds: [key] });
        else if (values[name] !== undefined) steps.push({ sql: upsert, binds: [key, await write(values[name])] });
      if (steps.length) await db.write(steps);
      return read();
    },
    media(storage) {
      admin();
      return mediaLibrary(db, d, storage, policies);
    },
  };
}

/** 0.2 /admin/api/site projection; the app supplies its selected capabilities. */
export function siteInfo(
  config: SiteConfig,
  options: {
    origin: string;
    media?: boolean;
    invitationEmail?: boolean;
    mcpEndpoints?: { public?: string | null; admin?: string | null };
    siteSettings?: boolean;
  },
) {
  const { origin, ...stored } = config;
  const publicUrl = URL.canParse(origin) ? origin : options.origin;
  const at = (path: string | null | undefined) => (path ? new URL(path, publicUrl).href : null);
  return {
    ...stored,
    publicUrl,
    mcpEndpoints: { public: at(options.mcpEndpoints?.public), admin: at(options.mcpEndpoints?.admin) },
    capabilities: {
      siteSettings: options.siteSettings ?? true,
      media: !!options.media,
      invitationEmail: !!options.invitationEmail,
      statistics: false,
    },
  };
}
