# Customize Admin from manifests

Select `--admin` and mount [native Admin](native-admin.md) from `@aotter/mantle-admin`. The app serves its assets and owns authentication. UI and SDK are separate packages.

Schema `uiSchema` selects fields, widgets, list columns, enum tabs and child navigation. The compiler derives sortable fields from indexed required/non-null fields; it emits selected system/statistics indexes in initial DDL. Apply those indexes through an explicit migration on existing databases.

Admin Views provide custom read lists; their SELECT outputs, column lineage and `uiSchema.list` define display/search/filter metadata. Procedures with `spec.admin: true` define operations with declared authorization, input checks and optional row targets. A hidden button never authorizes an operation.

Generic publishing edits apply to drafts unless the Schema sets `publishing: { liveEdits: true }` ([lifecycle](../concepts/lifecycle-and-locales.md)); publishing transitions retain their atomic guards and OCC. Read-only collections refuse generic edits while declared Procedures can still run. Ref operations receive the caller/transaction-bound Store.

Use [`defineAdmin` components](native-admin.md#customising-admin) for app-owned cells, inputs, record asides and actions; server work is a Procedure, a View or an application route. Keep exact conflict/uncertain-outcome handling in the shared UI controller.

## Theme

Admin is themed with CSS variables. Import your own stylesheet from `src/admin.tsx` (`import "./admin.css"`) and override the public tokens on `:root` for light and on `.dark` for dark:

```css
:root {
  --primary: #0f766e;
  --primary-foreground: #ffffff;
  --radius: 0.5rem;
}
.dark {
  --primary: #2dd4bf;
  --primary-foreground: #042f2e;
}
```

Admin marks the active theme as both the `.dark` class and `data-theme="dark"` (or `"light"`) on the root. Dark tokens and Tailwind's `dark:` variant apply when either is present, so `[data-theme="dark"] {}` is equivalent to `.dark {}`. Your overrides apply in the browser Admin and, because the entry imports your CSS, in the [MCP App](mcp-apps.md#theme) too, where the host's neutral colours are laid over them.

| Token | Meaning |
| --- | --- |
| `--background` | Page background |
| `--foreground` | Default text |
| `--card` | Card and panel surface |
| `--card-foreground` | Text on a card |
| `--popover` | Menu, popover and dialog surface |
| `--popover-foreground` | Text on a popover |
| `--primary` | Brand color: primary buttons, active states |
| `--primary-foreground` | Text on `--primary` |
| `--secondary` | Secondary button surface |
| `--secondary-foreground` | Text on `--secondary` |
| `--muted` | Subtle surface: table stripes, disabled areas |
| `--muted-foreground` | Secondary text |
| `--accent` | Hover and selected surface |
| `--accent-foreground` | Text on `--accent` |
| `--destructive` | Destructive actions and errors |
| `--border` | Borders and dividers |
| `--input` | Form control borders |
| `--input-background` | Form control fill: inputs, text areas, selects, checkboxes; transparent in light, `--input` at 30% in dark |
| `--ring` | Focus ring |
| `--radius` | Base corner radius; the other radii derive from it |
| `--success` | Success status color |
| `--warning` | Warning status color |
| `--info` | Informational status color |
| `--chart-1` | Chart series 1 |
| `--chart-2` | Chart series 2 |
| `--chart-3` | Chart series 3 |
| `--chart-4` | Chart series 4 |
| `--chart-5` | Chart series 5 |
| `--sidebar` | Sidebar surface |
| `--sidebar-foreground` | Sidebar text |
| `--sidebar-primary` | Sidebar active item |
| `--sidebar-primary-foreground` | Text on `--sidebar-primary` |
| `--sidebar-accent` | Sidebar hover surface |
| `--sidebar-accent-foreground` | Text on `--sidebar-accent` |
| `--sidebar-border` | Sidebar borders |
| `--sidebar-ring` | Sidebar focus ring |
| `--app-base` | Solid color behind the page |
| `--app-background` | Page backdrop (any CSS background, such as a gradient) |

Every other variable, including `--mantle-blue-*` and `--chrome-glass`, is internal and may change without notice.

The default tokens follow `--primary`: borders, inputs, the `-foreground` text of tinted surfaces, the secondary, muted
and hover surfaces, the focus ring, the sidebar and the background glow are mixed from it (in the dark scheme, whose
surfaces are neutral greys, the focus ring and the sidebar's active item), so overriding `--primary` alone gives a
consistent palette. The tinted ones use lighter shades of `--primary` that need CSS relative colour syntax; older
browsers keep Mantle's blue for those. Override any token to take it out of that mix. `--font-sans` and `--font-mono`
are runtime variables too.

Badges have `success`, `warning` and `info` variants beside `destructive`, written the same way: a tinted surface and
coloured text, so the status tokens need no foreground.

### Site theme

An operator changes the look without a deployment in the site settings ([ADR-0050](https://github.com/aotter/mantle/blob/v0.2.3-alpha.15/docs/adr/0050-site-theme-settings.md)):
Admin's settings page, `PATCH /admin/api/site-settings`, or `site(db, caller).updateSettings({ theme })`. The theme sets
the tokens above by name, without the leading `--`, for each scheme, and a radius and a font:

```ts
await site(db, caller).updateSettings({
  theme: {
    light: { primary: "#0f766e", "primary-foreground": "#ffffff" },
    dark: { primary: "#2dd4bf", "primary-foreground": "#042f2e" },
    radius: "0.5rem", // 0 to 2rem, in rem, em or px
    font: "rounded", // system, serif, rounded or mono: system font stacks, nothing is downloaded
  },
});
```

- Every colour token in the table can be set except `--app-background`, which takes any CSS background and stays in
  your stylesheet; so do spacing and shadows. Colours take hex or `rgb()`, `hsl()`, `lab()`, `lch()`, `oklab()` and
  `oklch()` of numbers, percentages, angles and `none`; anything else, or an unknown token, is
  `INPUT_VALIDATION_FAILED`. The theme is replaced as a whole; `theme: null` removes it.
- Order: Admin's defaults, then your stylesheet, then the site theme, whatever order they load in. A token the theme
  leaves out keeps your value, and a dark value is never taken from the light one.
- Admin's shell links `/admin/api/site-theme.css`, which the Admin handler answers for any caller, before its sign-in
  check, so the sign-in page and the loading frame have the stored look on first paint. The theme is public: anyone who
  can reach the Admin origin can read it. Writing it is `authorize`'s `{ kind: "site", name: "settings", action:
  "update" }`.
- The settings page warns when a text token and its surface (`primary-foreground` on `primary`, `foreground` on
  `background`, …) fall below a 4.5:1 contrast. The server checks only the form of each value.
- `siteThemeCss(theme)` from `@aotter/mantle/site` writes the same stylesheet, for an application's own pages.
- The same settings hold the site's `logo` and default `shareImage` ([site settings](../reference/site-config.md)).
  Admin's shell links `/admin/api/site-icon`, a public redirect to the logo, as its favicon, and the console uses the
  logo as its favicon and sidebar image ahead of the deployment's `icons`.

The theme does not reach the MCP App (a host supplies its neutral colours and your stylesheet the rest) or Core's
consent pages, which take [`authRoutes`' `brand`](oauth.md#brand).

## Eject a component

`@aotter/mantle-admin` ships a [shadcn registry](https://ui.shadcn.com/docs/registry) of starting-point components for the `defineAdmin` slots. Ejecting copies one into your source: you own that file and edit it freely, while the hooks it calls (`@aotter/mantle-admin/hooks`) and the slot prop types (`@aotter/mantle-admin/app`) keep upgrading with the package. The registry is inside the installed package, so the copy matches the version you run and no registry host is involved (the shadcn CLI itself downloads from npm and needs network). Install from the package, in the app's root:

```bash
npx shadcn@4 add ./node_modules/@aotter/mantle-admin/dist/registry/admin-cell.json
```

The file lands in `src/admin/<item>.tsx` (the item's `target` ignores aliases). The CLI needs a `tsconfig.json` and a `components.json` in the app's root; this minimal one works, because no alias or stylesheet is used:

```json
{
  "$schema": "https://ui.shadcn.com/schema.json",
  "style": "new-york",
  "rsc": false,
  "tsx": true,
  "tailwind": { "config": "", "css": "", "baseColor": "neutral", "cssVariables": true },
  "aliases": { "components": "@/components", "utils": "@/lib/utils" }
}
```

The CLI removes a comment above a file's first import, so each item keeps its header below the imports. Import it in `src/admin.tsx` and name the slot, replacing the sample collection, field, View and operation with your own:

```tsx
import { AdminCell } from "./admin/admin-cell";

export default defineAdmin(admin, { components: { "cell:requests.status": AdminCell } });
```

| Item | Slots | Surface |
| --- | --- | --- |
| `admin-cell` | `cell:view:<view>.<column>` | both (also reusable as a browser collection cell) |
| `admin-input` | `input:<schema>.<field>` | browser |
| `admin-record-actions` | `record.actions:<schema>` (runs an operation with `useOperation`) | browser |
| `admin-record-aside` | `record.aside:<schema>` (lists a View's rows with `useView`) | browser |
| `admin-sidebar` | `Sidebar` (`renderDefault` with a footer link) | browser |
| `admin-home` | `Home` (`renderDefault` under a section that reads a View) | browser |

Each file starts with a comment naming its surface and rules, and imports only `react`, `@aotter/mantle-admin/app` and `@aotter/mantle-admin/hooks`. A `both` component also renders in the Admin MCP App, inside a host's sandboxed iframe, so keep it to these rules:

- Read data only through `useView` and `useOperation`; `useEntries`, `useEntry`, `useCollectionTotal`, `useMe` and `useBadges` read `unavailable` there. Declare what a card needs as an admin View.
- Link only with `<AdminLink>` or `useOpenLink()`; never `window.open` or `target="_blank"`.
- No `fetch`, no `document.cookie` or `localStorage` authentication, no remote origin that the host's CSP does not allow, and no assumed width.
- Where `useOperation` returns no `run` (a host without server tools), show the control disabled with a note rather than throwing or vanishing.
- Branch on `useAdminSurface()` (or the `surface` prop) if you must, and render something sensible in both branches.
