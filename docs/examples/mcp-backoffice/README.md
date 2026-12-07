# MCP back office

A ticket desk for a fictional office. One Schema, `tickets`, is the Admin collection and the source of the MCP tools.
`/mcp` and `/mcp/admin` are separate `kind: mcp` Trigger surfaces: any signed-in member can file a ticket, and an admin
can file or complete one. Admin's record screen edits the same rows. This Worker is that desk. It is not an MCP proxy,
and the [frontend MCP App](../frontend-mcp-app/README.md) snippet is not a deployable app.

Worker name and D1 database name: `mantle-mcp-backoffice`. Pins `@aotter/mantle` 0.2.2.

## One-click

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/aotter/mantle/tree/main/docs/examples/mcp-backoffice)

The repository's deploy button becomes available once this directory is on `main`.

**`PUBLIC_ORIGIN` is a second step.** Deploy first with `BETTER_AUTH_SECRET` and `ADMIN_EMAIL` set and `PUBLIC_ORIGIN`
empty (it is not a required secret, so the first upload is not refused). Then set `PUBLIC_ORIGIN` to the `workers.dev`
or custom origin (`https://...`) and deploy again.

**Production one-time codes.** `src/auth.ts` prints the code to the log only when `PUBLIC_ORIGIN` is a loopback `http`
origin (`localhost`, `127.0.0.1` or `::1`). A deployed `https` origin throws `Configure a production email sender` and
sends nothing. Replace that sender before anyone can sign in on the deployed Worker. Local `pnpm dev` still prints the code.

**0.2.x limits:**

- No schedule or lifecycle Trigger. `triggers.crons` is empty; `src/schedule.ts` is the app's `scheduled()` export and throws if a cron is added without a branch for it.
- No runtime Schema creation. Tables come from the committed migrations, applied by binding name `DB`.
- No polymorphic foreign key. This model has no reference column.
- D1 dates are integers (microseconds). `created_at` and `updated_at` are integers.

```sh
pnpm install && pnpm build && pnpm types && pnpm check
cp .dev.vars.example .dev.vars
pnpm db:init && pnpm dev    # migrations apply DB --local, including the seed
pnpm smoke                  # OTP from the log, file-ticket, MCP tools/list
```

`pnpm db:init` applies `migrations/0001_initial.sql` (`generated/schema.sql` from 0.2.2) and `migrations/0002_seed.sql`.
Seed rows are fake tickets. `pnpm db:seed` loads `seed.sql` again; use it only when the database was created from
`generated/schema.sql` without the seed migration.

[Deploy to Cloudflare buttons for examples](../../handbook/cloudflare/deploy-and-operate.md#deploy-to-cloudflare-buttons-for-examples) records the button constraints this directory follows.
