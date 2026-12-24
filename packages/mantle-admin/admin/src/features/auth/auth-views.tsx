import * as React from "react";
import type { OAuthConsentInfo, OAuthConsentRequest } from "@aotter/mantle/auth/oauth";
import { useQuery } from "@tanstack/react-query";
import { CardContent, CardDescription, CardHeader, CardTitle } from "@aotter/mantle-ui/kit";
import { Input } from "@aotter/mantle-ui/kit";
import { SignInButton, SignInFlow } from "@aotter/mantle-ui/kit";
import { Skeleton } from "@aotter/mantle-ui/kit";
import { usePreferences } from "../../app/preferences";
import { t } from "../../app/i18n";
import { authMethodsQueryOptions } from "../../lib/queries";
import { ErrorBox, PageHeader, SectionCard } from "../../ui/page";

import { AdminAuthCard, GateError, GateLoading, usePublicSiteBrand } from "./gate-views";
import { Slot } from "../../app/slots";
import type { SignInMethod, SignInProps } from "../../app/slot-props";

// Per-section spacing. `first:` zeroes top spacing for whichever
// section the server returns first — keeps the spacing rules
// co-located with the section instead of threading an `isFirst` prop.
const SECTION_PLAIN = "first:mt-0 mt-4";
const SECTION_DIVIDED = "first:mt-0 first:border-t-0 first:pt-0 mt-6 border-t border-border pt-4";

/**
 * Normalize the post-login `?return=` target to a same-origin path.
 * Accepts only values that start with a single `/` (rejecting absolute
 * `https://…` and protocol-relative `//host` URLs), falling back to
 * `/admin`. Prevents an open redirect on the OTP success path, which
 * navigates client-side with the raw value.
 */
export function safeReturnPath(raw: string | null | undefined): string {
  if (!raw?.startsWith("/")) return "/admin";
  try {
    const base = "https://mantle.invalid";
    const url = new URL(raw, base);
    return url.origin === base ? `${url.pathname}${url.search}${url.hash}` : "/admin";
  } catch {
    return "/admin";
  }
}

// The signed OAuth query lives in the kit, which a service's own sign-in page uses too.
import { signedOAuthQuery } from "@aotter/mantle-ui/kit";
import { ChangePassword } from "./change-password";
import { AUTH_BASE } from "../../lib/auth";
export { signedOAuthQuery };

// Both moved to the kit component that now owns the email-OTP flow;
// re-exported here so Admin call sites and tests keep one import path.
export { claimInFlight, SignInButton } from "@aotter/mantle-ui/kit";

/**
 * Data-driven sign-in. Fetches `/api/auth/methods` on mount; renders
 * one section per registered method. When `email-otp` is present, a
 * two-step inline form (email → OTP). When `github` is present, a
 * social button.
 *
 * Method labels come from `auth.signIn.method.<kind>.*` i18n keys. The
 * fallback chain is: current language → English → key. Adding a new
 * method is a new union case + new i18n keys. The list renders through the `SignIn` slot, so an application can add
 * methods, set the email input's `autocomplete`, or run its own step after an in-page sign-in (`onSignedIn`).
 */
export function SignInView(): React.ReactElement {
  const { language } = usePreferences();
  const params = new URLSearchParams(window.location.search);
  const ret = safeReturnPath(params.get("return"));
  const oauthQuery = signedOAuthQuery(window.location.search);

  const methods = useQuery<SignInMethod[]>(authMethodsQueryOptions());
  // the tab says which site this sign-in is for, once its name is known
  const siteName = usePublicSiteBrand()?.name;
  React.useEffect(() => {
    if (!siteName) return;
    const before = document.title;
    document.title = `${t(language, "auth.signIn.title")} · ${siteName}`;
    return () => {
      document.title = before;
    };
  }, [language, siteName]);

  return (
    <AdminAuthCard placement="sign-in">
      <CardHeader>
        <CardDescription>{t(language, "auth.signIn.eyebrow")}</CardDescription>
        <CardTitle className="text-xl">
          <h1>{t(language, "auth.signIn.title")}</h1>
        </CardTitle>
      </CardHeader>
      <CardContent>
        {methods.isError ? (
          <p className="mb-4 text-sm text-destructive" role="alert">
            {t(language, "auth.signIn.methodsLoadFailed")}
          </p>
        ) : null}
        {methods.isLoading ? (
          <Skeleton className="h-9 w-full" />
        ) : (
          // Mounted once the list has loaded, failed or come back empty, so a method an application adds still shows.
          <Slot
            name="SignIn"
            Default={SignInMethods}
            props={{
              methods: methods.data ?? [],
              returnTo: ret,
              oauthQuery: oauthQuery || undefined,
              emailAutoComplete: "email",
              onSignedIn: navigateAfterSignIn,
            }}
          />
        )}
      </CardContent>
    </AdminAuthCard>
  );
}

