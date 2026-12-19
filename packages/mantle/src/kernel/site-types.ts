/** Optional site/media DTOs; asset times keep the 0.2 millisecond wire shape. */
export interface SiteIcon {
  readonly src: string;
  readonly mimeType?: string;
  readonly sizes?: readonly string[];
  readonly theme?: "light" | "dark";
}
export interface MediaPurposePolicy {
  readonly name: string;
  /**
   * One slot per variant, each a comma-separated list of the media types it takes. `type/*` takes any type of that
   * top-level type and `*\/*` any type at all; a variant fills the slot naming its own type first.
   */
  readonly required: readonly string[];
  /** The byte cap of each type or wildcard named in `required`. */
  readonly maxBytes: Readonly<Record<string, number>>;
  /**
   * `"public"` (the default when omitted) stores this purpose's assets in the public storage, each variant with a
   * permanent `publicUrl`. `"private"` stores them in the `private` storage of the `media` option and gives them no
   * URL on any surface; read one through `MediaLibrary.signRead` or `MediaStorage.signRead`. A purpose's visibility
   * does not change: moving it means moving its objects.
   */
  readonly visibility?: "public" | "private";
}
export interface SiteDefaults {
  readonly brand?: string;
  readonly title?: string;
  readonly description?: string;
  readonly origin?: string;
  readonly locales?: readonly string[];
  readonly icons?: readonly SiteIcon[];
  readonly media?: { readonly purposes?: readonly MediaPurposePolicy[] };
}
/**
 * The colour tokens a site theme may set: the public shadcn tokens of `@aotter/mantle-ui/tokens.css`, by name without the
 * leading `--`. A stored value is written as that variable, with no translation.
 */
export const SITE_THEME_TOKENS = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "destructive",
  "border",
  "input",
  "input-background",
  "ring",
  "success",
  "warning",
  "info",
  "chart-1",
  "chart-2",
  "chart-3",
  "chart-4",
  "chart-5",
  "sidebar",
  "sidebar-foreground",
  "sidebar-primary",
  "sidebar-primary-foreground",
  "sidebar-accent",
  "sidebar-accent-foreground",
  "sidebar-border",
  "sidebar-ring",
  "app-base",
] as const;
export type SiteThemeToken = (typeof SITE_THEME_TOKENS)[number];
/** A system font stack, so no font is downloaded: `system` is the default sans-serif. */
export const SITE_THEME_FONTS = ["system", "serif", "rounded", "mono"] as const;
export type SiteThemeFont = (typeof SITE_THEME_FONTS)[number];
/**
 * A site's stored look, laid over the application's CSS. Colours are hex or `rgb()`, `hsl()`, `lab()`, `lch()`,
 * `oklab()`, `oklch()` of numbers; `radius` is a length from 0 to 2rem in `rem`, `em` or `px`. A token left out keeps
 * the application's value, and a dark value is never taken from the light one.
 */
export interface SiteTheme {
  readonly light?: Readonly<Partial<Record<SiteThemeToken, string>>>;
  readonly dark?: Readonly<Partial<Record<SiteThemeToken, string>>>;
  readonly radius?: string;
  readonly font?: SiteThemeFont;
}
/**
 * The site's logo: a media library asset, a square PNG or WebP from 192×192 to 1024×1024 (512×512 is the size to
 * suggest), and its public URL, stored when the setting was saved.
 */
export interface SiteLogo {
  readonly asset: string;
  readonly url: string;
}
/**
 * The picture a link preview shows: a media library asset, 1200×630 advised, and its public URL. `width` and `height`
 * are the image's own, in pixels, for `og:image:width` and `og:image:height`; `alt` is `og:image:alt`.
 */
