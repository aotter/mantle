---
description: Start a Workers + D1 app from a ticket manifest or mount generated REST in your own Worker.
---
# Quickstart: an app on Workers

Use Node.js 22.22 or newer and pnpm 9 or newer. Start in a new directory.

```sh
mkdir -p my-app/manifests
cd my-app
```

## Add a manifest

Save this as `manifests/tickets.yaml`. It defines a Schema, a public View, an admin Procedure that opens a ticket
and the Trigger that offers it on admin MCP.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: tickets }
spec:
  title: Tickets
  lifecycle: operational
  indexes: [[ticketState]]
  schema:
    type: object
    additionalProperties: false
    required: [subject, ticketState]
    properties:
      subject: { type: string }
      ticketState: { type: string, enum: [open, closed] }
---
apiVersion: cms.mantle.aotter.net/v2
kind: View
metadata: { name: tickets-by-state }
spec:
  surface: public
  input:
    type: object
    additionalProperties: false
    required: [ticketState]
    properties:
      ticketState: { type: string, enum: [open, closed] }
  sql: |
    SELECT id, subject, ticketState AS "ticketState" FROM tickets
    WHERE ticketState = input.ticketState
    ORDER BY id ASC
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: open-ticket }
spec:
  admin: true
  title: Open a ticket
  requires: { auth: { all: [ctx.admin] } }
  uiSchema: { collectionAction: tickets }
  input:
    type: object
    additionalProperties: false
    required: [subject]
    properties:
      subject: { type: string, minLength: 1 }
  output: { type: object }
  handler:
    sql: |
      INSERT INTO tickets (subject, ticketState) VALUES (input.subject, 'open')
      RETURNING id, subject, version
---
apiVersion: cms.mantle.aotter.net/v2
kind: Trigger
metadata: { name: open-ticket-mcp }
spec:
  source: { kind: mcp, surface: admin }
  target: { procedure: open-ticket }
```

## Generate and check

Replace `<exact-version>` with the SDK version that supplied this page.
`init` installs the pinned packages, generates the app, saves its first D1 migration and runs `pnpm check`.

```sh
pnpm dlx @aotter/mantle@<exact-version> init .
pnpm smoke                       # fresh local D1, Admin sign-in and MCP discovery
pnpm exec wrangler deploy --dry-run  # validates the bundle without uploading
```

`src/index.ts` serves email and password sign-in with `admin` and `user` roles, Admin at `/admin`, MCP at `/mcp`
and `/mcp/admin`, and generated REST. The shell includes a local acceptance kit.
`/admin/sign-in` is built in. Add a [member sign-in page](../cloudflare/sign-in-methods.md#optional-member-page) if needed.
`/`, `/sitemap.xml`, `/robots.txt` and `/llms.txt` return 404 until you add [public pages](../guides/public-pages.md)
in `src/routes.ts`.

## Run it locally

```sh
cp .dev.vars.example .dev.vars
# Set BETTER_AUTH_SECRET, ADMIN_EMAIL and a unique ADMIN_PASSWORD in .dev.vars before starting.
pnpm db:init    # applies pending migrations to the local D1
pnpm dev        # http://127.0.0.1:8787
```

In `.dev.vars`, set `BETTER_AUTH_SECRET` to a random value (for example `openssl rand -hex 32`). Never deploy these
values.

## Sign in

At `http://127.0.0.1:8787/admin/sign-in`, choose **Sign in** with the configured email and initial password
(12–128 characters). Change the password when prompted, then remove `ADMIN_PASSWORD` from both `.dev.vars` and `secrets.required`. Admin lists **Tickets**.
See [the first admin](../cloudflare/sign-in-methods.md#the-first-admin) for deployment.

To exercise the admin Procedure and public View from a terminal, sign in with your current local credentials.
Enter the JSON on standard input, then press Ctrl-D.

```sh
O=http://127.0.0.1:8787
# JSON shape: {"email":"owner@example.test","password":"<current local password>"}
curl -c jar -H 'content-type: application/json' -H "origin: $O" --data-binary @- $O/api/auth/sign-in/email
curl -b jar -H "origin: $O" $O/admin/api/me
curl -b jar -H 'content-type: application/json' -H "origin: $O" \
  -d '{"subject":"Printer is jammed"}' $O/admin/api/operations/open-ticket
curl "$O/api/views/tickets-by-state?ticketState=open"
```

`/admin/api/me` reports `"admin": true`. The View is public, so the last request needs no session; it returns
`{ rows, nextCursor? }` with the new ticket.

## Next

Add Schemas, Views, Procedures and Triggers as more files in `manifests/` ([four atoms](../concepts/four-atoms.md);
patterns in `mantle help examples`), then `pnpm generate`. Visitor pages, webhooks and callbacks go in `src/routes.ts`.
The app's `README.md` covers handlers, seed data, `pnpm smoke` and `pnpm accept`. Before deploying, choose how users
sign in ([email and password, email code, GitHub and more](../cloudflare/sign-in-methods.md)): passwords need Workers
Paid and prove no address. Then follow [before the first deploy](../cloudflare/deploy-and-operate.md#before-the-first-deploy).

## Without init: mount generated REST in your own Worker

An app that keeps its own entry skips `init` and runs only `generate`. Install one exact `@aotter/mantle` version,
TypeScript, Wrangler and `@cloudflare/workers-types`; `node_modules/@aotter/mantle/docs/examples/app-shell/package.json`
lists the versions that release is tested with. With the same `manifests/tickets.yaml`:

```sh
pnpm exec mantle generate cloudflare-d1 generated manifests/tickets.yaml
```

Without a Wrangler config, `generate` creates `wrangler.jsonc` with the split build (`mantle bundle src/worker.ts dist`);
set its `name` and add a D1 binding `DB`. Write `src/worker.ts` and typecheck it with `@cloudflare/workers-types` in
your `tsconfig.json`:

```ts
import { rest } from '../generated/rest.js';
interface Env { DB: D1Database }
const api = rest<Env>({
  db: env => env.DB,
  caller: () => ({ kind: 'anonymous' }),
});
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return await api(request, env) ?? new Response('Not found', { status: 404 });
  },
};
```

```sh
pnpm exec mantle generate cloudflare-d1 generated manifests/tickets.yaml --check
pnpm exec wrangler d1 execute <database> --local --file generated/schema.sql
pnpm exec wrangler dev --local
```

Once `src/worker.ts` exists, `generate` warns that it never imports `generated/mcp.ts`; that is expected for a REST-only
Worker. `/api/views/tickets-by-state?ticketState=open` returns `{ rows: [] }` from the empty database. This Worker
mounts no auth, so the admin Procedure is not reachable. Commit generated files and Wrangler edits; keep `dist/`
untracked. Add auth, Admin or MCP with [service composition](../cloudflare/service-entry.md), or call generated queries
directly with [typed queries](../guides/typed-queries.md).