/** The default after an in-page sign-in: the session cookie is set, so the next page load is authenticated. */
function navigateAfterSignIn(next: string): void {
  window.location.assign(next);
}

/** The built-in `SignIn` slot: one section per method. */
function SignInMethods({
  methods,
  returnTo,
  oauthQuery,
  emailAutoComplete,
  onSignedIn,
}: SignInProps): React.ReactElement {
  const { language } = usePreferences();
  if (methods.length === 0)
    return <p className="text-sm text-muted-foreground">{t(language, "auth.signIn.noMethods")}</p>;
  // Wrap so each section's `first:` selectors target the first method in the list, not the first child of the card.
  return (
    <div>
      {methods.map(m => (
        <MethodSection
          key={m.kind === "social" ? `social:${m.provider}` : m.kind === "oauth" ? `oauth:${m.providerId}` : m.kind}
          method={m}
          returnTo={returnTo}
          oauthQuery={oauthQuery}
          emailAutoComplete={emailAutoComplete}
          onSignedIn={onSignedIn}
        />
      ))}
    </div>
  );
}

export function OAuthConsentView(): React.ReactElement {
  const { language } = usePreferences();
  const [submitting, setSubmitting] = React.useState<"approve" | "deny" | null>(null);
  const decision = React.useRef<HTMLInputElement>(null);
  const consent = useQuery<OAuthConsentRequest | null>({
    queryKey: ["oauth-consent", window.location.search],
    queryFn: async () => {
      const response = await fetch(`/oauth/consent/data${window.location.search}`);
      if (response.status === 401) return redirectToSignIn();
      const body = (await response.json()) as { consent: OAuthConsentRequest | null };
      if (response.status === 400) return null;
      if (!response.ok) throw new Error(t(language, "common.failedToLoad"));
      return body.consent;
    },
    retry: false,
  });

  if (consent.isLoading) return <GateLoading brand />;
  if (consent.isError) return <GateError error={consent.error} />;
  if (!consent.data) {
    return (
      <AdminAuthCard wide placement="consent">
        <CardHeader>
          <CardDescription>{t(language, "oauth.consent.eyebrow")}</CardDescription>
          <CardTitle className="text-xl">
            <h1>{t(language, "oauth.consent.invalidTitle")}</h1>
          </CardTitle>
          <CardDescription>{t(language, "oauth.consent.invalidBody")}</CardDescription>
        </CardHeader>
      </AdminAuthCard>
    );
  }

  const destination = new URL(consent.data.redirectUri);
  return (
    <AdminAuthCard wide placement="consent">
      <CardHeader>
        <CardDescription>{t(language, "oauth.consent.eyebrow")}</CardDescription>
        <CardTitle className="text-xl">
          <h1>{t(language, "oauth.consent.heading", { client: consent.data.clientName })}</h1>
        </CardTitle>
        <CardDescription>{t(language, "oauth.consent.body", { client: consent.data.clientName })}</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="mb-6 space-y-3 text-sm">
          <div>
            <dt className="text-muted-foreground">{t(language, "oauth.consent.redirect")}</dt>
            <dd className="break-all font-medium">
              {destination.origin === "null" ? destination.protocol : destination.origin}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t(language, "oauth.consent.scopes")}</dt>
            <dd>
              <ul className="mt-2 flex flex-wrap gap-2">
                {consent.data.scopes.map(scope => (
                  <li key={scope} className="rounded-md border bg-muted px-2 py-1 font-mono text-xs">
                    {scope}
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>
        {consent.data.scopes.includes("offline_access") && (
          <p className="mb-6 text-sm text-muted-foreground">{t(language, "oauth.consent.offline")}</p>
        )}
        <form
          method="post"
          action="/oauth/consent"
          className="flex gap-2 max-sm:flex-col"
          aria-busy={submitting !== null || undefined}
          onSubmit={event => {
            const submitter = event.nativeEvent.submitter as HTMLButtonElement | null;
            if (submitter?.value !== "approve" && submitter?.value !== "deny") return;
            if (decision.current) decision.current.value = submitter.value;
            setSubmitting(submitter.value);
          }}
        >
          <input type="hidden" name="oauth_query" value={consent.data.oauthQuery} />
          <input ref={decision} type="hidden" name="decision" />
          <SignInButton
            type="submit"
            value="approve"
            className="flex-1"
            busy={submitting === "approve"}
            disabled={submitting !== null}
          >
            {t(language, "oauth.consent.approve")}
          </SignInButton>
          <SignInButton
            type="submit"
            value="deny"
            variant="secondary"
            className="flex-1"
            busy={submitting === "deny"}
            disabled={submitting !== null}
          >
            {t(language, "oauth.consent.deny")}
          </SignInButton>
        </form>
      </CardContent>
    </AdminAuthCard>
  );
}

/** Members can manage their own grants without access to admin Admin APIs. */
export function ConnectedAppsPage(): React.ReactElement {
  return (
    <AdminAuthCard wide placement="connected-apps">
      <CardContent className="pt-6">
        <ConnectedAppsView />
      </CardContent>
    </AdminAuthCard>
  );
}

export function ConnectedAppsView(): React.ReactElement {
  const { language } = usePreferences();
  const [submitting, setSubmitting] = React.useState<string | null>(null);
  const consents = useQuery<readonly OAuthConsentInfo[]>({
    queryKey: ["oauth-consents"],
    queryFn: async () => {
      const response = await fetch("/oauth/consents/data");
      if (response.status === 401) return redirectToSignIn();
      if (!response.ok) throw new Error(t(language, "common.failedToLoad"));
      return ((await response.json()) as { consents: readonly OAuthConsentInfo[] }).consents;
    },
    retry: false,
  });

  return (
    <div className="mx-auto max-w-4xl">
      <PageHeader
        eyebrow={t(language, "oauth.apps.eyebrow")}
        title={t(language, "oauth.connectedApps")}
        description={t(language, "oauth.apps.body")}
      />
      {consents.isError ? (
        <ErrorBox error={consents.error} />
      ) : (
        <SectionCard>
          {consents.isLoading ? (
            <div className="space-y-3" aria-busy="true">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : consents.data?.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t(language, "oauth.apps.empty")}</p>
          ) : (
            <div className="divide-y">
              {consents.data?.map(consent => (
                <section
                  key={consent.id}
                  className="flex flex-wrap items-center justify-between gap-4 py-4 first:pt-0 last:pb-0"
                >
                  <div className="min-w-0">
                    <h2 className="font-medium">{consent.clientName}</h2>
                    <code className="mt-1 block break-all text-xs text-muted-foreground">{consent.clientId}</code>
                  </div>
                  <form method="post" action="/oauth/consents/revoke" onSubmit={() => setSubmitting(consent.id)}>
                    <input type="hidden" name="consent_id" value={consent.id} />
                    <SignInButton
                      type="submit"
                      variant="destructive"
                      busy={submitting === consent.id}
                      disabled={submitting !== null}
                    >
                      {t(language, "oauth.apps.revoke")}
                    </SignInButton>
                  </form>
                </section>
              ))}
            </div>
          )}
        </SectionCard>
      )}
    </div>
  );
}

function redirectToSignIn(): never {
  const current = `${window.location.pathname}${window.location.search}`;
  const params = new URLSearchParams(window.location.search);
  params.set("return", current);
  window.location.replace(`/admin/sign-in?${params}`);
  throw new Error("Redirecting to sign in");
}

function MethodSection({
  method,
  returnTo,
  oauthQuery,
  emailAutoComplete,
  onSignedIn,
}: {
  method: SignInMethod;
  returnTo: string;
  oauthQuery?: string;
  emailAutoComplete: string;
  onSignedIn: (next: string) => void;
}): React.ReactElement | null {
  // Exhaustive switch — adding a kind to SignInMethod without
  // adding a case here is a TS error. `social` covers all OAuth
  // providers (per Better Auth's socialProviders block); the
  // `provider` discriminator picks the button label.
  switch (method.kind) {
    case "social":
      return (
        <RedirectSignInSection
          endpoint={`${AUTH_BASE}/sign-in/social`}
          body={{
            provider: method.provider,
            callbackURL: returnTo,
            ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
          }}
          buttonKey="auth.signIn.method.social.button"
          displayName={SOCIAL_PROVIDER_DISPLAY_NAME[method.provider] ?? method.provider}
        />
      );
    case "oauth":
      return (
        <RedirectSignInSection
          endpoint={`${AUTH_BASE}/sign-in/social`}
          body={{
            provider: method.providerId,
            callbackURL: returnTo,
            ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
          }}
          buttonKey="auth.signIn.method.oauth.button"
          displayName={method.displayName ?? method.providerId}
        />
      );
    case "email-otp":
      return (
        <EmailOtpSection
          returnTo={returnTo}
          oauthQuery={oauthQuery}
          emailAutoComplete={emailAutoComplete}
          onSignedIn={onSignedIn}
        />
      );
    case "email-password":
      return (
        <EmailPasswordSection
          returnTo={returnTo}
          oauthQuery={oauthQuery}
          emailAutoComplete={emailAutoComplete}
          signUp={method.signUp !== false}
          onSignedIn={onSignedIn}
        />
      );
    case "passkey":
      // Listed for the `SignIn` slot: Admin ships no passkey sign-in of its own; the application renders it.
      return null;
    case "magic-link":
      return <MagicLinkSection returnTo={returnTo} oauthQuery={oauthQuery} />;
    default: {
      const _exhaustive: never = method;
      return <UnknownMethodSection kind={(_exhaustive as { kind: string }).kind} />;
    }
  }
}

/**
 * Display-name table for Better Auth's social provider ids. Brand
 * names don't translate, so this stays language-agnostic — the
 * surrounding "Continue with …" template is the only translated
 * piece. Mirrors the `SocialProviderId` union in
 * `@aotter/mantle-cloudflare`; kept here (not split into a
 * shared constants file) because adapters and the SPA evolve
 * independently — the only consumer is one call site below.
 */
const SOCIAL_PROVIDER_DISPLAY_NAME: Readonly<Record<string, string>> = {
  github: "GitHub",
  google: "Google",
  apple: "Apple",
  "microsoft-entra-id": "Microsoft",
  facebook: "Facebook",
  discord: "Discord",
  twitter: "Twitter / X",
  linkedin: "LinkedIn",
  spotify: "Spotify",
  twitch: "Twitch",
  gitlab: "GitLab",
  tiktok: "TikTok",
  reddit: "Reddit",
  kick: "Kick",
  vk: "VK",
  naver: "Naver",
  kakao: "Kakao",
  line: "LINE",
  slack: "Slack",
  atlassian: "Atlassian",
  zoom: "Zoom",
  notion: "Notion",
  figma: "Figma",
  linear: "Linear",
  vercel: "Vercel",
  paypal: "PayPal",
  huggingface: "Hugging Face",
  cognito: "Cognito",
  salesforce: "Salesforce",
  polar: "Polar",
  railway: "Railway",
  roblox: "Roblox",
  paybin: "Paybin",
  wechat: "WeChat",
  dropbox: "Dropbox",
};

/**
 * Generic social-provider button. Label = template
 * `auth.signIn.method.social.button` substituted with the provider's
 * display name. Brand names don't translate; only the wrapper does.
 * Unknown ids (a provider Better Auth adds before the SPA rebuilds)
 * render with the raw id as the substitution.
 */
function RedirectSignInSection({
  endpoint,
  body,
  buttonKey,
  displayName,
}: {
  endpoint: string;
  body: Record<string, string>;
  buttonKey: "auth.signIn.method.social.button" | "auth.signIn.method.oauth.button";
  displayName: string;
}): React.ReactElement {
  const { language } = usePreferences();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const start = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { url?: string };
      if (!data.url) throw new Error("Missing sign-in URL");
      window.location.assign(data.url);
    } catch {
      setError(t(language, "auth.signIn.startFailed"));
      setBusy(false);
    }
  };
  return (
    <div className={SECTION_PLAIN}>
      <SignInButton busy={busy} onClick={() => void start()} className="w-full">
        {t(language, buttonKey, { provider: displayName })}
      </SignInButton>
      {error ? (
        <p className="mt-2 text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function EmailOtpSection({
  returnTo,
  oauthQuery,
  emailAutoComplete,
  onSignedIn,
}: {
  returnTo: string;
  oauthQuery?: string;
  emailAutoComplete: string;
  onSignedIn: (next: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  return (
    <SignInFlow
      className={SECTION_DIVIDED}
      emailAutoComplete={emailAutoComplete}
      labels={{
        description: t(language, "auth.signIn.method.email-otp.body"),
        emailLabel: t(language, "auth.signIn.method.email-otp.emailLabel"),
        emailPlaceholder: t(language, "auth.signIn.method.email-otp.emailPlaceholder"),
        sendButton: t(language, "auth.signIn.method.email-otp.sendButton"),
        sentTo: email => t(language, "auth.signIn.method.email-otp.sentTo", { email }),
        otpLabel: t(language, "auth.signIn.method.email-otp.otpLabel"),
        verifyButton: t(language, "auth.signIn.method.email-otp.verifyButton"),
        useAnotherEmail: t(language, "auth.signIn.method.email-otp.back"),
        requestFailed: t(language, "auth.signIn.requestFailed"),
      }}
      onSendCode={async email => {
        const res = await fetch(`${AUTH_BASE}/email-otp/send-verification-otp`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email,
            type: "sign-in",
            ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
          }),
        });
        if (!res.ok) {
          return { error: t(language, "auth.signIn.method.email-otp.sendFailed") };
        }
      }}
      onVerifyCode={async (email, code) => {
        const res = await fetch(`${AUTH_BASE}/sign-in/email-otp`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email,
            otp: code,
            ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
          }),
        });
        if (!res.ok) {
          return { error: t(language, "auth.signIn.method.email-otp.verifyFailed") };
        }
        // Continue to the OAuth continuation or the return URL (through `onSignedIn`, which navigates by default). The
        // session cookie is already set, so the next request is authenticated. Plain reload() would land back on
        // /admin/sign-in: the pathname is unchanged and the gate renders SignInView again.
        const data = (await res.json()) as { url?: string };
        onSignedIn(data.url ?? returnTo);
      }}
    />
  );
}

