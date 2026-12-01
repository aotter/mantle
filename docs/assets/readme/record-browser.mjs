/** Drive the real 0.2.2 Admin at 127.0.0.1:8787 and record it. Called by record-quickstart.sh. */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const work = process.env.WORK;
const build = process.env.BUILD;
const chrome = process.env.CHROME;
const here = dirname(fileURLToPath(import.meta.url));
const app = join(work, "my-app");
const logFile = join(app, "dev.log");
const origin = "http://127.0.0.1:8787";
const { chromium } = await import(pathToFileURL(join(app, "node_modules/playwright-core/index.mjs")).href);

const email = readFileSync(join(app, ".dev.vars"), "utf8").match(/^ADMIN_EMAIL=(.*)$/m)[1].trim();
const marks = {};
const t0 = Date.now();
const mark = name => {
  marks[name] = Number(((Date.now() - t0) / 1000).toFixed(3));
  console.log(`mark ${name} ${marks[name]}`);
};

const browser = await chromium.launch({
  executablePath: chrome,
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars"],
});
const context = await browser.newContext({
  viewport: { width: 1200, height: 800 },
  deviceScaleFactor: 1,
  colorScheme: "light",
  locale: "en-US",
  recordVideo: { dir: build, size: { width: 1200, height: 800 } },
});
const page = await context.newPage();
page.setDefaultTimeout(20000);
page.setDefaultNavigationTimeout(20000);

try {
  await page.goto(`${origin}/admin`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Send code" }).waitFor();
  await page.waitForTimeout(700);
  await page.getByLabel("Email address").pressSequentially(email, { delay: 55 });
  await page.waitForTimeout(350);
  const logFrom = readFileSync(logFile, "utf8").length;
  await page.getByRole("button", { name: "Send code" }).click();
  await page.getByText(`We sent a code to ${email}`).waitFor();
  await page.waitForTimeout(1100);
  mark("splitStart");

  execFileSync("vhs", [join(here, "quickstart-otp.tape")], { cwd: build, stdio: "inherit" });
  mark("splitEnd");

  let code;
  for (let i = 0; i < 40 && !code; i += 1) {
    const found = [...readFileSync(logFile, "utf8").slice(logFrom).matchAll(/one-time code is (\d{6})/g)];
    code = found.at(-1)?.[1];
    if (!code) await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!code) throw new Error("no one-time code in dev.log");
  await page.locator("[data-slot=input-otp]").click();
  await page.keyboard.type(code, { delay: 110 });
  await page.waitForURL(/\/admin(?!\/sign-in)/);
  await page.waitForTimeout(800);

  await page.getByRole("link", { name: "Tickets" }).first().click();
  await page.getByRole("button", { name: "Open a ticket" }).waitFor();
  await page.waitForTimeout(900);
  await page.getByRole("button", { name: "Open a ticket" }).click();
  const subject = page.getByLabel("Subject");
  await subject.waitFor();
  await page.waitForTimeout(500);
  await subject.pressSequentially("Printer is jammed", { delay: 40 });
  await page.waitForTimeout(350);
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await page.getByText("Operation completed.").waitFor();
  await page.waitForTimeout(900);
  await page.getByRole("contentinfo").getByRole("button", { name: "Close" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.locator("tbody tr").first().waitFor();
  await page.waitForTimeout(1400);
  await page.screenshot({ path: join(build, "tickets.png") });

  await page.goto(`${origin}/admin/dev`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2600);
  await page.screenshot({ path: join(build, "dev.png") });

  await page.goto(`${origin}/admin/dev/docs/mcp`, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1800);
  await page.screenshot({ path: join(build, "mcp.png") });
  mark("end");
} catch (error) {
  await page.screenshot({ path: join(build, "error.png") }).catch(() => {});
  throw error;
} finally {
  const video = page.video();
  await context.close();
  await browser.close();
  if (video) {
    const { renameSync } = await import("node:fs");
    renameSync(await video.path(), join(build, "browser.webm"));
  }
  writeFileSync(join(build, "marks.json"), `${JSON.stringify(marks, null, 2)}\n`);
}
