---
description: Generation targets, CLI options and ownership of native application files.
---
# Project layout and CLI

| File | Owner |
| --- | --- |
| `manifests/*.yaml` | App: closed v2 declarations and SQL |
| `src/index.ts` (from `init`) or your own Worker entry, auth, handlers, routes, frontend | App: routing, Caller verification and side effects |
| `generated/` | Generator: TypeScript, native SQL and selected bindings |
| `migrations/` | App's agent and native migration tool |
| `wrangler.jsonc` | App configuration; generator maintains selected split-build keys |
| `dist/` | Disposable bundle output (`dist/worker`, `dist/client`); do not commit |

## Accept user-facing work

Before reporting any user-facing deliverable as done, run the installed
version's [independent acceptance
flow](../guides/agent-workflow-acceptance.md) with a fresh agent on the surface
its user uses. For MCP work, also run that guide's design audit before choosing
tool names or writing manifests/handlers.

## Commands

```sh
mantle help [topic]                  # these docs, one page at a time; start here
mantle init [directory] [--dry-run]  # write the cloudflare-d1 app shell once; never overwrites
mantle generate <target> <output-directory> <manifest>... [options]
mantle bundle <entry> <outdir> [--assets <dir>]
mantle describe <target> <manifest>... [--diff <old.json>]  # compile and print JSON; writes nothing
```

With only `manifests/*.yaml` and optional `.git` in a new directory, `init` checks the manifests, writes the
Workers + D1 shell, installs with `pnpm install --ignore-scripts`, generates and runs `pnpm check`. It wires declared
schedules and saves the initial schema in `migrations/0001_initial.sql`. It never applies SQL or deploys.
`--dry-run` previews without writing or installing. Without manifests, `init` only writes the shell.

`generate` writes only generated output and Wrangler build keys,
on every run; after writing, it follows the `--entry` file's imports and warns for each selected REST, MCP or Admin
module the entry never imports.

| Target | Dialect | Handle |
| --- | --- | --- |
| `bun-sqlite` | sqlite | bun:sqlite Database |
| `bun-postgres` | postgres | Bun.SQL |
| `cloudflare-d1` | sqlite | D1 binding/session |
| `cloudflare-postgres` | postgres | postgres.js, usually with Hyperdrive |

Mantle commits to all four as production stacks: the public entry points an application builds on are typed and
tested on each one they apply to. Other handles may adapt to the same
[structural driver contracts](../guides/adapter-guide.md). Dialects are exactly postgres and sqlite in 0.2.

