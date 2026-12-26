# Examples

Start with [Tickets on Workers + D1](../handbook/start/quickstart-worker.md) (`mantle help quickstart-worker`).
Save one manifest and run `mantle init .` in a new directory. For each additional need, find the pattern in
**Combining** below and take it into your own manifests and `src/`. Do not copy an example directory over your app.

| Example | Shows |
|---|---|
| [App shell](./app-shell/README.md) | Better Auth (email and password, `admin` + `user`), one Worker fetch, Admin, MCP, REST, local acceptance kit. No business manifests. |
| [Recipes](./recipes/README.md) | Publishing (draft → publish), translations, visitor pages with SEO, JSON-LD, `llms.txt`, Markdown and hreflang alternates, R2 media; pages rendered by React on the server, with `.md`, `llms.txt` and the sitemap from `web()`, and a save button hydrated in the browser and loaded late. |
| [Club events](./club-events/README.md) | Members who see and change only their own rows, no duplicates, capacity that never oversells, a handler that checks before writing, a member MCP tool, members-only sign-up. |
| [Rate card](./rate-card/README.md) | One global rate (singleton), a scheduled Trigger (cron) to apply the next price and a database-event Trigger to record changes from any writer. Manifest only. |
| [Posts and revisions](../handbook/guides/revisions.md) | A focused recipe for live editing without downtime: editable revisions, frozen preview, atomic selection, immutable history and rollback. |
| [Frontend MCP App](./frontend-mcp-app/README.md) | An application-owned interactive MCP App with its own frontend entry and authorized tools. |
| [Purchasing](./purchasing/README.md) | An internal workflow: guarded status transitions, admin-only approval (Admin and admin MCP), optimistic concurrency, several writes in one transaction, an external API with a signed callback, email and cron; the employees' area is a React single-page app under `/app`. Also a one-click Worker (`mantle-purchasing`); the supplier URL is optional. |
| [Generated website](./generated-web/README.md) | The smallest public site: list and detail pages, REST, `llms.txt`, sitemap, Markdown alternates. |
| [MCP back office](./mcp-backoffice/README.md) | One ticket model shared by Admin and two MCP surfaces (`/mcp`, `/mcp/admin`). A one-click Worker (`mantle-mcp-backoffice`). |
| [Inventory shop](./inventory-shop/README.md) | Harbor Supplies: items, stock, orders and order lines. Placing an order decrements stock in one Procedure and cannot oversell; cancelling restores it. A one-click Worker (`mantle-inventory-shop`). |

## Built-in and custom Admin

Start with the built-in Admin: Recipes uses its publishing forms, translations and media; Club events uses its
record forms, operations and reports. Neither has a custom Admin entry. Prefer manifest labels, descriptions,
list columns and navigation before writing a component.

Purchasing deliberately shows customization: `src/admin.tsx` adds an Approval desk with request cards using typed
`useView` and kit components, and groups the approver's navigation. Cards link to the built-in record workspace for
review and decisions; budget forms and reports remain built-in. The [revisions recipe](../handbook/guides/revisions.md)
shows a more specialized custom preview and switch workflow. Keep these as examples of when a custom surface helps,
rather than rebuilding the default forms in every app.

## Combining

