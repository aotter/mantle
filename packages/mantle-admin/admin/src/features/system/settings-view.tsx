import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Save } from "lucide-react";
import { usePreferences } from "../../app/preferences";
import { t } from "../../app/i18n";
import { api } from "../../lib/api";
import { Button } from "@aotter/mantle-ui/kit";
import { Input } from "@aotter/mantle-ui/kit";
import { Textarea } from "@aotter/mantle-ui/kit";
import { Skeleton } from "@aotter/mantle-ui/kit";
import { ErrorBox, FormActionBar, OperationErrorBox, PageHeader, SectionCard } from "../../ui/page";
import type { SiteLogo, SiteShareImage, SiteTheme } from "@aotter/mantle/site";
import { ThemeSettings, cleanTheme, reloadSiteTheme } from "./theme-settings";
import { ImageSetting, type ImageSize, type PickedImage } from "./identity-settings";

interface SiteSettings {
  brand: string;
  title: string;
  description: string;
  theme: SiteTheme;
  logo: SiteLogo | null;
  shareImage: SiteShareImage | null;
}

/** The form: each image a picked asset, or `null`. */
interface SettingsForm {
  brand: string;
  title: string;
  description: string;
  theme: SiteTheme;
  logo: PickedImage | null;
  shareImage: PickedImage | null;
  shareImageAlt: string;
}

const toForm = (settings: SiteSettings): SettingsForm => ({
  brand: settings.brand,
  title: settings.title,
  description: settings.description,
  theme: settings.theme ?? {},
  logo: settings.logo ? { asset: settings.logo.asset, url: settings.logo.url } : null,
  shareImage: settings.shareImage ? { asset: settings.shareImage.asset, url: settings.shareImage.url } : null,
  shareImageAlt: settings.shareImage?.alt ?? "",
});

