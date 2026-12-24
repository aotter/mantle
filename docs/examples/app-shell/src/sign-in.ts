/**
 * Member sign-in for app pages (Admin has its own at /admin/sign-in): email and password through Better Auth's own
 * endpoints, then back to `?return=`. A member page calls `signInRedirect(request)` when `await caller()` is anonymous.
 * Signs in, creates an account, or changes a password (signing in with the current one first, then signing out every
 * other device). AGENT: unstyled on purpose; add the app's styling and copy. Delete this file and its route if the app
 * has no member pages.
 */
export function signInRedirect(request: Request): Response {
  const url = new URL(request.url);
  return new Response(null, { status: 303, headers: { location: `/sign-in?return=${encodeURIComponent(url.pathname + url.search)}`, "cache-control": "no-store" } });
}

export function signInPage(): Response {
  return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Sign in</title>
<h1>Sign in</h1>
<form id="sign-in"><label>Email <input type="email" name="email" autocomplete="email" required></label>
<label>Password <input type="password" name="password" autocomplete="current-password" minlength="12" maxlength="128" required></label>
<label>New password, to change it <input type="password" name="next" autocomplete="new-password" minlength="12" maxlength="128"></label>
<button value="sign-in">Sign in</button> <button value="sign-up">Create account</button> <button value="change">Change password</button></form>
<p id="status" role="status"></p>
<script type="module">
const status = document.getElementById("status"), form = document.getElementById("sign-in");
// Only same-site paths: an open redirect would hand the fresh session's tab to another site.
const back = new URLSearchParams(location.search).get("return");
const target = back && new URL(back, location.origin).origin === location.origin ? back : "/";
// Better Auth takes JSON at its own endpoints.
const post = (path, body) => fetch("/api/auth/" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
form.onsubmit = async event => {
  event.preventDefault();
  const action = event.submitter.value, email = form.email.value, password = form.password.value;
  if (action === "change" && !form.next.value) return void (status.textContent = "Type the new password.");
  let response = await post(action === "sign-up" ? "sign-up/email" : "sign-in/email", { email, password, name: email.split("@")[0] });
  if (response.ok && action === "sign-in" && response.headers.get("X-Mantle-Initial-Password") === "1") {
    status.textContent = "Replace your initial password now, or sign in again to continue.";
    form.next.focus();
    return;
  }
  if (response.ok && action === "change") response = await post("change-password", { currentPassword: password, newPassword: form.next.value, revokeOtherSessions: true });
  if (response.ok) return location.assign(target);
  status.textContent = response.status === 429 ? "Too many attempts. Wait a few seconds and try again."
    : action === "sign-up" ? (response.status === 422 ? "An account with this email already exists." : response.status === 403 ? "This email cannot sign up here." : "Could not create the account.")
    : response.status === 403 ? "This account is blocked." : "Wrong email or password, or the new password is too short.";
};
</script>
`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