| You need | Take |
|---|---|
| One editable homepage, footer or site-wide settings document | [Global singleton](../handbook/reference/schema.md#global-singleton) (`mantle help schema`) with a public View, typed Store and Admin MCP |
| Stock that never oversells (orders, tickets, bookings) | club-events' capacity: a Schema `checks` constraint plus the decrement in the same program |
| An order, cart or import with several rows that must all commit or none | one SQL Procedure over `json_each(input.items)` with a counted check that refuses unknown lines (`mantle help typed-queries`, "Several rows that commit together") |
| Employees or customers who see only their own records | club-events' `restrict: { <schema>: "author_id = auth.uid()" }` |
| An approval step, or any state machine | purchasing's guarded `UPDATE ... WHERE requestStatus = ...` Procedures, plus Schema [`transitionChecks`](../handbook/reference/schema.md#transition-checks) to enforce `OLD -> NEW` invariants across every writer |
| Multi-writer audit ledger or transactional outbox | [Database-event Triggers](../handbook/reference/trigger.md#database-event-triggers) (`on` / `when` / `insert`, single-hop `AFTER -> INSERT`) |
| Portable scheduled jobs (TTL sweeps, timeout state transitions, outbox dispatch, rollups) | [Scheduled Triggers](../handbook/reference/trigger.md#scheduled-triggers) (`source: { kind: schedule, cron }`, `describe.schedules`, `generated/schedules.ts` `runSchedule` / `runScheduleByName`) |
| Approve first, then reserve or spend | purchasing's `approve-request-write`: the guarded status change and the budget deduction in one program (`mantle help sql-patterns`, "Approve before reserving") |
| A status chosen while writing (auto-approve small requests) | purchasing's `submit-request`: `CASE` in the INSERT ("Choose a status while writing: CASE") |
| Edit only the fields given | `COALESCE(input.field, field)` ("Change only the fields given") |
| Create or add (restock, counters) | `INSERT ... ON CONFLICT (...) DO UPDATE` ("Create or add") |
| Refuse while something still refers to it | a `NOT EXISTS` guard in the UPDATE (purchasing's `submit-request` ledger row; "Refuse while something refers to it") |
| A record with its children in one read | club-events' `event-roster`: a JSON array per row ("A row with its children in one read") |
| The latest row per group, rankings | `row_number() OVER (PARTITION BY ...)` ("The latest row of each group") |
| A third-party API that answers later (webhooks, callbacks) | purchasing's `src/routes.ts`: verify the raw request, then call a Procedure |
| Edit published content without downtime, preview the exact revision and roll back | [Posts and revisions](../handbook/guides/revisions.md): a stable publishing parent, operational revisions, a same-row seal and atomic pointer switch |
| An interactive frontend inside an MCP host | [Frontend MCP App](./frontend-mcp-app/README.md): an app-owned renderer and authorized tools |
| Public, multilingual, search- and AI-friendly pages | recipes' `src/routes.ts`, `src/pages.tsx`, `src/html.tsx` |
| One interactive part on a public page (save, favourite, add to cart) | recipes' save button: `src/client/page.ts` (late loader), `src/client/save.tsx` (island), `manifests/saved-recipes.yaml` |
| A highly interactive signed-in area (a cart, a checkout, a dashboard, a form with live state) | purchasing's `/app`: `src/client/app.tsx`, the shell `public/app/index.html` and `appShell` in `src/routes.ts` |
| Invite-only or members-only sign-up | club-events' `members` allowlist + `src/signup.ts` |
| Notifications and reminders | purchasing's `EmailSender` call and `src/schedule.ts` |

If you do copy an example's files, delete what your app does not need. Copying club-events, for example, also brings its `members` allowlist and `src/signup.ts` (members-only sign-up); remove both, or restore the
shell's allow-all `src/signup.ts`, unless sign-up should be invite-only. Purchasing brings its supplier callback
(`src/routes.ts`, `src/supplier.ts`), email (`src/notify.ts`), cron (`src/schedule.ts` and `triggers.crons`), the
employees' app (`src/client/`, `public/app/`) and its `wrangler.jsonc`. The supplier URL and webhook secret are optional. Copying the directory over an app also replaces that app's `package.json` with the 0.2.2 pin. `pnpm generate` and `tsc` point at leftovers that reference removed Schemas.

The app shell and its business examples use two roles: `admin` (the admin layer) and `user`.

[Reference service](https://github.com/aotter/mantle/tree/v0.2.3-alpha.14/docs/examples/reference-service) is the release smoke test for packed packages, not a starting point. Its source lives in the tagged repository; it is not included in the npm docs.
Projects on 0.1.x move with [the upgrade guide](../handbook/releases/upgrade-0.1-to-0.2.md).
