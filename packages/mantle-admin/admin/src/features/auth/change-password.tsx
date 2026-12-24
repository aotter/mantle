import * as React from "react";
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle, Input } from "@aotter/mantle-ui/kit";
import { toast } from "sonner";
import { usePreferences } from "@/app/preferences";
import { t } from "@/app/i18n";
import { AUTH_BASE } from "@/lib/auth";

export function ChangePassword({ initial = false, onClose }: { initial?: boolean; onClose: () => void }) {
  const { language } = usePreferences();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const currentPassword = data.get("currentPassword");
    const newPassword = data.get("newPassword");
    if (newPassword === currentPassword) return setError(t(language, "password.different"));
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`${AUTH_BASE}/change-password`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currentPassword, newPassword, revokeOtherSessions: true }),
      });
      if (!response.ok) {
        setError(
          t(language, response.status === 429 ? "auth.signIn.method.email-password.tooMany" : "password.failed"),
        );
        return;
      }
      toast.success(t(language, "password.changed"));
      onClose();
    } catch {
      setError(t(language, "auth.signIn.requestFailed"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent closeLabel={t(language, "common.close")} className="sm:max-w-md">
        <DialogTitle>{t(language, "password.change")}</DialogTitle>
        <DialogDescription>
          {initial && t(language, "password.initial") + " "}
          {t(language, "password.sessions")}
        </DialogDescription>
        <form onSubmit={submit} className="space-y-4">
          <label className="grid gap-2 text-sm">
            {t(language, "password.current")}
            <Input name="currentPassword" type="password" autoComplete="current-password" required />
          </label>
          <label className="grid gap-2 text-sm">
            {t(language, "password.new")}
            <Input name="newPassword" type="password" autoComplete="new-password" required />
          </label>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t(language, initial ? "password.later" : "interaction.cancel")}
            </Button>
            <Button type="submit" disabled={busy}>
              {t(language, "password.change")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