export function SettingsView(): React.ReactElement {
  const { language } = usePreferences();
  const queryClient = useQueryClient();
  const query = useQuery<SiteSettings>({
    queryKey: ["site-settings"],
    queryFn: () => api.get<SiteSettings>("/site-settings"),
  });
  const [form, setForm] = React.useState<SettingsForm | null>(null);
  React.useEffect(() => {
    if (query.data) setForm(toForm(query.data));
  }, [query.data]);
  // the share image's size, measured by its preview: stored for og:image:width and og:image:height
  const [measured, setMeasured] = React.useState<{ url: string; size: ImageSize | null } | null>(null);

  const save = useMutation({
    mutationFn: (next: SettingsForm) => {
      const share = next.shareImage,
        alt = next.shareImageAlt.trim(),
        stored = query.data?.shareImage;
      // a size measured for this image, else the stored one while the asset is unchanged
      const size =
        share && measured?.url === share.url
          ? measured.size
          : share && stored?.asset === share.asset && stored.width && stored.height
            ? { width: stored.width, height: stored.height }
            : null;
      return api.patch<SiteSettings | { ok: true }>("/site-settings", {
        brand: next.brand,
        title: next.title,
        description: next.description,
        theme: cleanTheme(next.theme),
        logo: next.logo ? { asset: next.logo.asset } : null,
        shareImage: share ? { asset: share.asset, ...(size ?? {}), ...(alt ? { alt } : {}) } : null,
      });
    },
    onSuccess: data => {
      reloadSiteTheme();
      void queryClient.invalidateQueries({ queryKey: ["site"] });
      if ("ok" in data) {
        void queryClient.invalidateQueries({ queryKey: ["site-settings"] });
      } else {
        queryClient.setQueryData(["site-settings"], data);
        setForm(toForm(data));
      }
    },
  });

  // an error first: a failed read leaves no form, which is not still loading
  if (query.isError) return <ErrorBox error={query.error} />;
  if (query.isLoading || !form) return <Skeleton className="h-64 w-full" />;
  const dirty = !sameSettings(form, query.data);
  const saved = save.isSuccess && !dirty;

  function change<K extends keyof SettingsForm>(key: K, value: SettingsForm[K]): void {
    save.reset();
    setForm(current => (current ? { ...current, [key]: value } : current));
  }

  return (
    <div className="flex min-h-full flex-col gap-6">
      <PageHeader title={t(language, "settings.page.title")} description={t(language, "settings.page.body")} />
      {save.isError ? <OperationErrorBox error={save.error} /> : null}

      <SectionCard className="grid max-w-5xl gap-4">
        <SectionIntro title={t(language, "settings.brandSection")} body={t(language, "settings.brandSectionBody")} />
        <Field label={t(language, "settings.siteBrand")} description={t(language, "settings.siteBrandHelp")}>
          <Input value={form.brand} onChange={event => change("brand", event.target.value)} />
        </Field>
        <Field label={t(language, "settings.siteTitle")} description={t(language, "settings.siteTitleHelp")}>
          <Input value={form.title} onChange={event => change("title", event.target.value)} />
        </Field>
        <Field
          label={t(language, "settings.siteDescription")}
          description={t(language, "settings.siteDescriptionHelp")}
        >
          <Textarea
            className="min-h-24"
            value={form.description}
            onChange={event => change("description", event.target.value)}
          />
        </Field>
        <ImageSetting
          kind="logo"
          label={t(language, "settings.logo")}
          description={t(language, "settings.logoHelp")}
          value={form.logo}
          onChange={image => change("logo", image)}
        />
        <ImageSetting
          kind="share"
          label={t(language, "settings.shareImage")}
          description={t(language, "settings.shareImageHelp")}
          value={form.shareImage}
          onChange={image => change("shareImage", image)}
          onMeasure={(url, size) => setMeasured({ url, size })}
        />
        {form.shareImage ? (
          <Field label={t(language, "settings.shareImageAlt")} description={t(language, "settings.shareImageAltHelp")}>
            <Input
              value={form.shareImageAlt}
              maxLength={300}
              onChange={event => change("shareImageAlt", event.target.value)}
            />
          </Field>
        ) : null}
      </SectionCard>

      <SectionCard className="grid max-w-5xl gap-4">
        <SectionIntro title={t(language, "settings.themeSection")} body={t(language, "settings.themeSectionBody")} />
        <ThemeSettings theme={form.theme} onChange={theme => change("theme", theme)} />
      </SectionCard>

      <FormActionBar
        status={
          save.isPending
            ? t(language, "crud.saving")
            : dirty
              ? t(language, "common.unsavedChanges")
              : saved
                ? t(language, "common.saved")
                : undefined
        }
      >
        <Button onClick={() => save.mutate(form)} disabled={!dirty || save.isPending}>
          <Save className="size-4" aria-hidden />
          {save.isPending ? t(language, "crud.saving") : t(language, "entryEdit.save")}
        </Button>
      </FormActionBar>
    </div>
  );
}

function SectionIntro({ title, body }: { title: string; body: string }): React.ReactElement {
  return (
    <div>
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="mt-1 text-sm text-muted-foreground">{body}</p>
    </div>
  );
}

function Field({
  label,
  description,
  children,
}: {
  label: string;
  description?: React.ReactNode;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <label className="grid gap-1.5 text-sm font-medium">
      <span>{label}</span>
      {description ? <span className="text-xs font-normal text-muted-foreground">{description}</span> : null}
      {children}
    </label>
  );
}

function sameSettings(a: SettingsForm, b: SiteSettings | undefined): boolean {
  const comparable = (form: SettingsForm) =>
    JSON.stringify([
      form.brand,
      form.title,
      form.description,
      cleanTheme(form.theme ?? {}),
      form.logo?.asset ?? null,
      form.shareImage?.asset ?? null,
      form.shareImage ? form.shareImageAlt.trim() : "",
    ]);
  return Boolean(b) && comparable(a) === comparable(toForm(b!));
}