| Option | Meaning |
| --- | --- |
| `--check` | Compare generated owned files and Wrangler build keys without writing; stale output exits nonzero. No database or credentials are needed. See [validate manifests](#validate-manifests) for a first run. |
| `--admin` | Emit native Admin bindings and `admin/*` modules; install the separate Admin package. |
| `--auth <module>` | Read plain `authOptions(env)` (or an exported auth instance's options) and append selected Better Auth DDL. Repeat it once per Better Auth instance. Prefer plain options without initialization side effects. |
| `--site <module>` | Read `siteDefaults`; emit site/media bindings and deployment SQL. |
| `--erasure <module>` | Load the [application erasure handler](../guides/account-erasure.md). Required exactly when Schemas declare erasure. |
| `--wrangler <path>` | `cloudflare-*` targets only. The JSONC/JSON/TOML config to update, or the new file to create (its directory must exist); paths in it are written relative to its directory. Default: `wrangler.jsonc`, `wrangler.json` or `wrangler.toml` in the current directory, else a new `wrangler.jsonc` there. TOML receives manual-edit instructions. `bun-*` targets read and write no Wrangler config. |
| `--entry <path>` | Worker source entry; default `src/worker.ts`. The scripts `init` writes pass `src/index.ts`. |
| `--outdir <path>` | Bundle output; default `dist`. The Worker goes to `<outdir>/worker`. Keep separate from source/generated files. |
| `--assets <path>` | With `--admin`: the static assets directory `mantle bundle` builds Admin into (`<assets>/admin`); default `<outdir>/client`. Written to Wrangler's `assets.directory`, and to the build command when not the default. New assets blocks default to `ASSETS`, Worker-first routing and no HTML rewriting; existing blocks keep their binding/routing. |
| `--migrations <dir>` | Opt-in: the leading comment of the newest `<dir>/*.sql` (by name, numbers compared as numbers) must hold `-- schema.sql sha256: <hex>` of the generated `schema.sql`; `--check` fails, and writing warns, until it does. A hash check only, not migration tooling: [fail CI on a forgotten migration](../guides/migrations.md#fail-ci-on-a-forgotten-migration). |

### Validate manifests

Two commands check manifests without writing anything:

- `mantle generate <target> <output-directory> <manifest>... --check` runs every check generation runs. Invalid
  manifests print the diagnostics as JSON (`code`, `path`, `message`) and exit nonzero. Valid manifests also exit
  nonzero while the output differs: before the first generation it prints `Generated output is stale` and lists each
  file it would write. It writes no `wrangler.jsonc`.
- `mantle describe <target> <manifest>...` compiles the manifests and prints the [description](../reference/describe.md),
  or the diagnostics with a nonzero exit. It exits 0 for valid manifests, but generation runs further checks than
  compiling (for example on SQL it cannot lower), so `generate --check` is the complete one.

Both take the target, since SQL is checked for its dialect. A `cloudflare-*` generation that writes updates the Wrangler
config in the current directory, or creates `wrangler.jsonc` there; run it from the application's root or pass
`--wrangler` the config to update.

## Outputs

`generated/.mantle-inputs.json` records the Mantle version, the target, and a hash of every input the run read (manifests and the
`--auth`, `--site` and `--erasure` modules). `mantle bundle`, which Wrangler runs for `wrangler dev` and every
deploy, refuses to build when an input changed since, so stale generated code cannot run; regenerate and rebuild.
Commit it with the other generated files.
Under `wrangler dev` (Wrangler sets `WRANGLER_COMMAND=dev`) the refusal is one line per change instead of a failed
build: `mantle bundle` removes `<outdir>/worker` and exits 0, so Wrangler reports the entry missing and holds requests.
Writing `generated/` rebuilds. Other commands, other errors and a build by hand still fail with a nonzero exit.
To see that form while `wrangler dev` runs, run `pnpm build` (or `mantle bundle` by hand).
The bundle also prints notes, never errors, for SQL in the app's own code against Better Auth's tables (read users
through `userOf(caller)` or `readIdentity(auth)` instead) and for Better Auth roles beyond `admin` and `user`.

`generated.ts` exports typed queries and Store. Direct `views/<encoded-name>.ts` and `procedures/<encoded-name>.ts` entries export an operation and its types. Proved pageable Views also have `paged/views/*`; boundary checks live in `validation/*`. `admin-descriptors.ts`, `rest.ts`, `mcp.ts` and `web.ts` are always emitted; manifest exposure fills `mcp.ts`'s `tools` table; `admin-bindings.ts`, `admin-client.ts` (browser-side types and hooks for `admin.tsx`) and `admin/*` require `--admin`. Auth and site are explicit options.

Apply `schema.sql` only to an empty database. Later changes require [explicit migrations](../concepts/runtime-and-adapters.md#schema-installation-and-migrations); generation and runtime do not inspect the database. Diff `schema.sql` between the two generations and write the migration from it: [schema migrations](../guides/migrations.md). Ref declarations print the `Handlers` keys to implement.

Never edit generated output by hand. Merge manifests/options, regenerate with the same command, then review TypeScript and SQL diffs. Use that exact command with `--check` in CI. Unmarked app files are preserved. Imported option modules must be pure; generation does not make their side effects safe.

Generated files import their plumbing from the `internal/` subpaths of `@aotter/mantle`. Those subpaths carry no
compatibility promise: they change with the generator, and regenerating keeps the two in step. Application code imports
only the documented entries and takes generated types from `generated/`.

On Workers, generation configures `mantle bundle` as Wrangler's build command. It emits minified split ESM into `<outdir>/worker` and, because Wrangler uploads every module there, removes the chunks that no static or dynamic import from the entry reaches (a feature the app's code does not reference, such as `mediaUploadCard`, adds nothing to the upload), printing the removed chunk names and bytes; if it cannot read esbuild's import graph, the build fails with nothing removed. In the Worker, as in the browser entries below, `process.env.NODE_ENV` is the build-time constant `"production"`, under `wrangler dev` too, so a check of it in the application's code or a package's (`react-dom` picks its production build) is decided when bundling, not at run time. It guards startup against eager Better Auth imports and against Admin's browser code (`@aotter/mantle-admin/app` and `/hooks`, which `generated/admin-client.ts` imports; they belong to `admin.tsx`). When the Worker imports `@aotter/mantle-admin/server`, it also builds Admin with Vite into `<assets>/admin` (`--assets`, default `<outdir>/client`), from `admin.tsx` beside the Worker entry or Admin's built-in entry; `src/admin.ts` is not an entry. It also builds the application's own browser code: each `.ts` or `.tsx` file directly in `client/` beside the Worker entry (`src/client/spa.tsx`; subdirectories hold its helpers; dotfiles, `.d.ts`, `*.test.*` and `*.spec.*` files are not entries) becomes `<assets>/assets/client/<name>.js` (default `dist/client/assets/client/spa.js`), served by the edge at `/assets/client/spa.js` because `/assets/*` is excluded from `run_worker_first`. One self-contained, minified ES2022 browser file per entry (no splitting, so a dynamic `import()` is inlined), `react` and other packages resolved from the application, JSX through the automatic runtime, `process.env.NODE_ENV` as `"production"`, no source map, no Node built-ins (`node:*` imports fail the build). CSS an entry imports is written beside it as `<name>.css` and the HTML must link it (`<link rel="stylesheet" href="/assets/client/<name>.css">`); other asset imports (images, fonts) have no loader and fail the build, so keep those files in `public/`. The name is stable, so an HTML shell references it as `<script type="module" src="/assets/client/spa.js">`; Cloudflare's default `max-age=0, must-revalidate` with an ETag keeps it correct after a deploy, at the cost of one revalidation per file per page view, and `mantle bundle` adds no `_headers` rule for it. Each file also gets a content-hashed copy, `<assets>/assets/client/h/<name>-<hash>.js` (and `.css`; the hash is the first 16 hex digits of the file's SHA-256, so unchanged content keeps its name), and the build's `_headers` gets `/assets/client/h/*` with `! Cache-Control` and `Cache-Control: public, max-age=86400, immutable` (one day, as Admin's rule: the edge sends it on its `404` too), added the way Admin's rule is ([Workers assets](../cloudflare/service-entry.md#workers-assets-and-secrets); `! Cache-Control` drops a broader rule's value, which `_headers` would otherwise join to it). HTML the Worker renders links the copies through `import { clientAssets } from "@aotter/mantle/client-assets"`: `clientAssets.spa` is `{ js: "/assets/client/h/spa-<hash>.js", css?: "/assets/client/h/spa-<hash>.css" }`. When `mantle bundle` bundles the Worker it replaces that module with this build's map, so a Worker version names only files it deployed; a Worker that does not import it bundles nothing of it. The package's own module is an empty map, so the import typechecks before any build, and outside a Worker build (a `bun-*` server, a test) every entry is `undefined`: fall back to the stable name (`clientAssets.spa?.js ?? "/assets/client/spa.js"`). The map is for the Worker (server) only: a browser entry that imports it gets the empty map, and the build prints a note when the import survives into a browser file; write the hashed URL into the HTML instead. An entry named like a member every object has (`constructor`, `__proto__`, `toString`) is refused. Linking the copies is opt-in; a static HTML file cannot read the map and keeps the stable names. When to use them, and the one case they do not cover (a tab opened before a deploy that loads a file afterwards): [caching](../guides/caching.md#content-hashed-browser-files). Without a `client/` entry the build writes nothing under `<assets>/assets/client` (it removes the directory it wrote earlier), and a Worker build with neither Admin nor browser entries removes `<assets>/_headers` when that file holds only rules `mantle bundle` writes and is not `public/`'s (copied, or the assets directory itself). The directory `<assets>/assets/client` belongs to the build: it is rewritten in place and, once the Worker that names the new copies is built, what this build did not write is removed (a failed Worker build removes nothing the previous Worker names; the previous build's directory is listed in `<outdir>/.mantle-client`, outside the uploaded assets), so a deleted entry or a previous hashed copy is not served again and a name both builds have never disappears while `wrangler dev` rebuilds, and, when the app has entries, `public/assets/client` is refused like `public/admin`. Two entries whose names differ only by extension or case are refused. The recorded directory is removed only when it is exactly this build's `<assets>/assets/client` (an unreadable record is ignored), so a changed `--assets` leaves the old directory behind. A `bun-*` target builds the same entries under their stable names only (the app's own server serves them from `dist/client`; no hashed copies, no map: they are Workers-only for now), besides Admin. The assets directory must not overlap the Worker directory, and neither the outdir nor the assets directory may be the working directory or contain the Worker entry. The built-in entry is not rebuilt while the installed `@aotter/mantle-admin` keeps its path and version and its direct dependencies and its `react`/`react-dom` peers keep theirs; an `admin.tsx` entry builds every time. The build needs no install scripts (`npm ci --ignore-scripts` works). A `package-lock.json` made on one OS can lack the native build binaries (rolldown, `@tailwindcss/oxide`, lightningcss) that npm installs per platform from `optionalDependencies`, so a lockfile made on macOS can fail the build on a Linux host; create the lockfile on the build platform or use pnpm. `wrangler dev` and `wrangler deploy` run that build command, so they need `node_modules`. The built output (`<outdir>/worker`, `<assets>`) never reads it, so a pipeline that deletes `node_modules` must run `wrangler deploy` first. On Bun, the app owns `Bun.serve`, its Database/SQL pool and scheduler; Bun runs the server as TypeScript, so for a `bun-*` target recorded in `.mantle-inputs.json`, `mantle bundle src/server.ts dist` skips the Worker bundle and builds only Admin, into `dist/client/admin`, and the browser entries (`dist/client/assets/client/<name>.js`; serve them with revalidation, as `bunAdminAssets` does for `/assets/client/`) (read with `bunAdminAssets("dist/client/admin")`, adapted for `adminShell` as in service composition). See [service composition](../cloudflare/service-entry.md).
