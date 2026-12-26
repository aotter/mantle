---
description: "The entry point `mantle help` prints first: choose a complete app or generation only, use examples as references, accept before done."
---
# Build with an agent

`mantle help` prints this page. `mantle help <topic>` prints one handbook page and ends with the commands for its next page and for every page it links; run those to read further.
Topics are the handbook paths below (for example `guides/native-admin`) or their last segment when unique (`native-admin`).
The installed package's `docs/` is the source of every topic, so the text always matches the installed version.

Node 22.22 or newer. Pin every `@aotter/mantle*` package to one exact version.

## Choose how much Mantle owns

| You want | Do |
| --- | --- |
| A new Workers + D1 app | Write `manifests/*.yaml` in a new directory, then run `mantle init .`. It checks the manifests, writes the shell, installs dependencies with pnpm and runs the app's generate script. See the [ticket example](quickstart-worker.md). |
| Only typed SQL and bindings inside an app you already have | Skip `init`. Write manifests and run `mantle generate <target> <output-directory> <manifest>...`; see `mantle help project-and-cli` and [adopting Mantle in an existing app](../guides/typed-queries.md#adopt-mantle-in-an-existing-application). |

`init` writes the `cloudflare-d1` shell, the default target. `bun-sqlite`, `bun-postgres` and `cloudflare-postgres`
generate the same bindings; their app entry is yours (`mantle help service-entry`).

`init` writes app code you then own; it never runs again. `generate` writes only `generated/` and Wrangler build keys,
and overwrites them on every run. When `generate` sees a selected surface (REST, MCP, Admin) whose generated module
the app entry (`--entry`) never imports, it warns and names the topic that shows the wiring.

## Build from a product brief

**Plan once, then run to the end.** Before writing anything, reply with one plan and wait for the user's go-ahead.
Write it in the user's language and in business terms: no Schema, SQL, route, tool or package names.

- **What the app does:** what each kind of user can do, and the business rules it enforces. For example: "a full event
  puts new sign-ups on a waiting list, and a cancellation moves the first person on it in".
- **How you will check it works:** who will try the app and what each of them tries to get done
  ([acceptance](../guides/agent-workflow-acceptance.md#plan-the-run)).
- **How you will check it is fast:** how much sample data, and what "fast enough" means for each page
  ([performance](../guides/performance.md#plan-the-pass)).
- **How users will sign in once deployed.** The app shell signs in with email and password: no outside setup, but it
  needs Workers Paid (each password hash costs 75–100 ms of CPU; Free allows 10 ms), proves no address (so no
  allowlist by email) and has no self-service reset. Better Auth has other methods the app can use instead or as
  well: email code or magic link (proves the address; needs an email sender), GitHub or another OAuth provider
  (no password stored; needs an OAuth app), and passkeys. Give the one-line cost of each from
  [Choose how users sign in](../cloudflare/sign-in-methods.md) (`mantle help cloudflare/sign-in-methods`); if the
  brief limits who may join by email, or the users have GitHub accounts, recommend that method. Assumed answer: keep
  email and password and ask again before deploying.
- **What you will do on the user's machine,** such as starting the app and opening the browser for them and for the
  testers. Say it; do not ask. Ask only for what you cannot do yourself, such as a deployment or a credential.
- **Questions:** every rule the brief leaves open, such as limits, deadlines, who may see or change what, and what
  happens on a cancellation. Give each one the answer you will assume if the user does not reply.

After the go-ahead, do every step below without stopping, and end with the report in the last step. Stop again only
for what the plan did not cover and needs the user: a credential, a deployment, a destructive action or a change of
scope.

1. Map the brief to the [four atoms](../concepts/four-atoms.md): Schemas, Views, Procedures, Triggers.
   Decide what each role (`admin`, `user`) does on each surface: Admin, MCP, REST and any visitor pages.
   For one site-wide document such as a homepage or footer, use a [global singleton](../reference/schema.md#global-singleton).
   For uniqueness within a tenant or owner, use a regular Schema with a composite unique index.
   Declare links between Schemas on the field that stores the referenced ID, including in history rows.
   For example, use `holdId: { type: string, x-mantle-ref: holds }` for a link to `holds.id`. Leave external IDs
   unlinked. The `Id` suffix alone declares no relationship.
2. For each need, find the pattern in `mantle help examples` (the **Combining** table) and read that example's
   manifest and source. Examples are references: take the pattern into your own manifests; do not copy an example
   directory into the app.
   - Business rules that one operation enforces (an approval threshold, a stock decrement, a guard, several rows that
     commit together) belong in SQL Procedures, not in handler code around separate writes: `mantle help sql-patterns`,
     and `mantle help sql` for the SQL each dialect accepts. Such a rule holds only for writes through that Procedure.
     An `INSERT … SELECT` or a set `UPDATE` that matches nothing still succeeds; when that means the request failed,
     write the handler as `steps` with `onNoRows: conflict` on that statement.
   - A rule that must hold whichever path writes the rows (Admin, the Store, any Procedure) is declared on the Schema,
     or as a database-event Trigger, and the database enforces it on each write (`mantle help schema`,
     `mantle help trigger`):
     - a condition on one row's values: [`checks`](../reference/schema.md#indexes-checks-and-search);
     - which changes from old to new values are allowed, such as a final status that never changes again:
       [`transitionChecks`](../reference/schema.md#transition-checks);
     - a row no caller may change while a condition holds: [`lock`](../reference/schema.md#locks);
     - a history, audit or outbox row written in the same transaction as each change:
       [a database-event Trigger](../reference/trigger.md#database-event-triggers).
   - For recurring work with fixed input, declare a [scheduled Trigger](../reference/trigger.md#scheduled-triggers)
     (`mantle help trigger`). A manifest-first `init` wires it to Workers Cron. Test a tick. If the job needs
     the actual scheduled time, pass it from the host handler to a Procedure instead.
   - Visitor pages (anything anonymous and indexable) follow `mantle help public-pages`: its one requirement (the
     content is in the HTML the server returns), the recommended shape with its reasons (the recipes example), and the
     checklist. A brief that names a site, shop or catalogue for visitors includes every item of that checklist.
   - An interactive part on a public page (save, add to cart) or an interactive area (a cart, a dashboard, a planner):
     the same page's "When to choose something else" says which shape fits and what an app beside the pages must keep.
3. Write `manifests/*.yaml`, run `mantle init .` and read the app's `README.md` and `AGENT:` markers. If the user
   chose another sign-in method, apply its recipe (`mantle help sign-in-methods`) and rerun `pnpm generate`.
4. Implement any listed handlers. Extend the shell's smoke test for the business rules, then run `pnpm check`
   and `pnpm smoke`. Write app code in the
   order of [Write the least code](#write-the-least-code). When a manifest cannot say what the brief needs, or
   generation refuses a declaration, read [what Core does, and what it does not](../concepts/core-boundary.md)
   (`mantle help core-boundary`) before working around Mantle or proposing a change to it: most such limits are the
   app's to solve, with a documented pattern.
5. **Show the user the wiring.** As soon as the manifests generate, run `pnpm accept --open`: it starts the app,
   signs the admin in for them and opens the Developer UI (`/admin/dev`) in the user's browser, showing
   the Schemas, Views, Procedures and Triggers and how they connect, with each surface's routes and tools. Tell the user
   what they are looking at. Check the Relationships diagram against the links you mapped in step 1. Keep building
   while they look; the app rebuilds on every change. Without a browser on the machine, give the user the admin URL
   it prints.
6. **Run [role-only acceptance](../guides/agent-workflow-acceptance.md)** (`mantle help agent-workflow-acceptance`) as
   planned. Scripted smoke is not acceptance. `pnpm accept` starts the app and prints, for each role, a URL that carries
   that role's session; give each URL to a fresh evaluator. After a repair, the guide's
   [re-verification rule](../guides/agent-workflow-acceptance.md#re-verify-what-a-repair-touches) decides which roles
   and surfaces run again.
7. **Run the [performance pass](../guides/performance.md)** as planned, for every role and surface acceptance reports
   CONVERGED. BLOCKED or UNVERIFIED parts are reported as they are, never optimized. A step the user declined in the
   plan is reported as not run, never as done.
8. **Report what changed, not only that it passed:** the [acceptance summary](../guides/agent-workflow-acceptance.md#summarise-for-the-user)
   and the [performance summary](../guides/performance.md#summarise-for-the-user), then the layered status.

For the default shell, have the operator configure [the first admin](../cloudflare/sign-in-methods.md#the-first-admin)
and verify password rotation. Never ask them to paste a password into chat. Further administrators are added in Admin: **More → Members** grants Admin to an existing member,
and **More → Administrators** invites by email when the app has a method that sends email.
[Authentication](../cloudflare/authentication.md#identity-helpers) documents the same operations as an API.

## Write the least code

Before adding a file, a function or a dependency, stop at the first line that holds:

1. **Does the brief or this handbook need it?** What neither asks for, leave out and name in the final report.
   What a handbook page requires (the visitor-page set, acceptance, the performance pass) is never left out.
2. **Can a manifest say it?** Prefer a Schema for new application data, even when a transaction also runs native SQL.
   Reserve tables outside the manifest for existing integrations or needs a Schema cannot express.
   A read is a View, with its own REST and MCP surface. A rule, or a write of several rows,
   is a Procedure, and a Trigger gives it an HTTP or MCP entry. A constraint is a Schema key (`required`, `checks`,
   `uniqueIndexes`, `transitionChecks`, `lock`). A row written with every change of another is a database-event
   Trigger. A manifest change regenerates the SQL, types, REST, MCP and Admin together; hand-written code
   covers one of them.
3. **Is it already generated or shipped?** Use the generated bindings and the Store (single-row writes included)
   before writing SQL or `fetch` by hand, the Admin console before an admin page of your own, and the app shell's
   files before a new one.
4. **Does the platform do it?** An HTML element or a Web API before a library.
5. **Does an installed dependency do it?** Add none for what a few lines do.
6. **Only then write it,** once, in the smallest form that works.

Keep each piece to one job:

- A `ref` handler does only what SQL cannot: calling another service, sending email, the side effects of its
  Procedure. A business rule written in handler code around separate writes does not hold for Admin, the Store or
  another Procedure writing the same rows. In a Procedure's SQL it holds for every caller of that Procedure; in a
  Schema constraint or a database-event Trigger it holds for all of them.
- One query or rule has one home. When two handlers or pages need the same read, both use one View; when two need the
  same check, it moves into the Procedure they call.
- `src/routes.ts` holds visitor pages and callbacks, `src/schedule.ts` scheduled work; neither reimplements what a
  generated surface already serves.

When you cut a corner on purpose (a naive scan, a fixed limit, one request per item), mark it with a comment that
starts with `ponytail:` (a deliberate shortcut) and names the ceiling and what to do when it is reached, and list
these in the final report. Never cut input validation, authorization, or handling that prevents data loss.

## Other tasks

| Task | Read |
| --- | --- |
| Add account deletion | [Account erasure](../guides/account-erasure.md) covers the application handler, retry tests and host contract. |
| Change the manifests of an app whose database has data | `pnpm generate`, then write the migration yourself from `git diff -- generated/schema.sql` and apply it in the order the change needs: additive changes before deploying, tightening ones (a field made required, a new check or unique index on a table running code writes) after the new code is live ([order with a deploy](../guides/migrations.md#order-with-a-deploy), `mantle help migrations`). Mantle ships no migration tool. |
| Something seems missing from Mantle | [What Core does, and what it does not](../concepts/core-boundary.md): the pattern to use instead, or what a request to Core must contain |
| Upgrade Mantle | [Upgrade an application](../releases/index.md#upgrade-an-application) |
| Deploy, only when the user asks | [Before the first deploy](../cloudflare/deploy-and-operate.md#before-the-first-deploy): sign-in method, Cloudflare account, `wrangler login`, database and secrets, with the user at each step |
| A slow page, first request or query | [Performance pass](../guides/performance.md) |
| Stale media uploads, only when the user asks | [Clean up stale uploads](../cloudflare/media-r2.md#clean-up-stale-uploads) |
