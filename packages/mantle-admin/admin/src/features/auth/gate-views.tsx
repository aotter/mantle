import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, LogOut } from "lucide-react";
import { AuthCard, Button, CardContent, CardDescription, CardHeader, CardTitle, Skeleton } from "@aotter/mantle-ui/kit";
import { usePreferences } from "../../app/preferences";
import { t } from "../../app/i18n";
import { signOut } from "../../lib/auth";
import { LanguagePreferenceDropdown, ThemeToggle } from "../../layout/preference-controls";
import { Empty, Slot, useHasSlot } from "../../app/slots";
import type { AdminBrand, BrandPlacement } from "../../app/slot-props";
import { api } from "../../lib/api";

export function AdminAuthCard({
  children,
  wide,
  placement,
}: React.PropsWithChildren<{ wide?: boolean; placement: BrandPlacement }>) {
  return (
    <AuthCard
      wide={wide}
      className="[&>[data-slot=card-header]]:pe-24"
      action={
        <div className="flex items-center gap-1">
          <LanguagePreferenceDropdown compact />
          <ThemeToggle />
        </div>
      }
    >
      <PreAuthBrand placement={placement} stacked className="px-(--card-spacing) pe-24" />
      {children}
    </AuthCard>
  );
}

/** The site's public name and icon (`GET /admin/api/site-brand`, ADR-0050), `null` each when Admin has no site. */
export interface PublicSiteBrand {
  readonly name: string | null;
  readonly icon: string | null;
}

/**
 * The site's name and icon before sign-in: what the public route answers, or nothing while it loads or when it fails.
 * Read once per page; the pages before sign-in say which site they belong to with it.
 */
export function usePublicSiteBrand(): PublicSiteBrand | undefined {
  const query = useQuery<PublicSiteBrand>({
    queryKey: ["site-brand"],
    queryFn: async () => {
      const body = await api.get<Partial<PublicSiteBrand>>("/site-brand");
      return {
        name: typeof body?.name === "string" && body.name ? body.name : null,
        icon: typeof body?.icon === "string" && body.icon ? body.icon : null,
      };
    },
    staleTime: Infinity,
    retry: false,
  });
  return query.data;
}

/**
 * The brand outside the console, in a box at most 40px high: the application's `Brand` when it supplies one (#1943),
 * else the site's own name and icon (ADR-0050). Both get the site's name as `title` and its icon as `image`, and
 * `renderDefault` renders the site's (nothing while its name is unknown). Without an application `Brand`, a card
 * (`stacked`) leads with the site's own: its icon large and centred, its name below. The box collapses (`empty:hidden`) when nothing renders: the site's name is not
 * known (yet), or the application's component returns null for this placement or throws (one that needs the sidebar's
 * context). The box is a `peer`, so a placeholder after it shows only then.
 */
function PreAuthBrand({
  placement,
  stacked = false,
  className = "",
}: {
  placement: BrandPlacement;
  stacked?: boolean;
  className?: string;
}): React.ReactNode {
  const app = useHasSlot("Brand");
  const site = usePublicSiteBrand();
  if (!app && !site?.name) return null;
  if (!app && stacked)
    return (
      <div className="flex flex-col items-center gap-3 border-b px-(--card-spacing) pt-4 pb-5 text-center">
        {site!.icon ? <img src={site!.icon} alt="" className="size-16 object-contain" /> : null}
        <span className="max-w-full truncate text-lg font-semibold">{site!.name}</span>
      </div>
    );
  return (
    <div className={`peer flex max-h-10 min-w-0 items-center overflow-hidden empty:hidden ${className}`}>
      {app ? (
        <BrandBoundary>
          <AppBrand placement={placement} site={site} />
        </BrandBoundary>
      ) : (
        <SiteBrand title={site!.name!} image={site!.icon} />
      )}
    </div>
  );
}

function AppBrand({ placement, site }: { placement: BrandPlacement; site?: PublicSiteBrand }): React.ReactElement {
  const { language } = usePreferences();
  return (
    <Slot
      name="Brand"
      Default={site?.name ? SiteBrand : Empty}
      props={{ title: site?.name ?? t(language, "admin.consoleTitle"), image: site?.icon, href: "/admin", placement }}
    />
  );
}

/** The site's name, with its icon when it has one, as the pages before sign-in show it. */
function SiteBrand({ title, image }: AdminBrand): React.ReactElement {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      {image ? <img src={image} alt="" className="size-8 shrink-0 object-contain" /> : null}
      <span className="truncate text-base font-semibold">{title}</span>
    </span>
  );
}

class BrandBoundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render(): React.ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

/**
 * While the session, `me` or a lazy page loads: a neutral page frame, not the sign-in card. A signed-in user who lands
 * here from an app's own sign-in page would otherwise read the card as a second sign-in step (#1943). With `brand`, for
 * the frames shown before the console, the bar shows the application's `Brand` when it renders one there; inside the
 * console the sidebar shows it, so the bar keeps its placeholder.
 */
export function GateLoading({ brand = false }: { brand?: boolean }): React.ReactElement {
  return (
    <div role="status" aria-busy="true" className="min-h-svh bg-background">
      <div className="flex h-14 items-center border-b px-4">
        {brand && <PreAuthBrand placement="loading" />}
        <Skeleton className="h-5 w-32 peer-not-empty:hidden" />
      </div>
      <div className="space-y-3 p-6">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-4 w-full max-w-xl" />
        <Skeleton className="h-4 w-2/3 max-w-md" />
      </div>
    </div>
  );
}

export function GateError({ error }: { error: unknown }): React.ReactElement {
  const { language } = usePreferences();
  const message = error instanceof Error ? error.message : t(language, "common.unknownError");
  return (
    <AdminAuthCard placement="error">
      <CardHeader className="text-center">
        <CardTitle className="text-xl">
          <h1>{t(language, "auth.error.title")}</h1>
        </CardTitle>
        <CardDescription role="alert">{message}</CardDescription>
      </CardHeader>
    </AdminAuthCard>
  );
}

export function AccessDeniedView({ login }: { login: string | null }): React.ReactElement {
  const { language } = usePreferences();
  return (
    <AdminAuthCard wide placement="access-denied">
      <CardHeader className="text-center">
        <div className="mx-auto mb-3 inline-flex size-10 items-center justify-center rounded-full bg-destructive/10 text-destructive">
          <AlertTriangle className="size-5" aria-hidden />
        </div>
        <CardTitle className="text-xl">
          <h1>{t(language, "auth.accessDenied.title")}</h1>
        </CardTitle>
        {login ? (
          <CardDescription className="font-medium text-foreground">
            {t(language, "auth.accessDenied.user", { name: login })}
          </CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="text-center">
        <p className="mb-1 text-sm text-muted-foreground">{t(language, "auth.accessDenied.noAdmin")}</p>
        <p className="mb-6 text-sm text-muted-foreground">{t(language, "auth.accessDenied.askOwner")}</p>
        <Button variant="outline" className="mb-2 w-full" asChild>
          <a href="/admin/connected-apps">{t(language, "oauth.connectedApps")}</a>
        </Button>
        <Button variant="outline" className="w-full" onClick={signOut}>
          <LogOut className="me-2 size-4" aria-hidden />
          {t(language, "common.signOut")}
        </Button>
      </CardContent>
    </AdminAuthCard>
  );
}
