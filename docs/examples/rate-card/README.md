# Rate card

One price for the whole service. Admin or admin MCP can edit the current price or stage a replacement.
Only the current price is public. On Mondays at 00:00 UTC a scheduled Procedure applies and clears the
staged price in one update. With nothing staged, the same tick does nothing.

Start in a new directory with just [manifests/rate-card.yaml](./manifests/rate-card.yaml) under `manifests/`.
Run `mantle init .`, then `pnpm smoke`. For an existing host, keep its scheduler and call the
[generated runner](../../handbook/reference/trigger.md#scheduled-triggers).

For a local test, configure `.dev.vars` as in the app's README, run `pnpm db:init` and start
`pnpm dev --test-scheduled`.

1. Set `currentCents` to 500 and `nextCents` to 600 in **Standard rate**. The [singleton](../../handbook/reference/schema.md#global-singleton)
   also provides `get_rate` and `update_rate` on admin MCP. `GET /api/views/current-rate` returns only 500.
2. Visit
   `/cdn-cgi/local/scheduled?cron=0%200%20*%20*%20MON` twice. The public price is now 600.
3. **Rate changes** has one row. Change the current price directly and it gets another. The
   [database-event Trigger](../../handbook/reference/trigger.md#database-event-triggers) records only real price
   changes. Use the history row's own `created_at` for the change time.
