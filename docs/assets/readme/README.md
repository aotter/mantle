# README screenshot provenance

The root README uses real English-language Admin screenshots from the official
Purchasing workflow in the [central examples catalog](../../examples/README.md).
The example supplies the manifests, approval/rejection handlers, supplier
integration, and Admin entry. Its application code is not changed for capture.
No screenshot uses an invented interface, intercepted API response, or edited image.

## Reproduce

From the repository root, with Node.js 22.22+, pnpm 9+, and Chromium:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @aotter/mantle-admin exec playwright install chromium
node scripts/capture-readme.ts
```

For an existing Chrome/Chromium executable:

```sh
MANTLE_TEST_CHROMIUM=/path/to/chromium node scripts/capture-readme.ts
```

The script scaffolds a temporary app with the built CLI and overlays the
Purchasing example. It packs the current built SDK, Admin, and UI packages and installs them with
the app shell’s peers into one dependency tree. The shell's existing smoke kit
starts a fresh local D1 database, signs in a fictional administrator and
employee through Better Auth, and drives the real application over HTTP.

As in the official smoke test, the external supplier is a local stand-in and
email uses the example's console sender. No real orders or emails are sent.
The app and supplier bind to loopback. The browser, app, supplier, temporary
application, and isolated database are cleaned up after capture. This is a
local screenshot/test harness, not production hosting.

Before capture, the script selects English and a light theme through Admin's
normal preference storage. It navigates the real UI with Playwright, waits for
rendering, and captures the viewport without modifying the DOM or retouching
images. Every captured page is checked for CJK text. Sample records are created
through the application's own REST operation. Generated record IDs and creation
timestamps can change on each run.

| Image | Viewport | Running application view |
|---|---|---|
| `admin-workspace.png` | 1600 × 820 | Purchase-request list with submitted, approved, ordered, and rejected records |
| `request-review.png` | 1600 × 820 | Submitted request with amount, department, version, and approval/rejection actions |
| `system-wiring.png` | 1600 × 1000 | `/admin/dev`, system wiring |
| `entity-relationships.png` | 1600 × 800 | Schema diagram for budgets, requests, and ledger |
| `procedure-chart.png` | 1600 × 1060 | SQL `approve-request-write`, its guards, three writes, rollback and commit |

Before capture, the harness runs the example’s type, generated-source, Admin MCP
App, and full smoke checks, including discovery and authorization on both MCP
surfaces. It also verifies an actual approval, supplier order, rejection, and
budget refusal through the application. The budget remains unchanged after
an over-budget approval is rejected. The procedure chart shows the SQL
transaction; the ref handler's supplier/email side effects are not presented
as generated SQL internals.

The example declares `requests.budgetId → budgets.id`, `ledger.budgetId → budgets.id`,
and `ledger.requestId → requests.id`. The ER capture checks for three rendered edges
and both one-to-many budget relationships. The unique request reference allows at
most one ledger row per request. These are model references, not database foreign keys.
Diagrams alone do not establish runtime health or successful deployment.

## Quickstart GIF

`quickstart.gif` is the root README demo. It is a real `@aotter/mantle@0.2.2` quickstart: `init`, the tickets manifest from [the Worker quickstart](../../handbook/start/quickstart-worker.md), `pnpm generate`, local D1 `pnpm db:init`, and `pnpm dev` (`wrangler dev --local`). Admin sign-in uses the one-time code printed by that process. The opened ticket's subject is the quickstart's "Printer is jammed". The closing terminal runs `mantle help` and `mantle describe` from the app's installed 0.2.2 package. The last frame is a still card: Schemas, Views, Procedures, Triggers, and the repository URL.

Rebuild it from the repository root:

```sh
bash docs/assets/readme/record-quickstart.sh
```

That script needs Node.js 22.22+, pnpm 9+, ffmpeg, Chrome, and [VHS](https://github.com/charmbracelet/vhs) 0.12 with `ttyd` on `PATH`. Playwright's video recorder looks for its own ffmpeg; the script points that path at the system binary. It reads the three `.tape` files next to this note. `WORK` defaults to `/tmp/mantle-quickstart-gif` and must stay under `/tmp`.

The GIF is assembled from those recordings. `pnpm install` runs between the init tape and the build tape: pnpm's default TTY reporter does not return inside VHS, and the storyboard already allows install to finish off screen. Later `pnpm` commands pass `--reporter=append-only` for the same reason; they still run the shell's `generate`, `db:init`, and `dev` scripts. Also kept off the held frames: the wait until `Ready on http://127.0.0.1:8787`, and Wrangler's per-statement JSON from `db:init` (the banner and "commands executed successfully" line are shown; the full log is `db-init.log` in the temp app). There is no GUI editor in the headless recorder; the manifest is copied from the quickstart and printed in the terminal. `/mcp` is a protocol endpoint, so the browser glance is `/admin/dev` and `/admin/dev/docs/mcp`. No Cloudflare login.

The published npm tarball does not include this file. `packages/mantle` lists `docs` in `files`, and `scripts/sync-package-docs.mjs` replaces that directory at pack time with the handbook, examples, and skill only. `docs/assets` is not in that list. `packages/mantle/scripts/check-package.ts` inspects the packed names.

## Illustrated hero

The root README also uses `../mantle-hero-v2.png`, an AI-generated refinement of
the original `../mantle-hero.jpg`. The original is retained. The new illustration
preserves the cloaked dungeon master, four golden primitive runes, unused pickaxe,
and luminous labyrinth within a pearlescent nautilus shell. It is conceptual
brand artwork, separate from the five real application screenshots above.