export interface SiteShareImage {
  readonly asset: string;
  readonly url: string;
  readonly width?: number;
  readonly height?: number;
  readonly alt?: string;
}
export interface SiteConfig {
  readonly brand: string;
  readonly title: string;
  readonly description: string;
  /** The stored theme, `{}` when none. */
  readonly theme: SiteTheme;
  /** The site's logo, used as its icon; `null` when none. */
  readonly logo: SiteLogo | null;
  /** The fallback `og:image` of public pages; `null` when none. */
  readonly shareImage: SiteShareImage | null;
  readonly origin: string;
  readonly locales: readonly string[];
  readonly canonicalLocale: string | null;
  readonly icons: readonly SiteIcon[];
  readonly media: { readonly purposes: readonly MediaPurposePolicy[] };
}
export interface SiteSettings {
  readonly brand?: string;
  readonly title?: string;
  readonly description?: string;
  /** Replaces the stored theme as a whole; `null` removes it. */
  readonly theme?: SiteTheme | null;
  /**
   * The logo: the id of a public image in the media library, whose URL is stored with it. A square PNG or WebP from
   * 192×192 to 1024×1024 is advised, and 512×512 is the size to suggest or produce: it serves a browser tab, a phone's
   * home screen and a list of sites alike. Only Admin warns about the size. `null` removes it.
   */
  readonly logo?: { readonly asset: string } | null;
  /** Replaces the stored share image as a whole; `null` removes it. `asset` is the logo's kind of id. */
  readonly shareImage?: Omit<SiteShareImage, "url"> | null;
}

export interface MantleSite {
  /** Stored operator values over generated defaults; deployment fields are code constants. */
  read(): Promise<SiteConfig>;
  updateSettings(values: SiteSettings): Promise<SiteConfig>;
  /**
   * The media library over this site's tables, its objects in `storage`. A private purpose with no private storage is
   * `MEDIA_NOT_CONFIGURED` here.
   */
  media(storage: MediaStorageOption): MediaLibrary;
}

export type MediaVariantRole = "primary" | "alternate" | "fallback";

export interface MediaVariant {
  readonly mimeType: string;
  /** Absent on a private asset. */
  readonly publicUrl?: string;
  readonly storageKey: string;
  readonly byteSize: number;
  readonly role: MediaVariantRole;
}

/** A committed asset. Times are milliseconds since the epoch. */
export interface MediaAsset {
  readonly id: string;
  readonly variants: readonly MediaVariant[];
  readonly alt?: string;
  readonly caption?: string;
  readonly createdAt: number;
  readonly metadata?: Readonly<Record<string, string>>;
  /** `"private"` when the asset's purpose is private: its variants have no `publicUrl`. Absent means public. */
  readonly visibility?: "private";
}

/**
 * The `media` option: one `MediaStorage`, which holds every purpose's objects and serves them publicly, or a public
 * and a private storage. Private purposes go to `private`.
 */
export type MediaStorageOption = MediaStorage | { readonly public: MediaStorage; readonly private: MediaStorage };

