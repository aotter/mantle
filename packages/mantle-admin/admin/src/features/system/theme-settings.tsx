import * as React from "react";
import { X } from "lucide-react";
import type { SiteTheme, SiteThemeFont, SiteThemeToken } from "@aotter/mantle/site";
import { usePreferences } from "../../app/preferences";
import { t, type I18nKey } from "../../app/i18n";
import { cn } from "../../lib/utils";
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@aotter/mantle-ui/kit";

type Scheme = "light" | "dark";
/** The editor's groups: every token of `SITE_THEME_TOKENS`, once (the type check below holds the list to it). */
const GROUPS = [
  {
    key: "settings.themeBrand",
    open: true,
    tokens: [
      "primary",
      "primary-foreground",
      "secondary",
      "secondary-foreground",
      "accent",
      "accent-foreground",
      "ring",
    ],
  },
  { key: "settings.themeStatus", open: true, tokens: ["destructive", "success", "warning", "info"] },
  {
    key: "settings.themeSurfaces",
    open: false,
    tokens: [
      "background",
      "foreground",
      "card",
      "card-foreground",
      "popover",
      "popover-foreground",
      "muted",
      "muted-foreground",
      "border",
      "input",
      "input-background",
      "app-base",
    ],
  },
  {
    key: "settings.themeSidebar",
    open: false,
    tokens: [
      "sidebar",
      "sidebar-foreground",
      "sidebar-primary",
      "sidebar-primary-foreground",
      "sidebar-accent",
      "sidebar-accent-foreground",
      "sidebar-border",
      "sidebar-ring",
    ],
  },
  { key: "settings.themeCharts", open: false, tokens: ["chart-1", "chart-2", "chart-3", "chart-4", "chart-5"] },
] as const satisfies readonly { key: I18nKey; open: boolean; tokens: readonly SiteThemeToken[] }[];
// a token added to Core's list without a place here is a type error
type Listed = (typeof GROUPS)[number]["tokens"][number];
const everyTokenListed: [Exclude<SiteThemeToken, Listed>] extends [never] ? true : never = true;
void everyTokenListed;
const FONTS: readonly SiteThemeFont[] = ["system", "serif", "rounded", "mono"];
/** Text and the surface it sits on, checked against WCAG AA. */
const PAIRS: readonly (readonly [SiteThemeToken, SiteThemeToken])[] = [
  ["foreground", "background"],
  ["card-foreground", "card"],
  ["popover-foreground", "popover"],
  ["primary-foreground", "primary"],
  ["secondary-foreground", "secondary"],
  ["accent-foreground", "accent"],
  ["muted-foreground", "background"],
  ["sidebar-foreground", "sidebar"],
  ["sidebar-primary-foreground", "sidebar-primary"],
  ["sidebar-accent-foreground", "sidebar-accent"],
];

/**
 * The colour forms Core stores (`CSS_COLOR` of `packages/mantle/src/kernel/css-color.ts`, which this mirrors): hex, or
 * rgb(), hsl(), lab(), lch(), oklab() or oklch() of plain numbers. The browser accepts more (named colours,
 * `color-mix()`, `var()`), which the save would refuse.
 */
const PART = String.raw`(?:[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:%|deg|g?rad|turn)?|none)`;
const THEME_COLOUR = new RegExp(
  String.raw`^(?:#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})|(?:rgba?|hsla?|oklch|oklab|lab|lch)\(\s*(?:${PART}(?:\s*,\s*${PART}){2,3}|${PART}(?:\s+${PART}){2}(?:\s*/\s*${PART})?)\s*\))$`,
  "i",
);
/** Whether a typed colour is one the site theme can store (surrounding spaces are trimmed on save). */
export const isThemeColour = (value: string): boolean => THEME_COLOUR.test(value.trim());

/** The site theme link in Admin's shell, re-fetched after a save so the page shows the stored look at once. */
export function reloadSiteTheme(): void {
  const link = document.querySelector<HTMLLinkElement>("link[data-mantle-site-theme]");
  if (link) link.href = `/admin/api/site-theme.css?v=${Date.now()}`;
}

