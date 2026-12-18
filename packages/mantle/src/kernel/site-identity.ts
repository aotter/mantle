/**
 * The site's logo and share image (ADR-0050): media library assets, checked and resolved to their public URL when the
 * setting is saved, so a read costs nothing more than the `site_config` read.
 */
import { invalid } from "./surface.js";
import type { MediaDatabase } from "./media.js";
import type { MediaAsset, SiteLogo, SiteShareImage } from "./site-types.js";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const fail = (message: string): never => invalid(message, "site/settings");

/** An absolute `https:` URL (`http:` on a loopback host), with nothing a tag or a header could break out of. */
function isImageUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048 || /[\s"'<>\\`]/u.test(value) || !URL.canParse(value))
    return false;
  const url = new URL(value);
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
}

const isAssetId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\s]/u.test(value);

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`The ${name} must be an object.`);
  return value as Record<string, unknown>;
}

/** `{ asset }` of an update. */
export function checkLogo(value: unknown): { asset: string } {
  const { asset, ...rest } = object(value, "logo");
  if (Object.keys(rest).length) fail(`Unknown logo field ${Object.keys(rest)[0]}.`);
  if (!isAssetId(asset)) fail("The logo must name a media asset.");
  return { asset: asset as string };
}

/** `{ asset, width?, height?, alt? }` of an update. */
export function checkShareImage(value: unknown): Omit<SiteShareImage, "url"> {
  const { asset, width, height, alt, ...rest } = object(value, "share image");
  if (Object.keys(rest).length) fail(`Unknown share image field ${Object.keys(rest)[0]}.`);
  if (!isAssetId(asset)) fail("The share image must name a media asset.");
  for (const [name, size] of [
    ["width", width],
    ["height", height],
  ] as const)
    if (size !== undefined && !(Number.isInteger(size) && (size as number) >= 1 && (size as number) <= 10000))
      fail(`The share image ${name} must be an integer from 1 to 10000.`);
  if (alt !== undefined && (typeof alt !== "string" || alt.length > 300))
    fail("The share image alt must be a string of at most 300 characters.");
  return {
    asset: asset as string,
    ...(width === undefined ? {} : { width: width as number }),
    ...(height === undefined ? {} : { height: height as number }),
    ...(alt === undefined || alt === "" ? {} : { alt: alt as string }),
  };
}

/**
 * The public URL of `asset`'s primary variant, which must be an image: a missing, private or non-image asset, or one
 * whose URL is not https, is refused.
 */
export async function imageUrl(
  db: MediaDatabase,
  param: (index: number) => string,
  asset: string,
  name: string,
): Promise<string> {
  const [row] = await db.read(`SELECT variants FROM media_assets WHERE id = ${param(1)}`, [asset]);
  if (!row) return fail(`The ${name} names no media asset '${asset}'.`);
  let variants: MediaAsset["variants"] = [];
  try {
    variants = JSON.parse(String(row.variants));
  } catch {
    // an unreadable row is no usable image
  }
  const primary = variants.find(variant => variant.role === "primary") ?? variants[0];
  if (!primary?.mimeType?.startsWith("image/")) return fail(`The ${name} must be an image.`);
  if (!isImageUrl(primary.publicUrl)) return fail(`The ${name} must be a public media asset served over https.`);
  return primary.publicUrl;
}

/** A stored logo, or `null` when absent or no longer valid. */
export function readLogo(stored: string | undefined): SiteLogo | null {
  try {
    const { url, ...rest } = object(JSON.parse(stored ?? "null"), "logo");
    return isImageUrl(url) ? { ...checkLogo(rest), url } : null;
  } catch {
    return null;
  }
}

/** A stored share image, or `null` when absent or no longer valid. */
export function readShareImage(stored: string | undefined): SiteShareImage | null {
  try {
    const { url, ...rest } = object(JSON.parse(stored ?? "null"), "share image");
    if (!isImageUrl(url)) return null;
    const { asset, ...more } = checkShareImage(rest);
    return { asset, url, ...more };
  } catch {
    return null;
  }
}
