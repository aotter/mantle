import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { ImageOff, Images, X } from "lucide-react";
import { Button } from "@aotter/mantle-ui/kit";
import { usePreferences } from "../../app/preferences";
import { t, type I18nKey } from "../../app/i18n";
import { MediaPicker } from "../../app/media";
import { api } from "../../lib/api";
import type { SiteInfo } from "../../lib/types";
import { cn } from "../../lib/utils";

/** An image's own size in pixels, once it loaded. */
export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

/** A picked media asset and its public URL, which the preview loads; the server stores its own reading of the URL. */
export interface PickedImage {
  readonly asset: string;
  readonly url: string;
}

/**
 * The advice for each image (ADR-0050), warnings only: the logo square, from 192×192 (a phone's home screen icon) to
 * 1024×1024 (beyond it only the download grows); the share image 1.91:1, 1200×630 advised and 600×315 at least. Each
 * returns the warning's key, or none.
 */
const ADVICE = {
  logo: ({ width, height }: ImageSize): I18nKey | undefined =>
    width !== height
      ? "settings.logoNotSquare"
      : width < 192
        ? "settings.logoTooSmall"
        : width > 1024
          ? "settings.logoTooLarge"
          : undefined,
  share: ({ width, height }: ImageSize): I18nKey | undefined =>
    width < 600 || height < 315
      ? "settings.shareImageTooSmall"
      : Math.abs(width / height - 1.91) > 0.05
        ? "settings.shareImageShape"
        : undefined,
} as const;

/**
 * One site image, always an asset of the site's media library: a preview, a pick (or upload) from the library, and the
 * size advice. The image is loaded only to preview and measure it; `onMeasure` gets its size, or `null` when it does not
 * load. Without a media library there is nothing to pick from, and the field says so.
 */
export function ImageSetting({
  kind,
  label,
  description,
  value,
  onChange,
  onMeasure,
}: {
  kind: keyof typeof ADVICE;
  label: string;
  description: string;
  value: PickedImage | null;
  onChange: (value: PickedImage | null) => void;
  onMeasure?: (url: string, size: ImageSize | null) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  const [picking, setPicking] = React.useState(false);
  const [privatePick, setPrivatePick] = React.useState(false);
  const [loaded, setLoaded] = React.useState<{ url: string; size: ImageSize | null } | null>(null);
  const site = useQuery<SiteInfo>({ queryKey: ["site"], queryFn: () => api.get<SiteInfo>("/site") });
  const media = site.data?.capabilities?.media ?? false;
  // uploads go to the first public purpose that takes images; with none, the picker selects existing assets only
  const uploadPurpose = site.data?.media?.purposes?.find(
    purpose => purpose.visibility !== "private" && purpose.required.some(slot => slot.includes("image/")),
  )?.name;
  const url = value?.url ?? "";
  const current = loaded?.url === url ? loaded : null;
  const warning = current?.size ? ADVICE[kind](current.size) : undefined;
  const size = current?.size ? { width: String(current.size.width), height: String(current.size.height) } : undefined;
  const measured = (next: ImageSize | null) => {
    setLoaded({ url, size: next });
    onMeasure?.(url, next);
  };
  return (
    <div className="grid gap-1.5 text-sm" role="group" aria-label={label}>
      <span className="font-medium">{label}</span>
      <span className="text-xs text-muted-foreground">{description}</span>
      <div className="flex flex-wrap items-start gap-3">
        <div
          className={cn(
            "flex shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted/40",
            kind === "logo" ? "size-20" : "aspect-[1.91/1] w-48",
          )}
        >
          {url && current?.size !== null ? (
            <img
              key={url}
              src={url}
              alt=""
              className="size-full object-contain"
              onLoad={event =>
                measured({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })
              }
              onError={() => measured(null)}
            />
          ) : (
            <ImageOff className="size-5 text-muted-foreground" aria-hidden />
          )}
        </div>
        <div className="grid min-w-60 flex-1 gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={!media} onClick={() => setPicking(true)}>
              <Images aria-hidden />
              {t(language, value ? "settings.imageReplace" : "settings.imagePick")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!value}
              onClick={() => {
                setPrivatePick(false);
                onChange(null);
              }}
            >
              <X aria-hidden />
              {t(language, "settings.imageRemove")}
            </Button>
            {size ? (
              <span className="font-mono text-xs text-muted-foreground">{t(language, "settings.imageSize", size)}</span>
            ) : null}
          </div>
          {!media && site.data ? (
            <p className="text-xs text-muted-foreground">{t(language, "settings.imageNeedsMedia")}</p>
          ) : null}
          {privatePick ? (
            <p className="text-xs text-destructive" role="status">
              {t(language, "settings.imagePrivate")}
            </p>
          ) : url && current && !current.size ? (
            <p className="text-xs text-destructive" role="status">
              {t(language, "settings.imageLoadFailed")}
            </p>
          ) : warning ? (
            <p className="text-xs text-[color-mix(in_oklab,var(--warning)_55%,var(--foreground))]" role="status">
              {t(language, warning, size)}
            </p>
          ) : null}
        </div>
      </div>
      <MediaPicker
        open={picking}
        onOpenChange={setPicking}
        uploadPurpose={uploadPurpose}
        onSelect={asset => {
          // a private asset has no public URL: it cannot be an icon or a link preview
          setPrivatePick(!asset.primaryUrl);
          if (asset.primaryUrl) onChange({ asset: asset.id, url: asset.primaryUrl });
        }}
      />
    </div>
  );
}
