---
description: "After acceptance converges, or when something is slow: front end, cold start, backend load and triggered work, each held to a target."
---
# Performance pass

This page sets direction: when to run, what to aim for, in what order and when
to stop. It names no tools or commands. Choose the measurement and repair
methods that fit the application, its host and the tools available to you; the
targets and rules below are what stay fixed.

## When to run

- **After acceptance.** Run for every role and surface that
  [independent acceptance](agent-workflow-acceptance.md)
  reports CONVERGED for a new application or a feature, before reporting done.
  Never optimize behavior that has not been accepted: report each BLOCKED or
  UNVERIFIED role or surface as it is, with what it needs, and leave it out of
  the pass. For a background job with no user-facing entry, first verify its
  [triggered effects](agent-workflow-acceptance.md#check-data-rules-where-they-hold)
  on disposable data.
- **SDK-only changes.** After functional tests pass, apply the table below to the
  changed code. Measure through the functions the host calls on an isolated database.
- **On request.** When a user reports a slow page, slow first request or slow
  query or late job, run only the part that covers it, then check the others it could affect.

## Choose what to run

Use the manifests, entry points and changed files. Run each applicable check
and explain each skip. If none apply, report SKIPPED.

| Run | When the application or change has | Skip when |
|---|---|---|
| Front end | Pages a browser opens directly that the application authors: public pages, member pages, a custom frontend, Admin customisations | The only browser UI is SDK-built Admin, unchanged; MCP and REST alone have no page to measure |
| Cold start | A deployed Worker or service entry: always for a new application; for a change, any added or moved import in the entry, its startup graph, a page's or an MCP App entry's first-load code | The change touched no import, entry, page or MCP App bundle |
| Backend reads | Views or Store reads over growing tables, including lists, joins, aggregates and composite-key lookups | Only id lookups and small, bounded configuration tables |
| Backend writes | Procedures or Store writes that run often or concurrently: stock, counters, approvals, checkout, imports | Rare single-row administrative writes without contention |
| [Triggered work](#triggered-work) | A scheduled job, a database-event Trigger or a Schema transition check | HTTP and MCP bindings alone use the read and write checks above |

A change in one part can move another: an added index slows writes, a shared
stylesheet or entry import affects every page. Re-measure what a repair can reach.

## Plan the pass

The plan the user approves before the build ([Build from a product brief](../start/agents.md#build-from-a-product-brief))
says in plain words how much sample data there is and what "fast enough" means for each page.
Behind it, the pass fixes:

- the parts that run and the parts skipped, each with its reason (the table above);
- the test data for backend parts: rows per table (for example 1,000,000 RSVPs across 5,000 events and 20,000
  members), its shape (owners, states, text length) and that it goes only into an isolated local database;
- the target for each part and the stop rule below;
- anything that needs the user, such as a deployment to measure real cold start.

## Front end

**Target:** the highest Lighthouse performance score the page allows, with a
floor of 90 on mobile and 95 on desktop for every distinct page template, and
no regression in accessibility, SEO or best practices.

- Measure a production build, several runs on mobile and desktop, and report the
  range. Separate what is real from what only the local environment causes
  (no compression or HTTP/2, a cold cache) and say which is which.
- Measure pages behind sign-in (member pages, Admin) through the role's session
  URL that `pnpm accept` prints
  ([hand each role](agent-workflow-acceptance.md#hand-each-role-to-its-evaluator)),
  never by weakening sign-in.
- Find the actual bottleneck before changing anything; a trace beats a guess.
- Repair in this order: what blocks the first paint (render-blocking styles and
  font stylesheets, request chains, unused bytes), then main-thread work (heavy
  scripts, animations, layout of off-screen content), then repeat visits
  (content-hashed assets cached long, HTML revalidated).
- When a bottleneck appears only because the measuring environment lacks
  something (a GPU, a fast CPU), fix it only in a way that also helps real users
  without it. Never detect the measuring tool to serve it a different page.
- A cache in front of the Worker removes the render from repeat visits; [caching](caching.md) gives the headers it
  needs and what it must never store.
- After every change, prove nothing else moved: the page looks the same, links,
  forms and in-page anchors still work, and the
  [public-page checks](public-pages.md#check-before-you-report-done)
  still pass without JavaScript.

## Cold start

**Target:** budgets that force code to load when it is needed, not before.

- **Worker:** its startup graph imports only what every request needs; auth, MCP,
  Admin and rarely used routes load on the request that uses them
  ([size and startup](size-and-startup.md)). On Workers the
  startup graph is the entry chunk `mantle bundle` writes under `<outdir>/worker`
  plus the chunks it imports statically ([outputs](../start/project-and-cli.md#outputs));
  anything behind a dynamic import is outside it. Report its size locally as the
  *Worker entry static graph*; measure the host's startup time only on
  a deployment the user has authorized, and keep it well under the host's limit
  (aim below 50 ms on Cloudflare).
- **Pages:** each page's *first-load JavaScript* is at most 100 KB, and only
  what the first paint and first interaction need. Move the rest behind dynamic
  imports, on use or when the browser is idle. An MCP App the application
  authors holds its first-load JavaScript, the inline script text of its one
  HTML file, to the same budget; it renders inside a host, so Lighthouse does
  not measure it. Report the whole *MCP App HTML document* as its own number: it
  also holds CSS and markup, so never compare it with this budget.
- Use the one definition of each metric in
  [size metrics](size-and-startup.md#size-metrics), with
  its measurement. Where the SDK's own checks measure differently, that page says how.
- An overrun is a finding to repair by splitting, not a budget to raise. Raise a
  budget only with the user's agreement and record why.

## Backend

**Target:** every read and write the application's surfaces actually make stays
fast at a realistic volume, and no hot path scans a table that grows.

- **Data:** seed an isolated local database, never a shared or production one,
  with data shaped like real use: several owners and roles, every state, long
  text where fields allow it, and more than one page of results everywhere.
  Grow the largest tables in tenfold steps from 1,000 to 10,000 to 100,000 rows.
  Continue to 10 times the expected first-year volume if that is larger.
  Seed with SQL straight into that database, setting the
  native columns as [reserved entry columns](../reference/schema.md#reserved-entry-columns)
  describes: it is test data, not an application write. Seed the database the
  measured code uses. Generate the rows inside the database in one short statement rather
  than sending a long list of values: local D1 refuses a single statement over
  about 100 KB. [Seed in bulk](../reference/schema.md#seed-in-bulk) shows both.
- **Load:** call every View and Procedure through the same callers and surfaces
  the application uses, as each role. The app's local test harness already
  starts it on a fresh database, signs each role in and calls routes and MCP
  tools as that role ([local HTTP checks](local-testing.md#what-smoke-covers)).
  At each size, repeat the same workload and compare p50, p95 and rows read.
  Then run concurrent writers wherever contention matters. A business
  rule that breaks under concurrency (oversell, double approval, lost update) is
  a correctness defect, not a performance finding: fix it first.
- **Aim:** hot reads stay in the tens of milliseconds locally at seeded volume,
  and their cost does not grow with table size.
- **Repair in this order:**
  1. Inspect the native query plan for each hot path and every View against the
     seeded database. Use the complete SQL from its query module under `generated/`,
     including correlated subqueries. Flag a full scan of a growing table even
     when timings look fast at a small size.
  2. Add the index that serves it in the Schema's `indexes`
     ([indexes](../reference/schema.md#indexes-checks-and-search))
     together with a native migration ([database changes](../cloudflare/deploy-and-operate.md#install-and-change-schemas)).
     Index only what a measured query uses; every index costs writes. Read the
     plan on a database that reached the schema through migrations too: a fresh
     one has every index, so a migration that left one out shows only there. Paged Views
     and [Schema locks](../reference/schema.md#locks) are index-proven
     already: generation refuses one no index serves.
  3. Move complex reads (joins, aggregates, OR, reuse) into an
     [internal View](typed-queries.md#declare-an-internal-view),
     page with keysets ([results and paging](../reference/view.md#results-and-paging)),
     and replace exact totals on hot paths ([search and totals](../reference/view.md#search-and-totals)).
  4. Re-measure reads and writes after each repair.

### Triggered work

Follow each [Trigger](../reference/trigger.md) from its entry to every table it changes. Use the same seeded
database and callers as the backend pass. Set a foreground latency target and, for jobs, a completion deadline
and an acceptable backlog before running.

- **Database writes.** Compare equivalent batches that change the watched value and leave it unchanged.
  Record source rows affected, ledger or outbox rows inserted, elapsed time and any lock waits or conflicts.
  Time refused transitions separately from successful writes. Check counts against the declared condition.
  Include target indexes in the write cost. An indexed source lookup can still lead to thousands of inserts.
- **Schedules.** Exercise the host entry with nothing due, a normal interval and a burst after missed ticks.
  Measure the whole tick and each job sharing it, including the time later jobs wait. Record rows due,
  processed and left, oldest pending age and time to drain while new work arrives. Compare elapsed time
  with the interval and host limits.
  Flag growing backlog even when every tick finishes on time. For example, a sweep capped at 500 rows
  falls 100 rows further behind each interval if 600 more become due.
- **Contention.** Repeat the same foreground load with the job idle and running. Report p50 and p95 by
  route or tool, sample counts, errors and timeouts. Where ticks can overlap, test concurrent invocations
  on disposable data. Check the [accepted effects](agent-workflow-acceptance.md#check-data-rules-where-they-hold)
  before drawing timing conclusions. Use local substitutes for external deliveries.

## Rules

- Speed never buys a lower standard: scope, authorization, OCC, atomicity,
  accessibility, the public-page requirements and every explicit user
  requirement stay intact. The application's writes still go through Store and
  Procedures; only seed data for the isolated test database is inserted directly.
- Do not lower a target, shrink the seeded data or drop a slow case to pass.
  Report what is left instead.
- Work locally. Deploying or measuring a deployment follows the
  [deploy guide](../cloudflare/deploy-and-operate.md) and needs the user's authorization.
- After a repair, rerun the [local HTTP checks](local-testing.md) or the SDK-only functional tests as applicable.
  A repair that changes what a user sees or can do is no longer only a
  performance change: re-run acceptance for the scope the
  [re-verification rule](agent-workflow-acceptance.md#re-verify-what-a-repair-touches)
  names. A changed View or Procedure widens it to every surface that reads or
  writes that data, and so does a `uniqueIndexes` entry. A non-unique
  `indexes` entry and its migration keep the business rules: run `pnpm check`,
  the local HTTP checks and your focused regressions, not acceptance.
- Report app-added cost and SDK-existing cost separately. Built-in Admin has a
  recorded [baseline](size-and-startup.md#native-admin-baselines)
  per SDK version; while the installed version and Admin entry are unchanged,
  reuse it instead of repeating that experiment each round. Built-in Admin's
  page and MCP App both miss the first-load budget; that is SDK-existing cost,
  not the application's. A target the SDK's cost misses is still PARTIAL, with
  its owner named. Never relabel it PASS.
- Do not patch vendor or SDK code, remove native Admin features or build a
  general benchmark framework to meet a target.
- Stop when every target is met, after three rounds, or when two rounds in a row
  bring no measurable gain.

## Summarise for the user

Report each change with the number it moved, so the gain is visible:

```markdown
| Part | Change | Before | After |
| --- | --- | --- | --- |
| Backend read: `event-roster`, 1,000,000 RSVPs | index `[eventId, created_at]` + keyset paging | p95 1,840 ms | p95 38 ms |
| Front end: `/events/{slug}` (mobile) | inline critical CSS, sized images | Lighthouse 71 | 94 |
| Cold start: Worker entry | auth and Admin behind dynamic imports | 212 KB gzip startup graph | 61 KB |
```

Give the data volume beside every backend number, the device and throttling beside every Lighthouse score, and say
where a target is still missed and why.

## Report

For each part: run or skipped (with the reason), the environment, before and
after numbers as ranges, what changed and what is left. Name the roles, jobs and
surfaces left out and the checks they still need. Close with one verdict
beside the acceptance verdict: **PASS** (every target that applies is met),
**PARTIAL** (improved, with the targets still missed and why) or **SKIPPED**
(nothing applied).
