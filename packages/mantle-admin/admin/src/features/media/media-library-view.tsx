import * as React from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Copy,
  ExternalLink,
  FileText,
  Images,
  Lock,
  Search,
  Trash2,
  Upload,
  type LucideIcon,
} from "lucide-react";
import { useAdminLocation, useAdminRouter } from "../../app/router";
import { t } from "../../app/i18n";
import { usePreferences, type AdminLanguage } from "../../app/preferences";
import { api, ApiError, refusalOf } from "../../lib/api";
import type { MediaLibraryItem, MediaLibraryListResult, MediaPurposePolicy, SiteInfo } from "../../lib/types";
import { cn } from "../../lib/utils";
import { Button } from "@aotter/mantle-ui/kit";
import { Input } from "@aotter/mantle-ui/kit";
import { Skeleton } from "@aotter/mantle-ui/kit";
import { useConfirm } from "../../ui/confirm-dialog";
import { EmptyState, ErrorBox, LoadMore, PageHeader } from "../../ui/page";
import { acceptFor, selectPurpose, uploadMediaAsset } from "./media-upload";
import { pagedQueryOptions } from "../../lib/queries";
import { formatTimestampMs } from "../content/field-render";

const MEDIA_SETUP_GUIDE_URL = "https://developers.cloudflare.com/r2/get-started/workers-api/";
const MEDIA_SETUP_PROMPT = `Enable Mantle's generated site/media capability for this app. Declare siteDefaults with media purposes, run mantle generate --site <module>, and apply the deployment schema. For Cloudflare, use r2MediaStorage from @aotter/mantle/media/r2 with an app-owned R2 binding, signer, endpoint and publicBase; keep S3 credentials in Worker secrets. Pass that storage as the generated admin handler's media option. Deploy and verify /admin/api/site capabilities and the upload, direct PUT, commit and delete flows.`;

/** Full-page media library for committed assets. */
export function MediaLibraryView(): React.ReactElement {
  const { language } = usePreferences();
  const location = useAdminLocation();
  const params = new URLSearchParams(location.search);
  const searchTerm = params.get("search")?.trim() ?? "";

  const site = useQuery<SiteInfo>({
    queryKey: ["site"],
    queryFn: () => api.get<SiteInfo>("/site"),
  });
  const purposes = site.data?.media?.purposes ?? [];

  return (
    <div>
      <PageHeader
        eyebrow={t(language, "nav.media")}
        title={t(language, "media.title")}
        description={t(language, "media.description")}
      />
      <MediaBrowser language={language} purposes={purposes} searchTerm={searchTerm} emptyIcon={Images} showSearch />
    </div>
  );
}

/** Shared browser: grid + upload + pagination. Reused by the full-page
 *  view and the picker dialogs. When `onPick` is set (picker mode), the
 *  grid shows thumbnails only, each a button that picks it, with no
 *  editing, deleting or details; a private asset shows a lock. */