type PasswordText =
  | "body"
  | "signUpBody"
  | "emailLabel"
  | "emailPlaceholder"
  | "passwordLabel"
  | "signInButton"
  | "signUpButton"
  | "toSignUp"
  | "toSignIn"
  | "signInFailed"
  | "signUpFailed"
  | "taken"
  | "refused"
  | "tooMany";
/**
 * Better Auth's `emailAndPassword`: sign in, or create an account when sign-up is open. Better Auth checks the password
 * and its length; a failure keeps the reason generic, except too many attempts and a taken address on sign-up.
 */
function EmailPasswordSection({
  returnTo,
  oauthQuery,
  emailAutoComplete,
  signUp,
  onSignedIn,
}: {
  returnTo: string;
  oauthQuery?: string;
  emailAutoComplete: string;
  signUp: boolean;
  onSignedIn: (next: string) => void;
}): React.ReactElement {
  const { language } = usePreferences();
  const [next, setNext] = React.useState<string | null>(null);
  const [mode, setMode] = React.useState<"sign-in" | "sign-up">("sign-in");
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const key = (name: PasswordText) => `auth.signIn.method.email-password.${name}` as const;

  const submit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!email || !password) return;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        const res = await fetch(`${AUTH_BASE}/${mode}/email`, {
          method: "POST",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            email,
            password,
            ...(mode === "sign-up" ? { name: email.split("@")[0] } : {}),
            // An MCP connector's sign-in continues its OAuth authorization: Better Auth answers with that URL.
            ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
          }),
        });
        if (!res.ok) {
          setError(
            t(
              language,
              key(
                res.status === 429
                  ? "tooMany"
                  : mode === "sign-in"
                    ? "signInFailed"
                    : res.status === 422
                      ? "taken"
                      : res.status === 403
                        ? "refused"
                        : "signUpFailed",
              ),
            ),
          );
          return;
        }
        const data = (await res.json()) as { url?: string };
        setPassword("");
        if (res.headers.get("X-Mantle-Initial-Password") === "1") setNext(data.url ?? returnTo);
        else onSignedIn(data.url ?? returnTo);
      } catch {
        setError(t(language, "auth.signIn.requestFailed"));
      } finally {
        setBusy(false);
      }
    })();
  };

  if (next !== null) return <ChangePassword initial onClose={() => onSignedIn(next)} />;

  return (
    <div className={SECTION_DIVIDED}>
      <p className="mb-2 text-sm text-muted-foreground">
        {t(language, key(mode === "sign-in" ? "body" : "signUpBody"))}
      </p>
      <form onSubmit={submit} className="space-y-2">
        <label htmlFor="signin-password-email" className="sr-only">
          {t(language, key("emailLabel"))}
        </label>
        <Input
          id="signin-password-email"
          type="email"
          value={email}
          onChange={e => setEmail(e.currentTarget.value)}
          placeholder={t(language, key("emailPlaceholder"))}
          required
          autoComplete={emailAutoComplete}
        />
        <label htmlFor="signin-password" className="sr-only">
          {t(language, key("passwordLabel"))}
        </label>
        <Input
          id="signin-password"
          type="password"
          value={password}
          onChange={e => setPassword(e.currentTarget.value)}
          placeholder={t(language, key("passwordLabel"))}
          required
          maxLength={128}
          autoComplete={mode === "sign-in" ? "current-password" : "new-password"}
        />
        <SignInButton type="submit" className="w-full" busy={busy} disabled={!email || !password}>
          {t(language, key(mode === "sign-in" ? "signInButton" : "signUpButton"))}
        </SignInButton>
      </form>
      {signUp ? (
        <button
          type="button"
          onClick={() => {
            setMode(mode === "sign-in" ? "sign-up" : "sign-in");
            setError(null);
          }}
          className="mt-2 text-xs text-muted-foreground underline-offset-2 hover:underline"
        >
          {t(language, key(mode === "sign-in" ? "toSignUp" : "toSignIn"))}
        </button>
      ) : null}
      {error ? (
        <p className="mt-2 text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function MagicLinkSection({ returnTo, oauthQuery }: { returnTo: string; oauthQuery?: string }): React.ReactElement {
  const { language } = usePreferences();
  const [email, setEmail] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [sent, setSent] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Mirrors SignInFlow's withBusy: identical busy / error-reset
  // bookkeeping per submit. Kept inline (not module-scope) because each
  // owner has its own state setters; lifting it would require passing
  // setBusy/setError in, which is more wiring than duplication saved.
  const withBusy = async (run: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch {
      setError(t(language, "auth.signIn.requestFailed"));
    } finally {
      setBusy(false);
    }
  };

  const sendLink = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!email) return;
    void withBusy(async () => {
      const res = await fetch(`${AUTH_BASE}/sign-in/magic-link`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email,
          callbackURL: returnTo,
          ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
        }),
      });
      if (!res.ok) {
        setError(t(language, "auth.signIn.method.magic-link.sendFailed"));
        return;
      }
      setSent(true);
    });
  };

  return (
    <div className={SECTION_DIVIDED}>
      <p className="mb-2 text-sm text-muted-foreground">{t(language, "auth.signIn.method.magic-link.body")}</p>
      {sent ? (
        <div className="space-y-2">
          <p className="text-sm text-foreground">{t(language, "auth.signIn.method.magic-link.sentTo", { email })}</p>
          <p className="text-xs text-muted-foreground">{t(language, "auth.signIn.method.magic-link.clickHint")}</p>
          <button
            type="button"
            onClick={() => {
              setSent(false);
              setEmail("");
            }}
            className="text-xs text-muted-foreground underline-offset-2 hover:underline"
          >
            {t(language, "auth.signIn.method.magic-link.anotherEmail")}
          </button>
        </div>
      ) : (
        <form onSubmit={sendLink} className="space-y-2">
          <label htmlFor="signin-mlink-email" className="sr-only">
            {t(language, "auth.signIn.method.magic-link.emailLabel")}
          </label>
          <Input
            id="signin-mlink-email"
            type="email"
            value={email}
            onChange={e => setEmail(e.currentTarget.value)}
            placeholder={t(language, "auth.signIn.method.magic-link.emailPlaceholder")}
            required
            autoComplete="email"
          />
          <SignInButton type="submit" className="w-full" busy={busy} disabled={!email}>
            {t(language, "auth.signIn.method.magic-link.sendButton")}
          </SignInButton>
        </form>
      )}
      {error ? (
        <p className="mt-2 text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function UnknownMethodSection({ kind }: { kind: string }): React.ReactElement {
  const { language } = usePreferences();
  return <p className="mt-4 text-xs text-muted-foreground">{t(language, "auth.signIn.unknownMethod", { kind })}</p>;
}
