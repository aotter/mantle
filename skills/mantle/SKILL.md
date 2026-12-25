---
name: mantle
description: Create, continue, upgrade, test, speed up or deploy a Mantle application (@aotter/mantle manifests, SQL Views and Procedures, MCP, REST, Admin, mantle generate). Every contract comes from the installed version's `mantle help`.
metadata:
  source: "@aotter/mantle"
  sourcePath: skills/mantle/SKILL.md
---

# Mantle

This skill only routes; it holds no contract. The installed `@aotter/mantle` is the authority, and `mantle help` prints
its docs one topic at a time.

1. **Start with `mantle help`.** In a project run `npx mantle help`; before one exists, `npx @aotter/mantle@<exact
   version> help`. It prints the entry page (how to choose, build and accept); `mantle help <topic>` prints one page and
   ends with the commands for the pages it links. `mantle help topics` lists them all. For a new app, do every step of its
   "Build from a product brief". For an existing app, inspect its manifests and follow "Write the least code".
2. **Work in the user's application.** Read its `package.json` and lockfile for the exact Mantle version and keep using
   that version's docs until the user asks to upgrade (`mantle help releases/index`). Preserve existing code, identity,
   versions and resources. For a multilingual app, adapt example locales and copy to the user's preferred languages.
3. **Plan once, then run to the end.** For a new app, first reply with the entry page's plan, in plain business terms
   and with the questions the brief leaves open, and wait for one go-ahead. Then build, show the Developer UI, accept
   and measure without stopping. Read `mantle help agent-workflow-acceptance` for independent acceptance, including
   actual Admin browser workflows and MCP writes with a lost reply. For an MCP App, read `mantle help mcp-apps`
   and test the same task without a renderer. For protected remote MCP, read `mantle help oauth` and connect from
   a clean host with only the MCP URL. Use `mantle help performance` to assess every change, including SDK-only work.
   Before reporting done, give the results, reasons for skips and each layer's CONVERGED, BLOCKED or UNVERIFIED verdict.
4. **Sign-in is the app's choice.** A `mantle init` app signs in with email and password, which needs Workers Paid,
   proves no address and has no self-service reset. When the brief needs proven addresses (an invite or member list
   by email), has users with GitHub or company accounts, or must run on Workers Free, offer the other Better Auth
   methods: email code, magic link, GitHub or another OAuth provider, passkeys. `mantle help cloudflare/sign-in-methods`
   covers first sign-in with `ADMIN_EMAIL` and the `ADMIN_PASSWORD` secret. Verify rotation without sharing secrets.
5. **Deploy, delete remote data or publish nothing unless the user asks for that exact action.** Before a first
   deploy, `mantle help deploy-and-operate` takes the user through choosing how their users sign in, a Cloudflare
   account and `wrangler login`; the user types secrets into Wrangler, never into chat.
6. **Hit a limit? Read `mantle help core-boundary` before proposing a change to Mantle.** Most limits are the app's to
   solve with a documented pattern. Schema migrations are yours to write from the `schema.sql` diff
   (`mantle help migrations`).
7. **Upstream.** The SDK is https://github.com/aotter/mantle. Do not add a version or a marketing pitch here.