/** The theme as the server stores it: empty values and empty schemes dropped. */
export function cleanTheme(theme: SiteTheme): SiteTheme {
  const colours = (values: SiteTheme["light"]) =>
    Object.fromEntries(
      Object.entries(values ?? {})
        .filter(([, value]) => value?.trim())
        .map(([k, v]) => [k, v!.trim()]),
    );
  const light = colours(theme.light),
    dark = colours(theme.dark);
  return {
    ...(Object.keys(light).length ? { light } : {}),
    ...(Object.keys(dark).length ? { dark } : {}),
    ...(theme.radius?.trim() ? { radius: theme.radius.trim() } : {}),
    ...(theme.font ? { font: theme.font } : {}),
  };
}

export function ThemeSettings({
  theme,
  onChange,
}: {
  theme: SiteTheme;
  onChange: (next: SiteTheme) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  const [scheme, setScheme] = React.useState<Scheme>(() =>
    document.documentElement.classList.contains("dark") ? "dark" : "light",
  );
  const values = theme[scheme] ?? {};
  const set = (token: SiteThemeToken, value: string) => {
    const { [token]: _old, ...rest } = values;
    onChange({ ...theme, [scheme]: value ? { ...rest, [token]: value } : rest });
  };
  const warnings = useContrastWarnings(values, scheme);
  return (
    <div className="grid gap-4">
      <Tabs value={scheme} onValueChange={next => setScheme(next as Scheme)}>
        <TabsList>
          <TabsTrigger value="light">{t(language, "settings.themeLight")}</TabsTrigger>
          <TabsTrigger value="dark">{t(language, "settings.themeDark")}</TabsTrigger>
        </TabsList>
      </Tabs>
      <p className="text-xs text-muted-foreground">{t(language, "settings.themeColorHelp")}</p>
      {GROUPS.map(group => (
        <details key={`${scheme}:${group.key}`} open={group.open} className="rounded-lg border px-3 py-2">
          <summary className="cursor-pointer text-sm font-medium">{t(language, group.key)}</summary>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {group.tokens.map(token => (
              <ColourField
                key={token}
                token={token}
                value={values[token] ?? ""}
                onChange={value => set(token, value)}
                clearLabel={t(language, "settings.themeClear", { name: `--${token}` })}
              />
            ))}
          </div>
        </details>
      ))}
      {warnings.length ? (
        <ul
          className="grid gap-1 text-sm text-[color-mix(in_oklab,var(--warning)_55%,var(--foreground))]"
          role="status"
        >
          {warnings.map(([text, surface, ratio]) => (
            <li key={`${text}:${surface}`}>
              {t(language, "settings.themeContrast", { text: `--${text}`, surface: `--${surface}`, ratio })}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="grid gap-1.5 text-sm font-medium">
          <span>{t(language, "settings.themeRadius")}</span>
          <span className="text-xs font-normal text-muted-foreground">{t(language, "settings.themeRadiusHelp")}</span>
          <Input
            value={theme.radius ?? ""}
            placeholder="0.625rem"
            onChange={event => onChange({ ...theme, radius: event.target.value })}
          />
        </label>
        <div className="grid gap-1.5 text-sm font-medium">
          <span>{t(language, "settings.themeFont")}</span>
          <span className="text-xs font-normal text-muted-foreground">{t(language, "settings.themeFontHelp")}</span>
          <Select
            value={theme.font ?? "__default"}
            onValueChange={next => {
              const { font: _font, ...rest } = theme;
              onChange(next === "__default" ? rest : { ...rest, font: next as SiteThemeFont });
            }}
          >
            <SelectTrigger aria-label={t(language, "settings.themeFont")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__default">{t(language, "settings.themeFontDefault")}</SelectItem>
              {FONTS.map(font => (
                <SelectItem key={font} value={font}>
                  {t(language, `settings.themeFont.${font}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
    </div>
  );
}

function ColourField({
  token,
  value,
  onChange,
  clearLabel,
}: {
  token: SiteThemeToken;
  value: string;
  onChange: (value: string) => void;
  clearLabel: string;
}): React.ReactElement {
  const id = `theme-${token}`;
  // the swatch shows a colour the theme can store (as the browser paints it); the picker itself takes and gives
  // #rrggbb. Unset or not storable, the swatch is striped (a black picker would read as "black") and the field invalid.
  const invalid = !!value.trim() && !isThemeColour(value);
  const bytes = value && !invalid ? rgb(value) : undefined;
  const hex = bytes ? `#${bytes.map(byte => byte.toString(16).padStart(2, "0")).join("")}` : "#000000";
  return (
    <div className="flex items-center gap-2">
      <span
        className={cn(
          "relative size-8 shrink-0 overflow-hidden rounded-md border",
          !bytes && "border-dashed bg-[repeating-linear-gradient(135deg,var(--border)_0_2px,transparent_2px_6px)]",
        )}
        style={bytes ? { background: hex } : undefined}
      >
        <input
          type="color"
          aria-label={`--${token}`}
          className="absolute inset-0 size-full cursor-pointer opacity-0"
          value={hex}
          onChange={event => onChange(event.target.value)}
        />
      </span>
      <label htmlFor={id} className="w-44 shrink-0 truncate font-mono text-xs">
        --{token}
      </label>
      <Input
        id={id}
        value={value}
        spellCheck={false}
        aria-invalid={invalid || undefined}
        onChange={event => onChange(event.target.value)}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={clearLabel}
        disabled={!value}
        onClick={() => onChange("")}
      >
        <X aria-hidden />
      </Button>
    </div>
  );
}

/**
 * The pairs below 4.5:1, as `[text, surface, ratio]`. A token the theme leaves out is read from the page when the scheme
 * edited is the one shown; otherwise the pair is not checked. A value the theme cannot store is not checked; the page's
 * own may be any CSS colour form, which the browser resolves.
 */
function useContrastWarnings(values: SiteTheme["light"] & object, scheme: Scheme): [string, string, string][] {
  return React.useMemo(() => {
    const shown = document.documentElement.classList.contains("dark") ? "dark" : "light";
    const page = getComputedStyle(document.documentElement);
    const colour = (token: SiteThemeToken) => {
      const set = values[token];
      if (set !== undefined) return isThemeColour(set) ? set : undefined;
      return scheme === shown ? page.getPropertyValue(`--${token}`).trim() || undefined : undefined;
    };
    return PAIRS.flatMap(([text, surface]) => {
      if (values[text] === undefined && values[surface] === undefined) return [];
      const a = colour(text),
        b = colour(surface);
      const ratio = a && b ? contrast(a, b) : undefined;
      return ratio !== undefined && ratio < 4.5 ? [[text, surface, ratio.toFixed(2)] as [string, string, string]] : [];
    });
  }, [values, scheme]);
}

let canvas: CanvasRenderingContext2D | null | undefined;
/** sRGB bytes of a CSS colour, painted over white (an alpha colour is seen over the page), or undefined if invalid. */
function rgb(colour: string): [number, number, number] | undefined {
  if (!CSS.supports("color", colour)) return undefined;
  canvas ??= Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", {
    willReadFrequently: true,
  });
  if (!canvas) return undefined;
  canvas.fillStyle = "#fff";
  canvas.fillRect(0, 0, 1, 1);
  canvas.fillStyle = colour;
  canvas.fillRect(0, 0, 1, 1);
  const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!];
}

function contrast(a: string, b: string): number | undefined {
  const luminance = (colour: string) => {
    const bytes = rgb(colour);
    if (!bytes) return undefined;
    const [r, g, b] = bytes.map(c => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [
      number,
      number,
      number,
    ];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const la = luminance(a),
    lb = luminance(b);
  if (la === undefined || lb === undefined) return undefined;
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}