export function MediaBrowser({
  language,
  purposes,
  searchTerm,
  emptyIcon,
  onPick,
  showSearch = false,
  onSearch,
  preferredPurpose,
}: {
  language: AdminLanguage;
  purposes: readonly MediaPurposePolicy[];
  searchTerm: string;
  emptyIcon: LucideIcon;
  onPick?: (item: MediaLibraryItem) => void;
  showSearch?: boolean;
  onSearch?: (search: string) => void;
  preferredPurpose?: string;
}): React.ReactElement {
  const queryClient = useQueryClient();
  const page1 = useInfiniteQuery(
    pagedQueryOptions(["media", searchTerm], cursor => {
      const qs = new URLSearchParams({ limit: "60" });
      if (searchTerm) qs.set("search", searchTerm);
      if (cursor) qs.set("cursor", cursor);
      return api.get<MediaLibraryListResult>(`/media?${qs.toString()}`);
    }),
  );
  const items = page1.data?.pages.flatMap(page => page.items) ?? [];
  const mediaNotConfigured = isMediaNotConfigured(page1.error);

  const [uploading, setUploading] = React.useState(false);
  const [uploadError, setUploadError] = React.useState<string | null>(null);
  const [dragging, setDragging] = React.useState(false);
  const fileRef = React.useRef<HTMLInputElement | null>(null);
  const canUpload = purposes.length > 0 && !uploading;

  const refresh = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["media"] });
  }, [queryClient]);

  async function uploadFiles(files: FileList | File[]): Promise<void> {
    const list = Array.from(files);
    if (list.length === 0) return;
    setUploading(true);
    setUploadError(null);
    try {
      // Upload each file independently so one failure doesn't abort the
      // rest — successfully-uploaded files must still land in the grid,
      // and the operator should see how many failed rather than a single
      // opaque error hiding partial success (#F4).
      const results = await Promise.allSettled(
        list.map(file => uploadMediaAsset({ file, purposes, preferredPurpose, language })),
      );
      const succeeded = results.filter(r => r.status === "fulfilled").length;
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      // Refresh if ANY upload succeeded so the new assets appear.
      if (succeeded > 0) refresh();
      if (failures.length > 0) {
        // every failed file says why: a batch can mix types the purpose takes with ones it does not
        const detailMsg = failures
          .map(({ reason }) => (reason instanceof Error ? reason.message : String(reason)))
          .join(" ");
        setUploadError(
          `${t(language, "media.uploadFailed", {
            count: String(failures.length),
            total: String(list.length),
          })} ${detailMsg}`.trim(),
        );
      }
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  if (mediaNotConfigured) {
    return <MediaSetupState language={language} />;
  }

  return (
    <>
      {showSearch ? <MediaSearch searchTerm={searchTerm} language={language} onSearch={onSearch} /> : null}
      <div
        onDragOver={e => {
          if (!canUpload) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={e => {
          if (!canUpload) return;
          e.preventDefault();
          setDragging(false);
          void uploadFiles(e.dataTransfer.files);
        }}
        className={cn(
          "rounded-xl border border-dashed p-4 transition-colors",
          dragging ? "border-primary bg-accent/40" : "border-transparent",
        )}
      >
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="default"
            onClick={() => fileRef.current?.click()}
            disabled={!canUpload}
            title={purposes.length === 0 ? t(language, "media.noPurpose") : undefined}
          >
            <Upload className="size-4" aria-hidden />
            {uploading ? t(language, "media.uploading") : t(language, "media.upload")}
          </Button>
          <span className="text-xs text-muted-foreground">{t(language, "media.dropHere")}</span>
          <input
            ref={fileRef}
            type="file"
            accept={acceptFor(selectPurpose(purposes, preferredPurpose))}
            multiple
            className="hidden"
            onChange={e => {
              if (e.currentTarget.files) void uploadFiles(e.currentTarget.files);
            }}
          />
        </div>

        {uploadError ? <p className="mb-3 text-xs text-destructive">{uploadError}</p> : null}
        {page1.isError && !page1.data ? <ErrorBox error={page1.error} /> : null}

        {page1.isLoading ? (
          <MediaSkeleton pick={Boolean(onPick)} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={emptyIcon}
            title={t(language, "media.empty.title")}
            description={
              searchTerm ? t(language, "media.empty.search", { search: searchTerm }) : t(language, "media.empty.all")
            }
          />
        ) : (
          <div className={onPick ? PICK_GRID : "grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4"}>
            {items.map(item =>
              onPick ? (
                <MediaPickTile key={item.id} item={item} language={language} onPick={onPick} />
              ) : (
                <MediaTile key={item.id} item={item} language={language} onChanged={refresh} />
              ),
            )}
          </div>
        )}

        <LoadMore query={page1} count={items.length} language={language} />
      </div>
    </>
  );
}

function MediaSetupState({ language }: { language: AdminLanguage }): React.ReactElement {
  const [copied, setCopied] = React.useState(false);

  async function copySetupPrompt(): Promise<void> {
    try {
      await navigator.clipboard.writeText(MEDIA_SETUP_PROMPT);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  }

  return (
    <EmptyState
      icon={Images}
      title={t(language, "media.setup.title")}
      description={
        <>
          {t(language, "media.setup.body")}
          <span className="mt-2 block">{t(language, "media.setup.cloudflare")}</span>
        </>
      }
      action={
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" onClick={() => void copySetupPrompt()}>
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
            {t(language, copied ? "media.setup.copied" : "media.setup.copy")}
          </Button>
          <Button asChild variant="outline">
            <a href={MEDIA_SETUP_GUIDE_URL} target="_blank" rel="noreferrer">
              <ExternalLink aria-hidden />
              {t(language, "media.setup.guide")}
            </a>
          </Button>
        </div>
      }
    />
  );
}

export function isMediaNotConfigured(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 501) return false;
  return refusalOf(error.body)?.code === "MEDIA_NOT_CONFIGURED";
}

/** The picker's grid: thumbnails only, as many columns as the dialog fits. */
const PICK_GRID = "grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-2";

/**
 * One asset in the picker: its whole thumbnail (contained, so its shape shows), the whole tile the button. An asset without a public URL (private) has
 * no thumbnail and shows a lock; a file that is not an image shows its name, its only distinguishing mark. Alt text or
 * the file name is the tooltip.
 */
function MediaPickTile({
  item,
  language,
  onPick,
}: {
  item: MediaLibraryItem;
  language: AdminLanguage;
  onPick: (item: MediaLibraryItem) => void;
}): React.ReactElement {
  // an item without a type predates files that are not images
  const image = !item.mime || item.mime.startsWith("image/");
  const locked = !item.primaryUrl;
  return (
    <button
      type="button"
      className="group relative aspect-square overflow-hidden rounded-md border bg-muted/40 outline-none transition hover:ring-2 hover:ring-primary focus-visible:ring-2 focus-visible:ring-ring"
      title={item.alt || item.filename || item.id}
      aria-label={`${t(language, "media.use")}: ${item.alt || item.filename || item.id}`}
      onClick={() => onPick(item)}
    >
      {item.primaryUrl && image ? (
        <img src={item.primaryUrl} alt={item.alt ?? ""} loading="lazy" className="size-full object-contain p-1" />
      ) : (
        <span
          className="flex size-full flex-col items-center justify-center gap-1.5 p-2 text-center text-muted-foreground"
          data-media-file={image ? undefined : ""}
        >
          {image ? <Images className="size-5" aria-hidden /> : <FileText className="size-5" aria-hidden />}
          {image ? null : (
            <span className="line-clamp-2 break-all text-[11px]">{item.filename ?? item.mime ?? item.id}</span>
          )}
        </span>
      )}
      {locked ? (
        <span
          className="absolute right-1 top-1 inline-flex size-5 items-center justify-center rounded-full bg-background/90 text-muted-foreground shadow-sm"
          title={t(language, "media.private")}
        >
          <Lock className="size-3" aria-label={t(language, "media.private")} />
        </span>
      ) : null}
    </button>
  );
}

function MediaTile({
  item,
  language,
  onChanged,
}: {
  item: MediaLibraryItem;
  language: AdminLanguage;
  onChanged: () => void;
}): React.ReactElement {
  const [alt, setAlt] = React.useState(item.alt ?? "");
  const [caption, setCaption] = React.useState(item.caption ?? "");
  const [copied, setCopied] = React.useState(false);
  const dirty = alt !== (item.alt ?? "") || caption !== (item.caption ?? "");
  // an item without a type predates files that are not images
  const image = !item.mime || item.mime.startsWith("image/");

  const save = useMutation({
    mutationFn: () => api.patch<MediaLibraryItem>(`/media/${encodeURIComponent(item.id)}`, { alt, caption }),
    onSuccess: onChanged,
  });
  const remove = useMutation({
    mutationFn: () => api.delete<{ deleted: boolean }>(`/media/${encodeURIComponent(item.id)}`),
    onSuccess: onChanged,
  });

  const confirm = useConfirm();

  async function confirmDelete(): Promise<void> {
    if (!(await confirm({ description: t(language, "media.deleteConfirm") }))) return;
    remove.mutate();
  }

  async function copyId(): Promise<void> {
    try {
      await navigator.clipboard.writeText(item.id);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border bg-card">
      <div className="relative aspect-square bg-muted/40">
        {item.primaryUrl && image ? (
          <img src={item.primaryUrl} alt={item.alt ?? ""} loading="lazy" className="size-full object-contain p-1.5" />
        ) : (
          <div
            className="flex size-full flex-col items-center justify-center gap-2 p-3 text-center text-muted-foreground"
            data-media-file={image ? undefined : ""}
          >
            {image ? <Images className="size-6" aria-hidden /> : <FileText className="size-6" aria-hidden />}
            {image ? null : (
              <span className="line-clamp-2 break-all text-xs">{item.filename ?? item.mime ?? item.id}</span>
            )}
          </div>
        )}
      </div>

      <div className="flex flex-1 flex-col gap-2 p-3">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <button
            type="button"
            className="group inline-flex items-center gap-1 font-mono hover:text-foreground"
            title={t(language, "media.copyId")}
            onClick={() => void copyId()}
          >
            {item.id.slice(0, 8)}
            {copied ? (
              <Check className="size-3 text-[color:var(--success)]" aria-hidden />
            ) : (
              <Copy className="size-3 opacity-40 transition-opacity group-hover:opacity-80" aria-hidden />
            )}
          </button>
          <span>{formatByteSize(item.byteSize)}</span>
        </div>

        <>
          {image || item.alt ? (
            <Input
              value={alt}
              placeholder={t(language, "media.altPlaceholder")}
              aria-label={t(language, "media.alt")}
              onChange={e => setAlt(e.target.value)}
            />
          ) : null}
          <Input
            value={caption}
            placeholder={t(language, "media.captionPlaceholder")}
            aria-label={t(language, "media.caption")}
            onChange={e => setCaption(e.target.value)}
          />
          <div className="mt-1 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              {item.primaryUrl ? (
                <Button asChild variant="ghost" size="icon-sm">
                  <a
                    href={item.primaryUrl}
                    target="_blank"
                    rel="noreferrer"
                    title={t(language, "media.open")}
                    aria-label={t(language, "media.open")}
                  >
                    <ExternalLink className="size-3.5" aria-hidden />
                  </a>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title={t(language, "media.delete")}
                aria-label={t(language, "media.delete")}
                disabled={remove.isPending}
                onClick={() => void confirmDelete()}
              >
                <Trash2 className="size-3.5" aria-hidden />
              </Button>
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!dirty || save.isPending}
              onClick={() => save.mutate()}
            >
              {save.isPending
                ? t(language, "media.saving")
                : save.isSuccess && !dirty
                  ? t(language, "media.saved")
                  : t(language, "media.save")}
            </Button>
          </div>
          {save.isError ? <ErrorBox error={save.error} /> : null}
          {remove.isError ? <ErrorBox error={remove.error} /> : null}
        </>
        <p className="text-[11px] text-muted-foreground">
          {t(language, "media.uploaded", { date: formatTimestampMs(item.createdAt) ?? "-" })}
        </p>
      </div>
    </div>
  );
}

function MediaSearch({
  searchTerm,
  language,
  onSearch,
}: {
  searchTerm: string;
  language: AdminLanguage;
  onSearch?: (search: string) => void;
}): React.ReactElement {
  const { navigate } = useAdminRouter();
  const [draft, setDraft] = React.useState(searchTerm);
  React.useEffect(() => setDraft(searchTerm), [searchTerm]);
  return (
    <form
      className="mb-4 max-w-xl"
      role="search"
      onSubmit={e => {
        e.preventDefault();
        const next = draft.trim();
        if (onSearch) {
          onSearch(next);
          return;
        }
        const p = new URLSearchParams();
        if (next) p.set("search", next);
        const suffix = p.toString();
        // SPA navigation (#F8) — a hard reload here dropped the whole
        // client app state on every search.
        navigate(`/admin/media${suffix ? `?${suffix}` : ""}`);
      }}
    >
      <label className="relative block">
        <Search
          className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          className="pl-9"
          value={draft}
          onChange={e => setDraft(e.target.value)}
          placeholder={t(language, "media.searchPlaceholder")}
          aria-label={t(language, "media.searchPlaceholder")}
        />
      </label>
    </form>
  );
}

function MediaSkeleton({ pick }: { pick: boolean }): React.ReactElement {
  if (pick)
    return (
      <div className={PICK_GRID}>
        {[0, 1, 2, 3, 4, 5, 6, 7].map(i => (
          <Skeleton key={i} className="aspect-square rounded-md" />
        ))}
      </div>
    );
  return (
    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
      {[0, 1, 2, 3, 4, 5, 6, 7].map(i => (
        <div key={i} className="overflow-hidden rounded-lg border">
          <Skeleton className="aspect-square rounded-none" />
          <div className="space-y-2 p-3">
            <Skeleton className="h-3 w-1/2" />
            <Skeleton className="h-8" />
          </div>
        </div>
      ))}
    </div>
  );
}

function formatByteSize(bytes: number | null): string {
  if (bytes == null || !Number.isFinite(bytes)) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