/** Object storage for media. The bytes go to `uploadUrl` directly, never through the Worker. */
export interface MediaStorage {
  /**
   * `false` when this storage serves its objects from an isolated origin: Mantle then accepts active content (HTML,
   * SVG, XML, JavaScript) and asks for no `Content-Disposition`. Otherwise (the default) such uploads are refused, and
   * `commitUpload` and `signRead` receive a `contentDisposition` for every type not shown inline, which the storage must
   * deliver the object with.
   */
  readonly safeDelivery?: boolean;
  /** The origin every `uploadUrl` PUTs to, such as the bucket's S3 endpoint: what an MCP App that uploads declares in its CSP `connectDomains`. */
  readonly uploadOrigin?: string;
  /** One short-lived PUT capability per variant, keyed under `uploadGroupId`. */
  createUpload(args: {
    readonly uploadGroupId: string;
    readonly purpose: string;
    readonly filename: string;
    readonly variants: readonly {
      readonly mimeType: string;
      readonly byteSize: number;
      readonly maxBytes: number;
      readonly role: MediaVariantRole;
    }[];
    readonly now: number;
    readonly expiresAt: number;
  }): Promise<{
    readonly capabilities: readonly {
      readonly mimeType: string;
      readonly role: MediaVariantRole;
      readonly method: "PUT";
      readonly uploadUrl: string;
      readonly storageKey: string;
      readonly requiredHeaders?: Readonly<Record<string, string>>;
    }[];
  }>;
  /**
   * Checks every uploaded object's type and size (`MEDIA_OBJECT_NOT_FOUND`, `MEDIA_MIME_REJECTED`, `MEDIA_VARIANT_SIZE_EXCEEDED`), all or
   * nothing, and publishes it under attempt-owned keys no upload URL reaches. Concurrent attempts must never overwrite
   * or remove each other's copies. On a rejection the caller deletes the upload keys.
   */
  commitUpload(args: {
    readonly uploadGroupId: string;
    readonly filename: string;
    readonly variants: readonly {
      readonly mimeType: string;
      readonly role: MediaVariantRole;
      readonly storageKey: string;
      readonly maxBytes: number;
      /** The `Content-Disposition` to store the committed object with, when safe delivery asks for one. */
      readonly contentDisposition?: string;
    }[];
    readonly alt?: string;
    readonly caption?: string;
    readonly now: number;
  }): Promise<MediaAsset>;
  /**
   * Idempotent. After a successful commit, the removal of its staged uploads may run after the response (when the
   * request is wrapped in `withAuthTasks`), so it must not rely on request-scoped resources such as a transaction or a
   * connection closed when the handler returns.
   */
  deleteObject(args: { readonly storageKey: string }): Promise<void>;
  /**
   * A short-lived read URL for one committed object, valid for `expiresIn` seconds. Optional; a private storage
   * implements it so its assets can be read at all. Mantle calls it only from `MediaLibrary.signRead`: no list, get or
   * commit signs anything. An application that lets other callers read a private asset calls it itself, after its own
   * check (for example in a `ref` handler), with a `storageKey` from the asset's variants. A signed URL is a bearer
   * capability: an MCP tool returns it only in the result `_meta` (`withResultMeta`), never in model-visible content.
   */
  signRead?(args: {
    readonly storageKey: string;
    readonly expiresIn: number;
    /** The `Content-Disposition` the read must answer with, when safe delivery asks for one. */
    readonly contentDisposition?: string;
  }): Promise<string>;
}

/** The media use cases. Each checks its own input, so any surface can hand it a request body. */
export interface MediaLibrary {
  /** `{ filename, purpose, variants: [{ mimeType, byteSize, role }], alt?, caption? }` against the site's media purposes. */
  createUpload(request: unknown): Promise<{
    readonly uploadGroupId: string;
    readonly capabilities: readonly {
      readonly mimeType: string;
      readonly role: MediaVariantRole;
      readonly method: "PUT";
      readonly uploadUrl: string;
      readonly requiredHeaders?: Readonly<Record<string, string>>;
    }[];
    readonly expiresAt: number;
  }>;
  /** An unknown or expired group is `MEDIA_UPLOAD_EXPIRED`; one another server created is `MEDIA_NOT_OWNED`, as is its asset id in the calls below. */
  commitUpload(uploadGroupId: string, request?: unknown): Promise<MediaAsset>;
  /** Newest first; `search` matches the exact id, or text in alt or caption (up to 48 characters; a longer one matches the id alone). */
  list(query: {
    readonly limit?: number;
    readonly cursor?: string;
    readonly search?: string;
  }): Promise<{ readonly rows: readonly MediaAsset[]; readonly nextCursor?: string }>;
  get(id: string): Promise<MediaAsset>;
  /** `{ alt?, caption? }`: an omitted field is unchanged, an empty string clears it. */
  update(id: string, request: unknown): Promise<MediaAsset>;
  /**
   * Read URLs for each variant: a public asset's `publicUrl`, or a private asset's `MediaStorage.signRead` URL valid
   * for `expiresIn` seconds (default 300), with `expiresAt` in milliseconds. A private storage without `signRead` is
   * `MEDIA_NOT_CONFIGURED`.
   */
  signRead(
    id: string,
    expiresIn?: number,
  ): Promise<{
    readonly id: string;
    readonly variants: readonly { readonly mimeType: string; readonly role: MediaVariantRole; readonly url: string }[];
    readonly expiresAt?: number;
  }>;
  /** The objects first, then the row, so a partial failure can be retried with the same id. */
  delete(id: string): Promise<{ readonly deleted: true; readonly variantsRemoved: number }>;
}
