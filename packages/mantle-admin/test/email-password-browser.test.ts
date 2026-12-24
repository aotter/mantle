import { expect, it } from "vitest";
import { chromium } from "playwright";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:http";

// The `email-password` sign-in method: Admin signs in and creates accounts at Better Auth's own endpoints, shows why a
// request failed, continues to Better Auth's URL (an MCP connector's authorization) when it answers one, and offers no
// sign-up when the app turned it off.
it("signs in and signs up with email and password", async () => {
  const root = await mkdtemp(join(tmpdir(), "mantle-email-password-"));
  const { buildAdmin } = await import("../dist/build/index.js");
  const dist = join(root, "admin"),
    entry = join(root, "entry.tsx");
  await writeFile(
    entry,
    `import { defineAdmin } from ${JSON.stringify(resolve(import.meta.dirname, "../dist/admin-app/index.js"))};
export default defineAdmin({}, {});
`,
  );
  await buildAdmin({ entry, outDir: dist });
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  let initial = true;
  let passwordMethod = true;
  let signedIn = false,
    signUp: boolean | undefined;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const json = (status: number, data: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(data));
    };
    let body: Record<string, unknown> = {};
    if (request.method === "POST") {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      body = JSON.parse(raw || "{}");
      posts.push({ path: url.pathname, body });
    }
    if (url.pathname === "/api/auth/methods")
      return json(200, {
        methods: passwordMethod
          ? [{ kind: "email-password", ...(signUp === undefined ? {} : { signUp }) }]
          : [{ kind: "email-otp" }],
      });
    if (url.pathname === "/api/auth/sign-in/email") {
      if (body.password !== "correct horse battery") return json(401, { code: "INVALID_EMAIL_OR_PASSWORD" });
      signedIn = true;
      if (initial) response.setHeader("X-Mantle-Initial-Password", "1");
      initial = false;
      return json(200, body.oauth_query ? { url: "/admin/from-oauth" } : { redirect: false });
    }
    if (url.pathname === "/api/auth/change-password")
      return body.currentPassword === "correct horse battery" ? json(200, {}) : json(400, {});
    if (url.pathname === "/api/auth/sign-up/email")
      return body.email === "taken@example.test" ? json(422, { code: "USER_ALREADY_EXISTS" }) : json(200, {});
    if (url.pathname === "/admin/api/me")
      return signedIn
        ? json(200, { role: "admin", admin: true, login: "fixture", image: null })
        : json(401, { error: { code: "UNAUTHENTICATED", message: "Sign in" } });
    if (url.pathname.startsWith("/admin/api/")) {
      const fixed: Record<string, unknown> = {
        "/admin/api/site": { brand: "Fixture", icons: [], locales: ["en"], canonicalLocale: "en" },
        "/admin/api/collections": { collections: [], allCollections: {} },
        "/admin/api/operations": { operations: [] },
        "/admin/api/views-manifest": { views: [] },
        "/admin/api/webmcp": { tools: [], routes: {} },
      };
      return json(200, fixed[url.pathname] ?? {});
    }
    try {
      const path = url.pathname.slice("/admin/".length);
      if (/^[\w/-]+\.(?:js|css|svg)$/.test(path)) {
        response.setHeader(
          "content-type",
          path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "image/svg+xml",
        );
        response.end(await readFile(resolve(dist, path)));
        return;
      }
      response.setHeader("content-type", "text/html");
      response.end(await readFile(join(dist, "index.html")));
    } catch {
      response.statusCode = 404;
      response.end();
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({
    channel: "chrome",
    executablePath: process.env.MANTLE_TEST_CHROMIUM,
    headless: true,
  });
  try {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const page = await browser.newPage();
    page.setDefaultTimeout(15_000);
    await page.addInitScript(() => localStorage.setItem("cms.preference.language", "en"));
    const email = page.getByRole("textbox", { name: "Email address" }),
      password = page.getByLabel("Password", { exact: true });

    // sign-up: Better Auth's own endpoint, with a name; an existing account says so
    await page.goto(origin + "/admin/sign-in");
    await page.getByRole("button", { name: "Create an account" }).click();
    await email.fill("taken@example.test");
    await password.fill("correct horse battery");
    await page.getByRole("button", { name: "Create account", exact: true }).click();
    await page.getByText("An account with this email already exists.").waitFor();
    expect(posts.at(-1)).toEqual({
      path: "/api/auth/sign-up/email",
      body: { email: "taken@example.test", password: "correct horse battery", name: "taken" },
    });

    // sign-in: a wrong password says so and stays; the right one opens the console
    await page.getByRole("button", { name: "I already have an account" }).click();
    await email.fill("person@example.test");
    await password.fill("wrong password!");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.getByText("Wrong email or password, or this account is blocked.").waitFor();
    await password.fill("correct horse battery");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText(/Replace your initial password/).waitFor();
    await dialog.getByRole("button", { name: "Change later" }).click();
    await page.waitForURL(url => !url.pathname.endsWith("/sign-in"));
    expect(posts.at(-1)).toEqual({
      path: "/api/auth/sign-in/email",
      body: { email: "person@example.test", password: "correct horse battery" },
    });

    const menu = page.getByRole("button", { name: /fixture/i }).last();
    await menu.click();
    await page.getByRole("menuitem", { name: "Change password" }).click();
    const submit = dialog.getByRole("button", { name: "Change password" });
    await dialog.getByLabel("Current password").fill("wrong password!");
    await dialog.getByLabel("New password").fill("new password for this test");
    await submit.click();
    await dialog.getByRole("alert").waitFor();
    await dialog.getByLabel("Current password").fill("correct horse battery");
    await submit.click();
    await dialog.waitFor({ state: "hidden" });
    expect(posts.at(-1)).toEqual({
      path: "/api/auth/change-password",
      body: {
        currentPassword: "correct horse battery",
        newPassword: "new password for this test",
        revokeOtherSessions: true,
      },
    });
    passwordMethod = false;
    await page.reload();
    await menu.click();
    await page.getByRole("menuitem", { name: "Sign out" }).waitFor();
    expect(await page.getByRole("menuitem", { name: "Change password" }).count()).toBe(0);
    passwordMethod = true;

    // an MCP connector's sign-in sends its authorization along and continues to Better Auth's URL
    signedIn = false;
    await page.context().clearCookies();
    const oauthQuery = "client_id=c&ba_param=client_id&sig=s";
    await page.goto(`${origin}/admin/sign-in?${oauthQuery}`);
    await email.fill("person@example.test");
    await password.fill("correct horse battery");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL(url => url.pathname === "/admin/from-oauth");
    expect(posts.at(-1)?.body.oauth_query).toBe(oauthQuery);

    // sign-up turned off: no way to create an account
    signedIn = false;
    signUp = false;
    await page.goto(origin + "/admin/sign-in");
    await email.waitFor();
    expect(await page.getByRole("button", { name: "Create an account" }).count()).toBe(0);
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
