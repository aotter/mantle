# ADR-0050: Site theme, logo and share image

**Status:** Proposed.

**Date:** 2026-12-14

**Amends:** [ADR-lite 909](adr-lite-909-admin-ui-kit.md) (the default tokens follow the public ones; `--font-sans` becomes
a runtime variable), [ADR-lite 1376](adr-lite-1376-admin-extensions.md) revision 4 decision 6 (a site's stored theme is
laid over the application's CSS), and the optional site capability of [ADR-0032](0032-store-centric-core-and-service-contract.md)
(site settings gain `theme`, `logo` and `shareImage`).

**Non-goals:** a second token vocabulary or a mapping layer over the shadcn tokens; web fonts; spacing, shadow or border
width settings; image upload or resizing in Core; Open Graph tags written by Mantle; the MCP App; Core's script-free
consent pages.

---

## Context

Admin is themed with the shadcn CSS variables that `@aotter/mantle-ui/tokens.css` defines and the application overrides in
its own stylesheet ([Admin UI](../handbook/guides/admin-ui.md#theme)). That stylesheet is built with Admin, so changing a
site's colours needs a code change and a deployment. A site operator, or an agent acting for one through MCP, can change
the brand, title and description in the site settings but not the look, and not the images that identify the site:
its icon in a browser tab or another service's list of sites, and the picture a link preview shows.

Four facts of the current tokens shape the decision:

- Most default tokens are mixed straight from Mantle's three base blues, `--mantle-blue-deep`, `-mid` and `-light`,
  not from `--primary`. An application that overrides only `--primary`, as the guide shows, keeps blue borders, hover
  surfaces, focus rings and sidebar.
- `--font-sans` is declared in `@theme inline`, so Tailwind writes the font stack into the `font-sans` utility and a
  runtime value of the variable changes nothing.
- The site settings are read only after sign-in, so the sign-in page cannot show a stored look, icon or name: a visitor
  cannot tell which site a sign-in is for.
- Site icons (`SiteDefaults.icons`) are deployment constants, and Mantle writes no Open Graph tags: public pages render
  their own, with `og:image` only when the content has an image.

## Decision

1. **The settings are the shadcn tokens themselves.** `SiteSettings.theme` is
   `{ light?: Colors, dark?: Colors, radius?: string, font?: SiteFont }`, where `Colors` maps a token name without its
   leading `--` to a colour. The names are a closed list, `SITE_THEME_TOKENS`, the colour tokens of the public contract:
   `background`, `foreground`, `card`, `card-foreground`, `popover`, `popover-foreground`, `primary`,
   `primary-foreground`, `secondary`, `secondary-foreground`, `muted`, `muted-foreground`, `accent`,
   `accent-foreground`, `destructive`, `border`, `input`, `input-background`, `ring`, `success`, `warning`, `info`,
   `chart-1` to `chart-5`, the eight `sidebar` tokens and `app-base`. There is no translation layer: a stored `primary`
   is written as `--primary`. `--app-background` (any CSS background, including `url()`), spacing and shadows stay
   application CSS.
   `input-background` is Mantle's, not shadcn's. shadcn's controls are transparent in light and fill with `--input` at
   30% in dark, so one token is both their border and their dark fill, and a light fill is not themeable: that holds
   while a card and the page share a colour, not once a theme sets them apart. `--input` is the border; the fill of
   inputs, text areas, selects, OTP slots and checkboxes is `--input-background`, by default transparent in light and
   `--input` at 30% in dark, so a site without a theme looks as before. Text keeps the surface's foreground, so there is
   no `input-foreground`. Outline buttons keep shadcn's classes: they are buttons, not fields.
2. **Values are plain and checked on write.** A colour takes the grammar `authRoutes`' `brand` already takes (hex, or
   `rgb()`, `hsl()`, `lab()`, `lch()`, `oklab()`, `oklch()` of numbers, percentages, angles and `none`); the two share
   one definition. `radius` is a length from 0 to 2rem (`rem`, `em` or `px`). `font` is one of `system`, `serif`,
   `rounded` and `mono`, each a system font stack, so no font is downloaded. An unknown key or value is
   `INPUT_VALIDATION_FAILED` at `site/settings`. `theme: null` removes the stored theme. The theme is stored as JSON
   under the `theme` key of `site_config`, the table brand, title and description already use, so no storage changes. A
   stored value that no longer validates reads as no theme, never as a failed read.
3. **Order: package defaults, then application CSS, then the site.** `siteThemeCss(theme)` writes three rules whose
   selectors outrank the ones the guide gives applications, so the order the stylesheets load in does not matter:
   light values under `:root:not(.dark):not([data-theme="dark"])`, dark values under
   `:root.dark, :root[data-theme="dark"]`, and `radius` and `font` under `:root:root`. A token the site does not set
   keeps the application's value; a dark value is never taken from the light one.
4. **The theme is public and served before sign-in.** Admin answers `GET /admin/api/site-theme.css` before its admission
   check, for any caller: the site theme is presentation data, as public as a stylesheet. It reads the site with an
   anonymous caller, answers `text/css` with `Cache-Control: no-cache` and an ETag, and answers an empty sheet when the
   service has no site capability or the read fails. Admin's shell links it in its `<head>`, so the sign-in page, the
   loading frame and the console have the stored look on first paint. The settings page reloads the link after a save.
   The same-origin preview document (`preview.html`) does not link it: its data comes only through the host's bridge,
   which a link bypasses, so a preview shows Admin's default look.
5. **Base colours, then semantic tokens.** `--mantle-blue-*` stay fixed literals, Mantle's base colours, and only
   `--primary` (`var(--mantle-blue-deep)` light, `var(--mantle-blue-mid)` dark) reads them. Every other default token
   reads `--primary`: directly (`border`, `input`, the `-foreground` tokens, `sidebar-primary`, …) or through two
   internal shades, `--mantle-primary-mid` and `--mantle-primary-light`, derived from `--primary` with relative colour
   syntax inside `@supports (color: oklch(from red l c h))`. Outside that block the shades fall back to the base blues.
   The offsets reproduce `--mantle-blue-mid` and `-light` from the default `--primary`, so the default look does not
   change; overriding `--primary`, in application CSS or the site theme, now carries the borders, hover surfaces,
   focus ring and sidebar with it. `kit.css` and Admin's stylesheet read the semantic tokens too.
6. **`--font-sans` is a runtime variable.** `theme.css` declares the font stacks in a plain `@theme` block, so
   `font-sans` reads `var(--font-sans)`.
7. **Contrast is the editor's job.** Core checks the grammar only; it does not convert colour spaces. The Admin settings
   page computes each pair (`primary` and `primary-foreground`, `background` and `foreground`, and so on) in the browser
   and warns below WCAG AA (4.5:1). Every foreground stays an explicit token, as in shadcn.
8. **Status colours keep the destructive pattern.** `success`, `warning` and `info` get no `-foreground`; the kit's
   `Badge` gains `success`, `warning` and `info` variants written like `destructive` (a tinted surface and coloured text).
9. **Authorization is the site settings route's.** The theme is written through `PATCH /admin/api/site-settings`, which
   `authorize` sees as `{ kind: "site", name: "settings", action: "update" }`, and read back through its `GET`. Only the
   generated stylesheet is public.
10. **The logo and the share image are media library assets.** `SiteSettings.logo` is `{ asset }` and
    `SiteSettings.shareImage` is `{ asset, width?, height?, alt? }`, where `asset` is the id of a committed asset in
    the site's media library, as a Schema field with `x-mantle-ref: media_assets` holds one. Both take `null` to remove
    them. There is no URL form: an operator uploads or picks the image in Admin, so it has passed the library's type
    and size checks and lives in the site's own storage, never on another site. `updateSettings` reads the asset once
    and refuses (`INPUT_VALIDATION_FAILED` at `site/settings`) a missing one, a private one, and one whose primary
    variant is not an image or has no `https:` public URL (`http:` only on a loopback host, for local development).
    `width` and `height` are integers from 1 to 10000 and `alt` at most 300 characters.
11. **The URL is resolved when the setting is saved.** The library already fixes an asset's public URL when it is
    committed (`media_assets.variants`), so reading it again on every request would return the same value. The
    setting is stored as `{ asset, url }` (plus the share image's size and alt) under the `logo` and `share_image` keys
    of `site_config`, and `read()` returns it as it is: showing the logo or the share image costs no query beyond the
    `site_config` read the site already does. Deleting the asset leaves a URL that no longer loads, as it does for any
    stored reference; the settings page shows that the image does not load. A stored value that no longer validates
    reads as `null`. A service without a media library has no logo setting: its icon is `SiteDefaults.icons`.
12. **Sizes are the editor's advice.** The logo is square, PNG or WebP (the library refuses SVG unless its storage is
    an isolated origin), from 192×192 (a phone's home screen icon: 180 on iOS, 192 on Android) to 1024×1024 (beyond it
    only the download grows; a browser tab shows 16 or 32 pixels). 512×512 is the size an editor or an agent suggests:
    it covers every use without being heavy. No resized copies are made: the media library stores what was uploaded.
    The share image is 1200×630 (1.91:1, the large link preview of Facebook, LinkedIn and X), at least 600×315. Admin
    loads each image, warns when it is outside its range or another shape, and stores the share image's measured
    `width` and `height`. Core does not fetch images and refuses no size.
13. **The site icon is public, before sign-in.** Admin answers `GET /admin/api/site-icon` for any caller, before its
    admission check, with a `302` to the logo's URL; without a logo, to the application's own icon
    (`SiteDefaults.icons`, the 64×64 one or the first without a colour scheme), and to Admin's `/admin/favicon.svg`
    when the service has no site capability or the read fails; `Cache-Control: no-cache`. The shell's
    `<link rel="icon">` points to it, so the sign-in page shows the site's icon, and another service (a list of sites)
    can show it from the site's origin alone. Signed in, Admin uses the logo as its favicon and the sidebar's brand
    image, ahead of `SiteDefaults.icons`: the deployment's icons are the default, the operator's logo overrides them.
    The preview document links Admin's own icon instead, for the reason in decision 4; its console still shows the
    site's icon from the bridged `/admin/api/site`.
14. **The share image is the pages' fallback.** `site(db, caller).read()` returns `logo` and `shareImage`; a public page
    with no image of its own writes `shareImage.url` as `og:image`, with `og:image:width`, `og:image:height` and
    `og:image:alt`. Mantle keeps writing no Open Graph tags itself.
15. **The site's name is public, before sign-in.** Admin answers `GET /admin/api/site-brand` for any caller, before its
    admission check, with `{ name, icon }`: the brand name the console shows (the settings', else the deployment's,
    else `AotterMantle`) and the icon of decision 13, or `null` (an icon is `null` when the deployment has none without
    a colour scheme, both are `null` without a site capability, and a failed read answers `503`). A site that sets no
    brand is therefore named `AotterMantle` before sign-in too, as it is in the console. The pages Admin shows before or without the console (sign-in, consent, connected apps,
    access denied, error, the loading frame) show that name and icon: a card leads with the icon large (64px) and
    centred and the name below it, the loading frame's bar in one row; and the sign-in tab reads
    `Sign in · <name>`. An application's `Brand` receives them there as `title` and `image`, and its `renderDefault`
    renders them; while the name is unknown `title` stays the generic console title and `renderDefault` renders
    nothing. This amends ADR-lite-1376's "site settings are read only after sign-in". The name becomes public: the
    public pages already publish it as `og:site_name`, and an operator who wants it private names the site
    accordingly. The page title and description stay private to the console.

## Consequences

- An operator or an agent changes a site's colours, radius and font from Admin or through the Admin API, without a
  deployment, on all four targets.
- Applications that override only `--primary` get a consistent palette. One that overrode the internal
  `--mantle-blue-*` variables to recolour Admin now changes only `--primary`; the guide already called them internal.
- Every Admin page load reads `site_config` once more (`/admin/api/site-theme.css`); the ETag keeps the response
  small when nothing changed.
- A browser without relative colour syntax keeps the base blues for the tinted tokens (secondary, muted, accent,
  ring and the sidebar's) when only `--primary` changes; the tokens read straight from `--primary`, and those the site
  sets explicitly, apply everywhere.
- The stored theme and logo are visible to anyone who can reach the Admin origin; the share image is meant to be.
- A site gets an icon and a link-preview picture without a deployment; a page that already has its own image keeps it.

## Alternatives

- **A brand palette mapped onto the tokens** (daisyUI's `primary`, `secondary`, `accent`, `neutral` and `base-*`).
  Rejected: it adds a second vocabulary whose `secondary` and `accent` mean something else than shadcn's, and a mapping
  every surface must apply.
- **A public brand seed variable** from which every token is mixed. Rejected for the same reason; deriving the defaults
  from `--primary` gives the same effect with the existing names.
- **Injecting the theme into the shell HTML** (`adminShell(request, assets, { theme })`). Rejected: it needs the
  application to wire a database read into the shell, and an Admin served without `adminShell` would not get it.
- **URLs typed by the operator** for the logo and share image. Rejected: an image on another site escapes the library's
  checks and can change or track visitors behind the site's back.
- **Resolving the asset id on every read.** Rejected: the public URL is fixed when the asset is committed, so the extra
  query per request returns what the setting can store once.
- **A reserved media purpose** for site images, so Admin can upload without the application declaring one. Deferred:
  it changes the media policy every application declares; the picker uploads to a purpose the application already has.
- **Checking contrast in Core.** Deferred: it needs every colour space converted to sRGB on the server, while the
  browser already computes colours.

## How to apply

- `site(db, caller).updateSettings({ theme: { light: { primary: "#0f766e", "primary-foreground": "#ffffff" },
  radius: "0.5rem", font: "rounded" } })`, or the Admin settings page, or `PATCH /admin/api/site-settings`.
- `siteThemeCss(theme)` from `@aotter/mantle/site` writes the same stylesheet for an application's own pages.
- Application CSS keeps working; the site theme wins only for what it sets.
- `updateSettings({ logo: { asset: "<id>" }, shareImage: { asset: "<id>", width: 1200, height: 630, alt: "…" } })`
  with ids from the media library; a public page reads `shareImage.url` for its fallback `og:image`.

## Implementation status

Implemented with this record: Core settings and stylesheet, the logo and share image settings, the public Admin routes
and shell links, the site's name and icon on Admin's pages before sign-in, the settings page, the token defaults, the
font variable and the `Badge` variants. Not yet: the MCP App, Core's consent pages, and the developer views' fixed
Tailwind palettes.
