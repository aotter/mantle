# Examples

Start an app with `mantle init`, which writes the [app shell](../../examples/app-shell/README.md) once. The examples
are references: find the need, read that example's manifest and source, and take the pattern into your own manifests
and `src/`. Do not copy an example directory over your app.

| Example | Shows |
|---|---|
| [App shell](../../examples/app-shell/README.md) | Better Auth (email OTP, `admin` + `user`), one Worker fetch, Admin, MCP, REST, local acceptance. No business manifests. |
| [Recipes](../../examples/recipes/README.md) | Publishing, translations, visitor pages, `llms.txt`, and R2 media. |
| [Club events](../../examples/club-events/README.md) | Members who see and change only their own rows, capacity that never oversells, a member MCP tool, members-only sign-up. |
| [Posts and revisions](../guides/revisions.md) | Editable revisions, frozen preview, atomic selection, immutable history, and rollback. |
| [Frontend MCP App](../../examples/frontend-mcp-app/README.md) | An application-owned interactive MCP App with its own frontend entry and authorized tools. |
| [Scheduled jobs](../reference/trigger.md#scheduled-triggers) | Declare a TTL sweep, wire a Worker timer and test a tick against local D1. |
| [Stock ledger](../reference/trigger.md#database-event-triggers) | Append a row on each change to stock, in the same transaction. |
| [Purchasing](../../examples/purchasing/README.md) | Guarded status transitions, admin-only approval, optimistic concurrency, several writes in one transaction, an external callback, email, and cron. Also a one-click Worker (`mantle-purchasing`). |
| [Generated website](../../examples/generated-web/README.md) | The smallest public site: list and detail pages, REST, `llms.txt`, sitemap, and Markdown alternates. |
| [MCP back office](../../examples/mcp-backoffice/README.md) | One ticket model shared by Admin and two MCP surfaces. A one-click Worker (`mantle-mcp-backoffice`). |
| [Inventory shop](../../examples/inventory-shop/README.md) | Items, stock, orders and order lines for a fictional shop. A one-click Worker (`mantle-inventory-shop`). |

The full index, including which example to take for each need, is [Examples](../../examples/README.md) (`mantle help examples`).

Use the [quickstart](../start/quickstart-worker.md) to scaffold an app and add a first manifest, [typed queries](../guides/typed-queries.md) to embed generated operations in an existing app, and [service composition](../cloudflare/service-entry.md) for optional surfaces.

The [reference service](https://github.com/aotter/mantle/tree/v0.2.3-alpha.11/docs/examples/reference-service) is the release smoke test for packed packages, not a starting point. Its source lives in the tagged repository; it is not included in the npm docs.
