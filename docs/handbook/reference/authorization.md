# Authorization requirements

Views and Procedures accept:

```yaml
requires:
  auth:
    all:
      - ctx.user
      - ctx.admin
      - { ctx.auth.scope: "exports:read" }
```

| Predicate | Holds when |
| --- | --- |
| `ctx.user`, `ctx.auth` | Caller is a verified user |
| `ctx.admin` | Caller is in the admin layer |
| `{ ctx.auth.scope: "scope" }` | User scopes include that scope |

Selected REST, MCP and Admin boundaries accept an optional `authorize(target, caller)` callback. `Target`, exported by `@aotter/mantle/contracts`, contains `kind` (`view`, `procedure`, `schema` or `site`) and the target `name`; Admin generic entry routes and `siteRoutes()` (`settings`, `media`, `identity`) also supply `action` (`read`, `create`, `update` or `delete`). The callback runs after credentials and `requires` pass, before execution and row policy. A false result or rejected promise returns `AUTH_DENIED` (HTTP 403); a rejection with an `AUTH_DENIED` `ContractError` keeps its message (for example the role that may call the target), one with `status: 429` keeps its status and `retryAfter` ([limits and authorize](#limits-and-authorize)), and a synchronous exception is an internal error. MCP tool lists and Admin navigation metadata hide denied targets. Omitting the callback preserves existing behavior; direct generated typed functions do not invoke it.

An impersonated session exposes `caller.impersonatedBy`, the real actor’s subject, only on the original branded Caller; applications decide impersonation policy in `authorize(target, caller)` ([caller conditions](#caller-conditions)).

All predicates must hold. Anonymous/system callers satisfy none of these predicates. Without `requires`, the invocation is ungated, while Schema row policy still applies. A Caller from the application's own credential (`resolveCredential`, an API key or personal token) is the exception: generated REST, MCP and web surfaces admit it only to a target whose `requires` names a `ctx.auth.scope`, and refuse it elsewhere with `AUTH_DENIED`, ungated targets included. Role lists such as `{ ctx.admin: [editor] }` are refused: decide per-target roles in application code. Role names match `^[a-z][a-zA-Z0-9_-]{0,62}$`; an invalid name in a verified user's role fails identity resolution and names the role. Better Auth’s admin plugin `adminRoles` (trimmed, default `["admin"]`) and `adminUserIds` determine the admin layer; Mantle has no role setting of its own.

`requires` accepts only `auth`; a `requires.guard` fails validation with `INVALID_MANIFEST_ENVELOPE`. Implement custom checks in app-owned handlers before executing queries, or for every target at once in `authorize` ([caller conditions](#caller-conditions); why `requires` stays closed: [Core's boundary](../concepts/core-boundary.md)). Generated TypeScript does not validate arbitrary external input; selected boundaries validate inputs, and direct callers must do so themselves.

Predicate failure is `UNAUTHENTICATED` for a non-user or `AUTH_DENIED` for a user. Scope, TTL and publishing independently limit rows; see [authorization](../concepts/authorization.md).

## Caller conditions

"Not while impersonating", "only with a verified email" and "only after a recent sign-in" are facts of the identity
system, which Core cannot verify for a gateway caller, so `requires` stays closed (ADR-0002) and the Caller gains no
fields for them (ADR-lite #1937). The application decides them in the `authorize(target, caller)` it passes to `rest`,
`mcp`, `web` and `admin` (`Authorize` from `@aotter/mantle/contracts`; `true` allows).

- **What it receives.** The target's `kind` (`view`, `procedure`, `schema` or `site`), its `name` and, on Admin's
  generic entry routes and `siteRoutes()` (`settings`, `media`, `identity`), `action`. (Admin media routes send
  `{ kind: "site", name: "media", action }`, whereas MCP media tools send `{ kind: "procedure", name: "upload_media" | "find_media" }`, so policies that allow only reads or gate media by name should cover both.) On the Caller: `kind`, `subject`, `impersonatedBy` (the real actor, only on the
  original Caller of an impersonated session), `credential` and `credentialId` (for a session, the session id).
- **Where it runs.** On the selected REST, MCP, web and Admin boundaries, after credentials and `requires`, before any
  database handle. A generated function called directly (`run(db, caller, input)`, or a View or Procedure a handler
  calls through its `store`) does not run it: that is application code, trusted like the callback.
- **A refusal.** REST answers 403 `{ "error": { "code": "AUTH_DENIED", "message", "path" } }`; MCP answers the
  `tools/call` with HTTP 403 and the same `error`. A rejection with an `AUTH_DENIED` `ContractError` keeps its message,
  one with status 429 is answered 429 ([limits and authorize](#limits-and-authorize)); any other refusal reads
  `Target is not authorized.`
- **Cost.** For `tools/list`, MCP calls it once per tool to leave out what the caller may not call (unless
  `discovery: "all"`), so keep it cheap.
- **Site write responses.** Admin checks read permission before writing settings or media. With update or create
  permission alone, `PATCH /site-settings` returns `{ "ok": true }`, and `PATCH /media/{id}` and
  `POST /media/uploads/{groupId}/commit` return only the item ID (committing an already committed ID returns it).
- **Gateway callers** carry no identity record, whether `kind: "host"` (admin layer) or `kind: "user"` (member
  layer): gateway mode never resolves the application's own Caller. The host checks such conditions before it forwards.

### Limits and authorize

`authorize` may refuse a call with a limit: a rejection with a `ContractError` whose `status` is 429 keeps its code,
message, status and fields such as `retryAfter`, on REST, MCP, web and the Admin routes, exactly as the same error
thrown from a ref handler ([a handler answers 429](../guides/sql-patterns.md#per-caller-quotas-a-handler-answers-429)):

```ts
import { ContractError, type Authorize } from "@aotter/mantle/contracts";

const authorize: Authorize = async (target, caller) => {
  if (await overQuota(caller)) // the application's own counter
    throw new ContractError("RATE_LIMITED", "Too many requests.", target.kind + "/" + target.name, {
      status: 429,
      fields: { retryAfter: 60 },
    });
  return true;
};
```

- REST and web answer HTTP 429 with `{ "error": { "code", "message", "path", "retryAfter" } }`; MCP answers the
  `tools/call` with HTTP 429 and the same `error`, before the tool runs. No surface sets a `Retry-After` header.
- Lists never fail for it: MCP `tools/list` and Admin navigation metadata leave the target out, as for any refusal;
  Admin's bootstrap omits its first page of entries, and a View batch marks the View `{ "error": true }`. Admin asks some
  targets with a yes or no beside the route's own, so there a 429 counts as a refusal: when a translation's parent Schema's read gets
  429, listing the translation answers 403 and reading one entry answers 200 without `data`; a committed create, patch or publishing transition whose
  Schema read gets 429 still answers 200 with the entry's `id` and `version` and no `data`, as for a caller who may
  write but not read. An entry read is authorized once, by its route.
- Under [gateway mode](#gateway-mode) the host gets 429 with `{ "error": { "code", "message", "target" } }`, as for a
  handler's 429, and the access event records `outcome: "error"` with the code as `reason`. MCP `onObservation` gets no
  `request-refused` event for it.
- Two rejections pass as thrown: a `ContractError` with status 429, and one with code `AUTH_DENIED` (its own message;
  403 unless it states another status). Any other rejection, such as a `ContractError` with another code and another
  status or none, is 403 `AUTH_DENIED` "Target is not authorized.", and a synchronous throw is an internal error.
  Throw from an `async` callback, or return a rejected promise.

The callback also runs once per target when MCP lists tools or Admin builds its navigation, and cannot tell those from
a call: read the count there, and count requests (per client address or credential) in the application's route before
the generated surface.

## User fields

A user field is a value the identity provider verified on the user, such as `region`. It limits rows in two places only:

- A Schema `scope` applies to every SQL relation, Store, REST/MCP and native Admin access: `scope: "region IN auth.user('region')"`. See [Schema](schema.md#field-scope).
- A View or Procedure `restrict` applies to one target: `restrict: { orders: "region IN auth.user('region')" }`. Its terms may be joined by `OR` as well as `AND`, and an OR-clause may hold a boolean field as a bare `auth.user('allStores')` term ([every store](#every-store)); `scope` stays AND-only. See [View](view.md#restrict).

Values come from the verified Better Auth user record. Declare stored fields with `input: false` in `user.additionalFields`, or produce derived fields through `customSession`. Session, OAuth and service credentials read roles, bans and stored fields from the same current database user record; customSession-only fields are refused on OAuth/service paths with `AUTH_CONFIGURATION_ERROR`. `input: false` protects only public endpoints. Anyone permitted to update users can change row-access field values through the admin API; control that authority with Better Auth access control (`user:update`, and `user:set-role` for roles). Store `{ all: true }` in a `json` additional field. Pass the generated `userFields` constant as `resolveCaller(request, auth, { fields: userFields })`.

SQL cannot reference caller values: `auth.user()` fails with `USER_REF_SCOPE_ONLY`, and `auth.hasRole()` / `auth.role()` with `AUTH_ROLE_REMOVED`. Put the term in a `scope` or `restrict` instead; memberships and roles reach them as user fields, never as reads of an auth plugin's tables ([organization members](#organization-members-and-invitations)). Names are literals; Better Auth core fields and names beginning `mantle` are reserved.

Values come from the original frozen Caller, which holds identity in a private WeakMap. Anonymous and copied/unbranded callers have no roles or user fields. Values are validated and frozen: finite numbers, integers when the field scopes an `integer` column; `true` or `false` for a field a bare restrict term reads; strings of 1–256 UTF-8 bytes without NUL or lone surrogates; scalar arrays of at most 64 items with duplicates removed, only for multi-valued fields. `{ all: true }` is the typed "every value" state of one field, refused for `boolean` and `object` fields; storing it requires a Better Auth additional field of type `json`. Unknown user fields are discarded. A missing or empty value is refused before SQL runs (`UNAUTHENTICATED` for anonymous callers, otherwise `AUTH_DENIED`); it never matches every row. Inside a restrict OR-clause it instead matches no row for that term, so the clause's other terms decide ([creator or organization owner](#creator-or-organization-owner)); a host caller's field that the host did not forward at all is still refused there (`HOST_CONTRACT`, 412), and only a forwarded empty array matches no row. Never mint verified users from request data. Resolve credentials before constructing an identity, and pass the original Caller to generated operations.

### Creator or organization owner

Membership and roles reach row policy as user fields the application maintains; Mantle reads no auth plugin's tables. For "a document is visible to its creator or to an owner of its organization", keep an `ownerOrgIds` field beside the organizations a user belongs to, and OR the two terms:

```yaml
kind: Schema
metadata: { name: documents }
spec:
  title: Documents
  lifecycle: operational
  indexes: [[title, id]]
  schema:
    type: object
    required: [org, title]
    properties: { org: { type: string }, title: { type: string } }
---
kind: View
metadata: { name: my-docs }
spec:
  surface: public
  restrict: { documents: "author_id = auth.uid() OR org IN auth.user('ownerOrgIds')" }
  sql: SELECT id, title, org FROM documents ORDER BY title, id
```

```ts
// auth.ts: a derived field, recomputed on each session read (or a stored additionalFields entry with input: false)
customSession(async ({ user, session }) => ({
  user: { ...user, ownerOrgIds: await ownedOrganizations(user.id) },
  session,
}));
// A handler (or server code) creates a document through the Store, which stamps author_id from the caller.
await store(db, caller).collection("documents").insert({ org, title });
```

- `ownedOrganizations` is the application's own query, for example over the organization plugin's member rows with role `owner`. Which organization a caller may create a document in is the application's check before the insert; a Schema without a field scope does not check `org`.
- Insert through the Store, not an `INSERT` Procedure carrying this `restrict`: on a Schema without a field scope such a Procedure is refused at generation (`USER_FIELD_POSITION`), and with one (`scope: "org IN auth.user('orgIds')"`, which also makes the Store refuse an `org` outside the caller's organizations) it runs only for system callers.
- A creator with an empty `ownerOrgIds` still sees their documents, and so does one whose session has no `ownerOrgIds` at all; a caller who is neither sees none. Under [gateway mode](#gateway-mode) the host forwards `ownerOrgIds: []` for a user who owns nothing: a host that does not forward the field is refused with `HOST_CONTRACT` (412). `{ all: true }` for `ownerOrgIds` is refused with `AUTH_DENIED`: it never lifts a restrict term.
- Put the same `restrict` on the update and delete Procedures: their `UPDATE`/`DELETE` then change only rows the caller may see, and `org` and `author_id` can never be `SET` through them.
- A paged View needs an index on its ordered columns (`[title, id]` here): an OR fixes no index prefix ([index prefixes](schema.md#index-prefixes-for-paged-views)).
- The example is the `documents` part of the SDK's user-fields test application, run on all four targets.

### Every store

For "a quotation is visible to a member of its store, or to a caller allowed every store", keep a `stores` field and a boolean `allStores` field, and OR them. `{ all: true }` for `stores` would not do it: it never lifts a restrict term.

```yaml
kind: Schema
metadata: { name: quotations }
spec:
  title: Quotations
  lifecycle: operational
  indexes: [[title, id]]
  schema:
    type: object
    required: [store, title]
    properties: { store: { type: string }, title: { type: string } }
---
kind: View
metadata: { name: store-quotes }
spec:
  surface: public
  restrict: { quotations: "store IN auth.user('stores') OR auth.user('allStores')" }
  sql: SELECT id, title, store FROM quotations ORDER BY title, id
```

- `allStores` is typed `boolean` in `access.userFields`; the application sets it, like `stores`, from its own records (for example `true` for an organization owner): a Better Auth `additionalFields` entry `{ type: "boolean", input: false }`, or a value `customSession` derives. A string `"true"` or an array is refused when the identity is built (`USER_FIELD_INVALID`, 400).
- A caller with `allStores: true` sees every quotation, even with no `stores`; with `false`, or without the field, it sees its stores' quotations. Under [gateway mode](#gateway-mode) the host forwards both fields: `allStores: false` for callers without it, and `stores: []` for callers with no store. A field the host does not forward is `HOST_CONTRACT` (412).
- `{ all: true }` for `stores` is refused with `AUTH_DENIED`; for `allStores` it is refused when the identity is built
  (`USER_FIELD_INVALID`, 400, or `HOST_CONTRACT`, 412, for a host).
- Put the same `restrict` on the update and delete Procedures. `store` can never be `SET` through them, and an `INSERT` Procedure follows the [rule above](#creator-or-organization-owner).
- `auth.user('allStores')` alone is refused at generation: deciding whether a caller may use a target at all belongs in `authorize(target, caller)`.
- The example is the SDK's every-store test application (an extension of the user-fields one), run on all four targets.

### Declared user fields

A field that no `scope` or `restrict` names, such as one only `authorize(target, caller)` reads, is declared with a
`UserField` manifest, one field per document, named by `metadata.name`:

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: UserField
metadata: { name: duties }
spec:
  type: string
  multiple: true
  enum: [orders, refund_request]
  description: What the caller handles
```

```ts
const authorize: Authorize = (target, caller) => {
  if (target.name !== "refunds") return true;
  // `fields` is on user and host callers; anonymous and system callers carry none.
  const duties = "fields" in caller ? caller.fields?.duties : undefined;
  return Array.isArray(duties) && duties.includes("refund_request");
};
```

What `caller.fields.<name>` holds is the shared `UserValue` union, not a per-field type, so check its shape before
using it:

- a `multiple` scalar field: an array of its values, or a single value when the source supplied one (a scalar is accepted for
  a `multiple` field and kept as given), or `{ all: true }` when the source stores that (a Better Auth `json` field or a
  host's `user`);
- a single-valued `string`, `integer` or `number` field: one value, or `{ all: true }` as above;
- a `boolean` field: `true` or `false` only; `{ all: true }` is refused when the identity is built;
- an `object` field: an array of records as shown below;
- a field the source does not supply: absent.

- A scalar field's `type` is `string`, `integer`, `number` or `boolean`. `multiple` (default `false`) makes the value an array of at
  most 64 values. A `boolean` is never `multiple` and has no `enum`.
- `enum` is optional; its values are distinct and of the field's type (integers for `integer`, strings of 1–256 UTF-8
  bytes). Without one, a string or numeric field warns `USER_FIELD_VALUES_UNENUMERATED`, as for an inferred field.
- `description` is a string or locale map. It is listed by `describe` only: it is not part of `targetHash` or of
  generated code.
- The name follows the field name rules above: Better Auth core fields and names beginning `mantle` are refused.
- Values come from the same places as any field (an `additionalFields` entry with `input: false`, `customSession`, or a
  host's `user`) and are validated at run time when the identity is built: integers for `integer`, `true` or `false`
  for `boolean`, an array only when `multiple`, values inside the enum. A wrong value is `USER_FIELD_INVALID` (400),
  or `HOST_CONTRACT` (412) for a host caller.
- The field is part of `access.userFields` and of the generated `userFields` constant. Generated boundaries pass it to
  `hostCaller` for gateway callers; for the application's own sessions, pass the constant as
  `resolveCaller(request, auth, { fields: userFields })`, as for any field. A field not in `fields` is discarded.
- A declaration that adds a field, or changes the merged definition of one (adds an enum, for example), changes every
  `targetHash`, as a new inferred field does; one that matches what a scope or restrict already infers changes none.
- **Merging with uses.** A field may be declared and also named by a `scope` or `restrict`. The declaration must then
  state what its uses infer: the same type, and `multiple: true` for a field an `IN auth.user()` term reads (`false`
  for a bare boolean term); when both the declaration and a compared column have an `enum`, they are the same set.
  Otherwise generation fails with `USER_FIELD_CONFLICT`, naming both. A declared `integer` needs integer columns; an
  `integer` column narrows a declared `number` to integers, as it narrows any field, and its `enum` must then hold
  integers. The inferred definition is kept, so a declaration without an `enum` takes the column's, and one with the
  same enum in another order changes nothing.
- `mantle describe` lists every field under `access`, declared or inferred, with `type` (`number` with `integer: true`
  for an integer), `multiple`, `enum` and, for a declaration, `description`, so a host can offer the values to choose
  from.

Row isolation belongs in `scope` and `restrict`. An `authorize` check on a declared field decides whether a caller may
use a target, never which rows it sees.

#### Keeping related values together

If a caller reviews orders in one unit and submits them in another, test the unit and duty on **the same record**.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: UserField
metadata: { name: assignments }
spec:
  type: object
  multiple: true
  properties:
    unit: { type: string }
    duty: { type: string }
    level: { type: integer }
    active: { type: boolean }
```

```ts
const assignments = "fields" in caller ? caller.fields?.assignments : undefined;
const canReview = Array.isArray(assignments) && assignments.some(
  a => a.unit === unit && a.duty === "review" && a.level >= 2 && a.active === true,
);
```

Declare 1–8 required properties. Each name matches `^[a-z][a-zA-Z0-9_]{0,62}$` and each definition contains only
`type`, a scalar type from above. Supply an array of up to 64 plain records, each with exactly these keys.
The caller boundary validates the scalar values and freezes a copy, preserving order and duplicates. It rejects
single records, `{ all: true }`, null items or properties and nested values. A top-level `null` leaves the field
absent, as for scalar fields. Existing users can sign in before a new column is populated. Only application code
interprets these records. A
`scope` or `restrict` using this field fails generation with `USER_FIELD_CONFLICT`.

Upgrade the runtime before using this declaration. Generated `userFields` and `describe` report `type: record`,
`multiple: true` and `properties`, with `integer` represented as `{ type: "number", integer: true }`.
Changing a property changes every target pin.

### Organization members and invitations

View SQL reads declared Schemas only, never an auth plugin's tables: those tables belong to one plugin, and an
application behind a gateway has none (ADR-0046). Memberships and roles reach row policy as verified user fields the
application maintains, such as `orgIds`. An application that needs a listing with paging, `describe`, REST and MCP
keeps its own declared Schema scoped by that field (`scope: "orgId IN auth.user('orgIds')"`). Keeping the field and
any such Schema current is the application's job, and it must cover every way a membership can end in its identity
system: not every such change necessarily fires a plugin hook.

What Core does with the field:

- `resolveCaller(request, auth, { fields: userFields })` reads it from the current user record on every request, for
  session, OAuth and the application's own credentials alike, so a changed value applies from the next request.
- A missing or empty value is refused before SQL runs: `AUTH_DENIED` (403), `UNAUTHENTICATED` for an anonymous caller.
- A multi-valued field accepts at most 64 values; more fail building the Caller with `USER_FIELD_INVALID` (400).

## Gateway mode

Selected `rest`, `mcp`, `admin` and `web` boundaries accept `gateway: { tenant: "example" }`. Forward the execution context: `api(request, env, ctx)` from `fetch(request, env, ctx)`. Set gateway mode on every boundary of the application, including web output (`web.fetch(request, env, ctx)` and `web.head(request, env, ctx)`). Only `ctx.props.mantle` supplies identity; absent props are anonymous. Application cookies and bearer tokens are ignored, and the application's auth instance is never loaded. Present `props.mantle` prevents falling back to application credentials. `props.mantle` on an entry without gateway mode fails with `HOST_CONTRACT` (412); the string-returning `web.head` throws this contract error. `web.head(request, env, ctx, { row })` formats the row the application already read: it reads no View and makes no caller or gateway decision, so it does not refuse.

`props.mantleErasure` is the separate [host erasure contract](../guides/account-erasure.md#host-erasure-contract): only the generated erasure route answers it, and every other gateway entry, or one sent with `props.mantle`, refuses it with 412 `HOST_CONTRACT`.

When the gateway handles MCP OAuth discovery, pass `resourceMetadata: false` alongside `gateway` in `mcp({ db, gateway, resourceMetadata: false })`. Core still rejects unauthorized requests. The gateway supplies the client-facing `WWW-Authenticate` challenge. Setting `gateway` alone keeps [the default challenge](surface.md#mcp-catalogue-and-callbacks).

The v1 props contain `v: 1`, the configured `tenant`, `layer` (`admin` or `member`), `user` (`id`, optional `role` and declared user fields), `authenticatedAs` (`snapshot` or `fresh`), `credential` (`session` or `oauth`) and `requestId`. `target` and `targetHash` are required for admin callers and optional for members. Any other top-level key is refused with 412 `HOST_CONTRACT`: an identifier of at most 32 characters (`/^[A-Za-z_][A-Za-z0-9_]{0,31}$/`) is named (message `Unknown key '<key>'.` and `field`); any other key gets the generic "Malformed host contract or tenant mismatch." and no `field`. `hostCaller(props, { tenant, fields })` from `@aotter/mantle/host-caller` validates and brands this shape. Generated boundaries (`generated/rest.ts`, `generated/mcp.ts` — including custom tools passed via `extraTools` — `generated/web.ts`, and `generated/admin-bindings.ts`) supply inferred and [declared](#declared-user-fields) field types automatically (passing `{}` when none are declared). Custom routes outside those boundaries can resolve the branded caller identity with `gatewayCaller(ctx, gateway)` from `generated/generated.ts` (which wires `userFields` automatically; the custom route itself still owns any target or pin check it needs). Manually composed boundaries may pass `fields` or pass `accessTargets: () => import("./access-targets.js")` (which exports both `targets` and `userFields`); omitting `fields` on a boundary that serves a scoped target fails with 412 `HOST_CONTRACT` naming the omitted `fields` option. For `generated/mcp.ts`, `extraTools` on the admin surface in gateway mode require a matching pin in `accessTargets` (declare them as manifest Procedures when they need admin pins). Tests call `hostCaller(props, { tenant, fields })` with the same JSON.

Admin-layer callers have kind `host`, subject `host:<id>` and the admin layer. Member-layer callers have kind `user`, subject `<id>` and no admin privilege, regardless of role names. Both retain ordinary scope checks and expose freshness, credential and request id to application code. Admin-layer callers see drafts; member management refuses host-built callers with 403 because gateway-mode applications load no Better Auth instance. Copies lose identity authority.

Snapshots may read only: SQL writes, Store/Admin mutations, publishing transitions and ref handlers fail before execution with `STALE_CALLER` (403). Boundary read classification comes from describe’s generated `_meta.readOnly`; generated SQL and Store writes retain their own freshness checks. Session writes keep origin checks. Both layers receive `{ error: { code, field?, target? } }`: 412 for invalid contracts, tenant mismatches or missing/empty required fields (naming the field; inside a restrict OR-clause only a field the host did not forward, since a forwarded `[]` there matches no row), 403 for denials, and 400 for malformed bodies; never 401. MCP tool failures use the SDK error result with the same error fields.

Pins use [describe](describe.md)'s `_meta.id`: `rest:<METHOD> <path>`, `admin:<METHOD> <path template>`, or the View/Procedure target for MCP and web. The route checks `target` and the generated target hash before execution: mismatches return 412 `TARGET_MISMATCH` or `TARGET_HASH_MISMATCH`. The generated `access-targets.ts` map loads only for gateway requests. Manually composed boundaries can supply an `accessTargets` loader returning the same metadata.

A gateway computes the pin from the request with [`matchTarget(describe, request)`](describe.md#matching-a-request-to-its-target), which applies the routers' own path normalisation, `HEAD` handling, Admin mount and precedence to the saved `mantle describe` JSON. Upgrade it together with Core: an older matcher maps `HEAD` on a GET Trigger's path to that target, which Core answers 405. It returns the target's `_meta`, including `targetHash` and the `readOnly` flag that the freshness rule reads, or `null` when the application serves no such route or tool.

MCP host callers forward one message per request, in either protocol era: the connect step pinned to a mounted tool (`initialize` in the 2025 form, `server/discover` on 2026-07-28) or `tools/call` of their pinned tool. Batches stay refused, and `tools/list`, `resources/*` and notifications return 403 because the host provides its catalogue. See [Forwarding MCP requests](#forwarding-mcp-requests).

### Forwarding MCP requests

Core serves both MCP protocol eras, so a host may forward either form, and the 2025 form a host forwards today keeps
working. A forwarded MCP request is one JSON-RPC message, not a batch, and needs no `initialize` before it and no
session: send `tools/call` directly. The host rule (one message; the connect step or a call of the pinned tool) applies
to both forms alike.

2025 form: plain JSON-RPC, no `_meta` envelope; `MCP-Protocol-Version` (a 2025 revision) may be sent.

```http
POST /mcp/admin HTTP/1.1
Content-Type: application/json
Accept: application/json, text/event-stream

{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"approve_request","arguments":{"id":"r1"}}}
```

2026-07-28 form: `params._meta` carries `io.modelcontextprotocol/protocolVersion` (`"2026-07-28"`),
`io.modelcontextprotocol/clientCapabilities` (the capabilities the host declares; include
`extensions["io.modelcontextprotocol/ui"].mimeTypes: ["text/html;profile=mcp-app"]` for MCP App metadata) and,
optionally, `io.modelcontextprotocol/clientInfo`, with headers that state the same: `MCP-Protocol-Version`,
`Mcp-Method` and, for `tools/call`, `Mcp-Name` (the tool name). `server/discover` describes the server.

```http
POST /mcp/admin HTTP/1.1
Content-Type: application/json
Accept: application/json, text/event-stream
MCP-Protocol-Version: 2026-07-28
Mcp-Method: tools/call
Mcp-Name: approve_request

{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"approve_request","arguments":{"id":"r1"},
 "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

`ctx.props.mantle` is the same for both. In the 2025 form a result is answered as an SSE stream; in the 2026-07-28
form as JSON, or as an SSE stream once the call sends progress, and it carries `resultType: "complete"` and
`_meta["io.modelcontextprotocol/serverInfo"]`. A tool whose output is not an object sends its data as
`structuredContent` only in the 2026-07-28 form; the 2025 form gets its JSON text block alone. A `tools/call` of an
App-only tool (`_meta.ui.visibility` without `"model"`), such as an MCP App's own call the host forwards, runs in
either form (with the `clientCapabilities: {}` above, or none): visibility hides a tool only from `tools/list`, and
the tool's own authorization decides the call. Declare the `io.modelcontextprotocol/ui` extension when the result should carry App metadata. A
call whose host request ends before the tool settles records `outcome: "error"` with reason `REQUEST_CANCELLED` in
its access event at that moment, also on Workers; a tool that ignores the signal and finishes later does not change
it.

Each boundary accepts `onAccess(event)`. Every forwarded request, including malformed contracts and denied requests in either layer, produces one event after its decision. Responses never await the hook; listener failures are swallowed and logged once per listener. Ordinary applications do not invoke it. The event is:

```ts
{ v: 1, requestId, target, targetHash,
  caller: { kind, subject, layer },
  outcome: "allow" | "deny" | "error", reason?, field? }
```

`reason` is the error code. The event carried `dryRun` before #2101; it no longer does.

### Previewing access without a request

v1 has no dry run. `dryRun` was removed from the props by an amendment to ADR-0046 (#2101) without a `v` bump, since no
host sent it: a host that still sends it, `true` or `false`, gets 412 `HOST_CONTRACT` with `field: "dryRun"`, and
props without it are answered as before. A host that previews access ("who gains or loses which targets") computes the
preview from the plan before anything is called: [`mantle describe`](describe.md) (`describeApp(plan)`) lists every
target with its `targetHash`, surfaces, `readOnly` flag, scope and `restrict` terms, and the diff between two plans
marks what widened. A host that needs "would this one call be allowed" for a concrete call files an
Extension point request ([what Core does, and what it does not](../concepts/core-boundary.md)): it is the first consumer, and its
need decides the design.
