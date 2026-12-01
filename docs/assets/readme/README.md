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

`quickstart.gif` is the root README demo. On screen the prompt is `~` or `~/my-app`, and the typed commands are `npx @aotter/mantle@0.2.2 init my-app`, `head -n 15 manifests/tickets.yaml`, `pnpm generate`, `pnpm db:init`, and `pnpm dev`. `pnpm generate` then prints the generated `CREATE TABLE "tickets"` and the compiled `INSERT INTO tickets` from that run. Admin sign-in uses the one-time code from the dev log. The opened ticket's subject is the quickstart's "Printer is jammed". MCP is the [MCP Inspector](https://github.com/modelcontextprotocol/inspector) CLI at `@modelcontextprotocol/inspector@2.17.0`: `tools/list` on `http://127.0.0.1:8787/mcp`, then `tools/call` `open_ticket` on `/mcp/admin`. The last frame is a still card: Schemas, Views, Procedures, Triggers, and the repository URL.

Rebuild it from the repository root:

```sh
bash docs/assets/readme/record-quickstart.sh
```

That script needs Node.js 22.22+, pnpm 9+, ffmpeg, Chrome, and [VHS](https://github.com/charmbracelet/vhs) 0.12 with `ttyd` on `PATH`. It recreates `~/my-app` when that directory is missing or is already a `mantle-app` package. Playwright's video recorder looks for its own ffmpeg; the script points that path at the system binary.

`record-bashrc` is sourced off screen at the start of each tape. It adds `npx --yes` only for `mantle init`, pnpm's append-only reporter, and the dev-log wait. The manifest bytes are the tickets example in [the Worker quickstart](../../handbook/start/quickstart-worker.md). `pnpm install` runs off screen between init and the rest. No Cloudflare login.

The Inspector commands on screen are exactly what a shell runs. Public `tools/list` needs no session. `open_ticket` is the admin MCP surface (`surface: admin`), so that call is `/mcp/admin` with `--transport http` (the URL does not end in `/mcp`, so Inspector does not infer HTTP). A cookie session without `Origin: http://127.0.0.1:8787` is rejected as a cross-origin session mutation. The recording exports `MANTLE_COOKIE` from the Admin sign-in that just happened, then types `--header 'Cookie: '$MANTLE_COOKIE`.

To run that call yourself after `pnpm dev`:

1. Open `http://127.0.0.1:8787/admin`, enter `ADMIN_EMAIL` from `.dev.vars`, and type the one-time code from the dev log.
2. From the sign-in response, take each `Set-Cookie` `name=value` (the part before the first `;`) and join them with `;` and no spaces.
3. `export MANTLE_COOKIE='that-string'`.
4. Run the same `npx --yes @modelcontextprotocol/inspector@2.17.0 --cli …` command the GIF types. `jq` is only the pipe shown after it.

The published npm tarball does not include this file. `packages/mantle` lists `docs` in `files`, and `scripts/sync-package-docs.mjs` replaces that directory at pack time with the handbook, examples, and skill only. `docs/assets` is not in that list. `packages/mantle/scripts/check-package.ts` inspects the packed names.

## Illustrated hero

The root README also uses `../mantle-hero-v2.png`, an AI-generated refinement of
the original `../mantle-hero.jpg`. The original is retained. The new illustration
preserves the cloaked dungeon master, four golden primitive runes, unused pickaxe,
and luminous labyrinth within a pearlescent nautilus shell. It is conceptual
brand artwork, separate from the five real application screenshots above.
