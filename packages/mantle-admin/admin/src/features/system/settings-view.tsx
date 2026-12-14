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
import type { SiteTheme } from "@aotter/mantle/site";
import { ThemeSettings, cleanTheme, reloadSiteTheme } from "./theme-settings";

interface SiteSettings {
  brand: string;
  title: string;
  description: string;
  theme: SiteTheme;
}

/** The form: the settings, with the theme always an object. */
interface SettingsForm {
  brand: string;
  title: string;
  description: string;
  theme: SiteTheme;
}

const toForm = (settings: SiteSettings): SettingsForm => ({
  brand: settings.brand,
  title: settings.title,
  description: settings.description,
  theme: settings.theme ?? {},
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

  const save = useMutation({
    mutationFn: (next: SettingsForm) =>
      api.patch<SiteSettings | { ok: true }>("/site-settings", { ...next, theme: cleanTheme(next.theme) }),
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
    JSON.stringify([form.brand, form.title, form.description, cleanTheme(form.theme ?? {})]);
  return Boolean(b) && comparable(a) === comparable(toForm(b!));
}
