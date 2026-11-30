# ADR-0046: Roles and user fields in SQL scope

**Status:** Accepted for 0.2.0 (2026-10-14, issue #1492), amended the same day by the section "Amendment: enforcement only", which takes precedence over the sections it names; §4 Paging amended 2026-10-15 (#1644); OR between `restrict` terms added 2026-11-21 (#2105), its diff direction amended the same day (#2128); an `authorize` rejection with status 429 keeps it (#2126, 2026-11-21); `dryRun` leaves host contract v1 (#2101, 2026-11-21), which supersedes "Dry runs" and the dry-run parts of "Host contract v1" and "`onAccess(event)` hook"; GET View Triggers get `rest:GET` targets and `matchTarget` HEAD is limited to built-in View routes (#2174, 2026-11-27, ADR-0047), whose fingerprints and `targetHash` formula v2 were withdrawn before release (2026-11-30, #2185); a gateway's opt-in `allValues: "lift-restrict"` lets a host caller's `{ all: true }` satisfy `restrict` field terms (#2188, 2026-11-30), which amends "`restrict` on Views and Procedures" and the "Safety", "Caller values in a clause" and "Bind capability" items of the #2105 amendment.

**Date:** 2026-10-13

**Amends:** ADR-0002 (closed value references: `auth.hasRole(name)` and
`auth.user(field)` join `auth.uid()`; `auth.role()` is removed), ADR-0030 and ADR-0034
(a Schema `scope` may bind a user field as well as the caller's id), and ADR-0032
decision 8 (a caller carries roles and user fields, and a host may supply the caller).

## Context

#1492 keeps a generic authorization mechanism in Mantle and leaves the management of
people, groups and attributes to whoever runs the application. Mantle's identity layer
is Better Auth, so the mechanism uses Better Auth's own vocabulary:
- **Roles.** The admin plugin stores `user.role`. A user may hold several roles, stored
  comma-separated, and checks ask whether the user *has* a role or permission.
- **User data.** Applications add `user.additionalFields` (typed, with `input: false` for
  fields users must not write) or derive fields per session with `customSession`.
  Applications read them as `session.user.<field>`.
- **Anything richer** (groups, delegated administration, attribute mapping) is built as
  an application plugin with its own schema and hooks. Better Auth does not ship it.

Two names that agents already know shaped the SQL surface:
- Supabase's `auth.role()` returns a database role (`authenticated`, `anon`) and is
  deprecated there. A set-valued `auth.role()` in Mantle would be misread.
- `hasRole` is the predicate Spring Security, Quarkus and Better Auth checks use.

Mantle needs one rule shape that works in three places:
1. An author writes an ordinary, testable rule: "sales admins see the orders of their
   regions; administrators see all orders".
2. A self-hosted application fills roles and fields with Better Auth.
3. A managed host or gateway authenticates its own people in front of the application and
   supplies the same user shape. The application never learns how the host computed
   it.

## Amendment: enforcement only (2026-10-14)

**Principle.** Mantle enforces row access and verifies forwarded calls. It does not decide which values a caller holds.
- Deciding values belongs to the identity system or gateway in front of the application.
- *Roles decide what a caller may call; caller values decide which rows it sees.* Each Schema has exactly one row template, so nothing merges and a role never widens rows.
- A gateway built on Mantle itself must be able to implement its decisions with Mantle's own primitives.

This amendment takes precedence over the sections listed under "Superseded".

### Caller values
- A caller carries `roles` and `fields`. `roles` is Better Auth's `user.role`, split exactly as Better Auth splits it. Role names may contain `-`, and a malformed role string fails fast, naming the role.
- A field value is one of:
  - a string;
  - a number;
  - an array of strings or numbers;
  - the typed state `{ all: true }`, which is never a magic string.
- Values are validated (§2), branded and deep-frozen. Anonymous callers carry none.
- Each field's type, enum and arity come from the columns it is compared with. Two uses that disagree fail with `USER_FIELD_CONFLICT`.

### Schema `scope`: one row template
A Schema's `scope` is one predicate string with a fixed grammar. Conditions are joined with AND only:

```
predicate := term [AND term ...]
term      := <column> = auth.uid()
           | <column> IN auth.user('<field>')
```

```yaml
scope: "region IN auth.user('region') AND store IN auth.user('stores')"
```

- **Enforcement.** The scope applies to every read and write of the Schema, at all the positions listed in §4: Views, joins, subqueries, CTEs, the Store, the Admin generic routes and export, paging, translation parents, and UPDATE/DELETE.
- **Writes.** Inserts must fall inside the caller's set. Scoped columns are never SET. Uniqueness is partitioned by the scoped columns. A row outside the set behaves as missing.
- **Per term:**
  - an array lowers to `IN`;
  - `{ all: true }` drops that term only, so the other terms still apply;
  - a missing or empty value means no row. The kernel refuses this before any SQL runs, and correctness never relies on NULL semantics.
- **`= auth.uid()` columns are stamped by the system.** They are filled from the caller and never writable.
- **References.** A Schema whose `x-mantle-ref` points to a scoped Schema must carry that Schema's scope terms. Otherwise generate fails and names the missing term.
- **No roles in row rules.** The role escape (`auth.hasRole(...) OR …`) is withdrawn.

### `restrict` on Views and Procedures
```yaml
restrict: { orders: "owner = auth.uid()" }
```
- The grammar is the same, but only value terms are allowed, keyed by a Schema that the target's SQL reads. An unknown key fails generate.
- The effective rule is `scope AND restrict`, so `restrict` never widens.
- `{ all: true }` drops scope terms only. It never drops a `restrict` term. *(Amended 2026-11-30, #2188: a gateway's opt-in `allValues: "lift-restrict"` lets a host caller's `{ all: true }` satisfy a restrict's `IN auth.user` terms on that field; see the amendment below.)*

### SQL
`auth.user()` and `auth.hasRole()` are refused in View and Procedure SQL with `USER_REF_SCOPE_ONLY`, whose message points to `restrict`. `auth.role()` stays removed.

### Calls
- Better Auth `adminRoles` decides the admin layer, and `requires: ctx.admin` means any admin.
- Per-target permission goes through one optional seam, `authorize(target, caller) => boolean | Promise<boolean>`.
  - Mantle calls it after its own gates and before any SQL, on every surface: REST, MCP (including tool listing), web and the Admin generic routes.
  - When it returns false, the call fails with 403.
  - *Amended 2026-11-21 (#2126): a limit is not a denial.* A rejection with a `ContractError` whose `status` is 429 keeps its code, message, status and fields (`retryAfter`) on every surface, as the same error thrown from a ref handler does; an `AUTH_DENIED` `ContractError` keeps its message as before, and any other rejection is still 403 `AUTH_DENIED` "Target is not authorized.", so an unexpected error reveals nothing. A synchronous throw stays an internal error. A list that asks per target (MCP `tools/list`, Admin navigation metadata) hides a target refused with 429 like any refused one and never fails for it; Admin's bootstrap leaves out its first page of entries and a View batch marks that View `{ error: true }`. Admin's yes-or-no checks beside a route's own target (a translation's parent Schema; the Schema read that decides whether a committed write's response shows `data`) treat a 429 as a refusal, so a committed write is never reported as failed; an entry read is asked once, by its route. In gateway mode the access event records `outcome: "error"` with the error's code as `reason` (a denial is 401/403 only), and the host envelope carries the code, message and target, as for a handler's 429. MCP `onObservation` gets no `request-refused` event for it: that event is a 401/403 credential or Origin refusal.

### Generate warnings
- An admin-surface target reads a scoped Schema (admins without values see nothing).
- A View joins Schemas scoped by different fields (rows outside either set are dropped).

### Gateways
- **Gateway mode.** Selected REST, MCP, Admin and web boundaries accept `gateway: { tenant }` and receive the execution context as their third argument. The caller comes only from `ctx.props.mantle`; absent props mean anonymous. Set gateway mode on every boundary of an application. Application cookies, sessions and bearer tokens are ignored, without loading the application's auth instance; present `props.mantle` prevents falling back to application credentials.
- **Host contract v1.** `hostCaller(props, { tenant, fields })` accepts `{ v: 1, tenant, layer: "admin" | "member", user: { id, role?, ...fields }, authenticatedAs: "snapshot" | "fresh", credential: "session" | "oauth", requestId }`. `target` and `targetHash` are required for the admin layer, optional for members, and enforced whenever supplied. ~~`dryRun` is an optional boolean.~~ *(Superseded 2026-11-21, #2101: see "Amendment: `dryRun` leaves host contract v1" below.)* Validate the entire shape and require an exact configured tenant match; malformed/version/tenant failures are `HOST_CONTRACT` (412). Roles and fields use ordinary caller validation, including arity and `{ all: true }`, and retain authority only on the original branded, frozen caller.
- **Layers and subjects.** The admin layer produces `kind: "host"`, subject `'host:' + user.id`, and passes `ctx.admin`. The member layer produces `kind: "user"` and the unprefixed subject `user.id`; its roles never grant the admin layer. User subjects cannot start with `host:` or `system:` (case-insensitive). Scope applies throughout, including Admin drafts. Member management refuses host-built callers with 403.
- **Freshness.** Callers expose `authenticatedAs`, `credential` and `requestId`. A snapshot may read; any SQL write, Store/Admin mutation, publishing transition, member mutation or ref handler is refused before execution with `STALE_CALLER` (403). Statement kinds determine whether SQL Procedures write. Session writes retain origin checks according to `credential`.
- **Errors (amended #2050, 2026-11-17).** Both host-built layers receive JSON `{ error: { code, message?, field?, target? } }`: a 4xx `ContractError` retains its caller-facing message; 5xx and internal failures omit it. This additive response field does not change the closed v1 input props; the response fixture is updated with this amendment. Contract failures are 412, denials (including `authorize` and stale callers) are 403 (an `authorize` rejection with status 429 is answered 429, #2126), and malformed bodies are 400. Host callers never receive 401. MCP tool failures use the SDK error result with the same error fields. A needed missing or empty field fails before SQL with `HOST_CONTRACT` (412), naming the field.
- **Tripwire.** Present execution props outside gateway mode is `HOST_CONTRACT` (412); an entry never silently ignores or honors it.
- **Testing.** Tests call `hostCaller(props, { tenant, fields })` with the same props JSON.
- **Target pinning.** Every boundary checks its describe `_meta.id`: REST route ids, Admin route templates, and View/Procedure ids for MCP and web. A wrong target fails with `TARGET_MISMATCH` (412); a stale hash fails with `TARGET_HASH_MISMATCH` (412). Generation computes a target-id → hash map with `targetHash`; gateway requests alone load its module. MCP host callers may initialize and call the pinned tool; batches are refused and `tools/list` is `AUTH_DENIED` (403), since the host answers it.
- **Dry runs.** *Superseded 2026-11-21 (#2101): removed; see "Amendment: `dryRun` leaves host contract v1" below.* ~~`dryRun: true` performs pinning, hash, input validation, generated caller checks, authorization and freshness without SQL or side effects. It returns 200 `{ dryRun: true, event }`; MCP carries this result in the SDK tool response. Ref handlers, custom guards, uploads and opaque work fail with `DRY_RUN_UNSUPPORTED` (412).~~
- **`onAccess(event)` hook.** REST, MCP, Admin and web accept an optional observer for every forwarded caller, both layers, on every outcome including contract errors. It runs after the decision, is never awaited, and logs listener failures once without affecting the response. Non-gateway applications never invoke it. The v1 event is `{ v: 1, requestId, target, targetHash, caller: { kind, subject, layer }, outcome: "allow" | "deny" | "error", reason?, field? }`. Reasons match error codes. *(Amended 2026-11-21, #2101: the event no longer carries `dryRun`, and no answer returns the event.)*
- **Amendment: `dryRun` leaves host contract v1 (2026-11-21, #2101).** Host contract v1 had a `dryRun` key that no host
  used; it is removed, and #2099 (the MCP dry-run result of a SQL Procedure did not match the tool's `outputSchema`)
  goes with it.
  - **Version rule.** `v` stays `1`. A `v: 1` host that never sent `dryRun` is unaffected: the same props are accepted
    and answered as before. A host that sends `dryRun`, with any value (`true` and `false` alike), gets 412
    `HOST_CONTRACT`: `hostCaller` refuses unknown top-level keys, and `dryRun` is now one. The refusal names the key
    (message `Unknown key 'dryRun'.`, `field: "dryRun"`), as it now does for any unknown key that is an identifier of
    at most 32 characters (`/^[A-Za-z_][A-Za-z0-9_]{0,31}$/`); any other unknown key is refused with the generic
    "Malformed host contract or tenant mismatch." and no `field`, so a key is never echoed unbounded into the response
    or the access event. This check runs after the shape, version and tenant checks; a `v` other than `1` is still
    refused as malformed first. `false` is refused too: accepting it
    would keep a key in the contract that means nothing.
  - **Why no `v` bump.** The evolution rule ("input props evolve only by bumping `v`, never by adding an optional key")
    keeps a host from sending a key that a Core refuses without the version telling it so. Removing a key that no host
    sends leaves no such host: before this amendment the maintainer checked that the hosting service sends no
    `dryRun`. A bump would instead make every v1 host change its props for nothing. The host-contract fixture changes
    with this amendment, as it did for #2050.
  - **Removed with it.** Each item is a Migration line of the removing PR:
    - the dry-run answers: `{ dryRun: true, event }` on REST and web, the same as MCP `structuredContent`;
    - the `DRY_RUN_UNSUPPORTED` code (412);
    - `HostProps.dryRun` (`@aotter/mantle/host-caller`) and `Caller.dryRun` (`@aotter/mantle/contracts`);
    - the access event's `dryRun` field (`AccessEvent.dryRun`; it is always absent now: a listener that read it as a
      boolean reads `undefined`, which was `false` for every host);
    - the generated gateway metadata that only decided dry runs: `AccessTarget.opaque` and `AccessTarget.variants`
      (`@aotter/mantle/contracts`; generated `access-targets.ts` carries `targetHash` only);
    - `Route.variant` and `Route.prepare` of `nativeRest` (`@aotter/mantle/rest`);
    - `Pipeline.dryRun`, `dryRunResult()` and `dryRunResponse()` on the pipeline a `Send` receives
      (`@aotter/mantle/rest`);
    - Admin's `Route.prepare` (`@aotter/mantle-admin/server`);
    - `callToolLazy`'s positional `dryRun` parameter (`@aotter/mantle/mcp`): `call` moves from the seventh argument to
      the sixth, so an untyped caller that passed `undefined, call` drops the `undefined`.
  - **What a host uses instead.** An access preview ("who gains or loses which targets") is computed from the plan
    and `mantle describe` (`describeApp`: targets, target hashes, scope and `restrict` terms, and the diff between two
    plans) before anything is called; it sends no request. A host that needs "would this one call be allowed" is the
    first consumer of such a feature and files an Extension point request; its need decides the design.
- **`describeApp(plan)`** is computable before deploy. It lists:
  - the targets: id, `targetHash`, surface and input schema;
  - each Schema's scope terms and each target's `restrict` terms, with field types and enums;
  - a diff of scope and `restrict` terms between two plans, so that widening is visible.
- **Amendment: GET View Triggers (2026-11-27, #2174, [ADR-0047](0047-get-view-triggers-and-fingerprints.md); fingerprints withdrawn 2026-11-30, #2185).** A GET View Trigger adds a `rest:GET <template>` target whose variant is the View, and is listed in the View's `triggers`; `targetHash` keeps its 0.2.2 formula, so adding one changes the View's pin as an http Trigger changes its Procedure's. `matchTarget` treats `HEAD` as a View read only for the built-in `rest:GET /api/views/<x>` id; a GET View Trigger answers GET only (405 on HEAD), and an older matcher over-approximates HEAD there, which Core refuses (fail-closed). REST precedence below is unchanged and also orders GET View Triggers.
- **`matchTarget(describe, request)`** (#1617), exported beside `describeApp`, resolves a REST or Admin method and path, or an MCP tool name, to the target `_meta` the generated routers select, or `null`, from describe JSON alone. It shares the routers' pattern grammar, canonical path (per-segment decode and re-encode), `HEAD` handling (a public View's `GET` only), Admin mount and precedence; a conformance test over the example apps keeps the matcher and routers equal.
- **Amendment: `matchVariant(describe, request)` (2026-11-30, #2187).** Exported beside `matchTarget`, it returns `matchTarget`'s target (the same object) and the named variant the Admin router dispatches to and asks `authorize` about on `/views/:name`, `/views/:name/export`, `/operations/:name` and `/webmcp/:tool`, always a `view:<name>` or `procedure:<name>` id (a host-mounted media tool `procedure:<tool>`), looked up by the route's `anyOf` const; other routes, and names no variant answers to, have a `null` variant, on which a gateway decides by the target. The host still pins the generic route's `target` and `targetHash`; admission is unchanged. The Admin conformance test keeps the variant equal to the router's dispatch.
- **REST precedence** (#1617). Generated REST routes order http Triggers by fewer `{name}` parameters, then a literal before a parameter from the left, then the path text: deterministic, independent of manifest order, most specific first. For overlapping same-method Triggers with equal parameter counts this changes the winner from the first declared to the most specific: `/api/items/latest` now selects `/api/items/{id}` over an earlier-declared `/api/{kind}/latest`. Trigger paths refuse `:`-prefixed and partial-brace segments, which describe's `:name` templates could not distinguish, and paths equal apart from parameter names.

### Testing
`authenticatedAs(user)`.

### Superseded
- §1 and §1a: `auth.hasRole` in scope or SQL, and role lists in `requires`.
- §3: SQL references.
- §4: the single-field scope shape and the role escape; replaced by the predicate above.
- §5: wherever it conflicts with this amendment.
- §6–§10: replaced entirely by this amendment and the handbook’s Gateway mode section.

Everything else stands.

## Decision

### 1. No declaration: the vocabulary comes from use

The application does not declare a role model. Roles and user fields exist in the
manifest only where an author uses them:
- `auth.hasRole('<role>')` in a scope or in SQL;
- `requires: ctx.admin: [<role>, …]`;
- `auth.user('<field>')` in a scope or in SQL.

What a role means and who holds it belongs to the identity system: Better Auth when
self-hosted, a host when hosted.

- **Field types come from the column.** A field compared with a column takes that
  column's type and enum. Two uses that disagree fail with `USER_FIELD_CONFLICT`. An enum
  is optional; without one, `mantle generate` warns that no generated list of all values
  exists.
- **Single or many comes from the operator** (section 3).
- **Names.** Role and field names match `^[a-z][a-zA-Z0-9_]{0,62}$` and are literals.
  These field names are reserved because they are Better Auth core fields or caller
  metadata: `id email emailVerified name image createdAt updatedAt role banned banReason
  banExpires` and `mantle*`.
- **`requires: ctx.admin`** (renamed from `ctx.staff`) accepts any role name.
- `mantle describe` reports every use, so authors, agents and hosts read one
  vocabulary. An application that uses none of these generates
  byte-identical code to today.

A misspelled role never matches, so the rule fails closed. A host that compares the
report with what it can supply catches the typo.

### 1a. Two layers: admin and member

Mantle keeps one boundary between privileged callers and everyone else, and names it
the way Better Auth does.

- **Admin.** A caller holding one of Better Auth's admin plugin `adminRoles` is an admin.
  Mantle reads `adminRoles` from the admin plugin configuration; it has no setting of its
  own. A host caller is an admin by definition. The previous `staff` role,
  `ctx.staff`, `/mcp/staff` and "staff" in Admin are renamed `admin`, `ctx.admin`,
  `/mcp/admin` and "admin"; Better Auth's default `adminRoles: ["admin"]` therefore
  works unchanged.
- **Member.** Every other signed-in caller.
- **Privilege reads only the admin layer.** `requires: ctx.admin` and the role escape in a
  scope (section 4) consult a caller's roles only when the caller is an admin. A member
  who holds a role with the same name gains nothing.
- **Roles inside each layer.** Admins may hold several `adminRoles` with different
  Better Auth access-control statements, for example an `editor` who may publish but not
  ban users. Members may hold member roles such as `vip`. `auth.hasRole()` in SQL reads
  either layer, as a filter.
- **Permissions are Better Auth statements.** Each Admin target names the statement it
  needs (`content:publish`, `user:ban`, `session:revoke`). A local admin passes when one
  of its roles grants the statement through Better Auth's access control. A host caller
  passes the Admin gate, and the host's own gate decides which targets it may reach, in
  the same statement vocabulary.

### 2. The caller carries roles and fields

- A non-system caller carries `roles` (a set) and `fields` (a map from field name to its
  value).
- They are validated once, deep-frozen and stored in a private `WeakMap` keyed by the
  caller. Binds read only from there. `caller.roles` and `caller.fields` are read-only
  views.
- A caller without a brand binds no roles and no fields: a user or anonymous caller
  binds empty, and a host caller without a brand is an error. A copied caller object
  loses both, so a copy fails closed.
- Anonymous callers never carry roles or fields.
- A value is a string, a number, or an array of either (Better Auth's `string`,
  `number`, `string[]`, `number[]`). A string must be well-formed UTF-8, between 1 and
  256 bytes, and contain no NUL. An array holds at most 64 values; duplicates are
  removed. Fields the application never reads are dropped. An invalid value is an error
  (`USER_FIELD_INVALID`); values are never silently filtered.
- `auth.uid()` is unchanged for users. For a host caller it is `'host:' + user.id`.

### 3. SQL references

Three closed value references read the caller:

| Reference | Meaning |
|---|---|
| `auth.uid()` | The caller's subject (unchanged) |
| `auth.hasRole('orgadmin')` | True when the caller holds that role. The argument is a literal role name |
| `auth.user('region')` | The caller's field. The argument is a literal field name |

`auth.role()` is removed (`AUTH_ROLE_REMOVED`, with a message suggesting
`auth.hasRole`).

**The operator says whether a field holds one value or many**, as an author would write
it against a Better Auth user:

```sql
WHERE store  =  auth.user('store')      -- one value
WHERE region IN auth.user('region')     -- one or many values
```

- A field used with `=` in one place and `IN` in another fails with
  `USER_FIELD_OPERATOR`, whose message gives the consistent form.
- At runtime, `IN` and a scope accept a single value or an array. `=` receiving an array
  matches no row and logs `USER_FIELD_SHAPE`.
- `NOT IN`, `<>`, `LIKE` and `= ANY(...)` against a user field are refused.
- References may appear only in positive positions: reachable from the root of `WHERE`,
  `JOIN ON` or `HAVING` through `AND` and `OR`.
- They are refused under `NOT`, `IS NOT TRUE`, `IS DISTINCT FROM` or `NOT EXISTS`, inside
  an anti-join, in a select list, in `VALUES`, `SET`, `ORDER BY` or `GROUP BY`, and as a
  function argument.
- In View and Procedure SQL they are the author's own filter, not a boundary. If the SQL
  reads a Schema that is not scoped by that field, the diagnostic
  `USER_FIELD_FILTER_NOT_ENFORCED` says so.
- A field compared with a column must match the column's type and, when both have one,
  its enum (`USER_FIELD_CONFLICT`).

Permission checks in Better Auth's sense (`hasPermission({ order: ["refund"] })`) are not
SQL. They decide whether a caller may call a target, which is `requires` and, under a
host, the host's own grants.

### 4. Scope by user field

```yaml
kind: Schema
metadata: { name: Order }
spec:
  scope:
    region: auth.hasRole('orgadmin') OR auth.user('region')
  properties:
    region: { type: string, enum: [TW, JP, KR] }
  indexes:       [[region, createdAt]]
  uniqueIndexes: [[region, orderNo]]
```

- A Schema may have at most one owner field (`auth.uid()`) and at most one field scope.
  The scoped column is a required, non-nullable string that leads an index. It lowers to
  `column IN field`; a single value is treated as a one-element set.
- **Role escape.** The scope may be prefixed with `auth.hasRole(<role>) OR …` (one or more
  roles). A caller holding one of those roles reads and writes every value. The kernel
  picks one of two pre-lowered statements per request, so the filtered statement keeps
  its index. This is an explicit, author-written widening, visible in the manifest and
  in the `mantle describe` report.
- **Enforcement.** For every non-system caller, the generator wraps every read and write
  position with the scope term. The positions are:
  - the policy wrapper, including joins, subqueries, CTEs, set operations, windows and
    `INSERT … SELECT` sources;
  - `UPDATE` and `DELETE` `WHERE` clauses;
  - the Store guard;
  - parent `EXISTS` checks and parent merges, including the Admin and Store parent
    merges and translation locales.

  A missing or empty field matches no row.
- **No implicit role bypass.** Only the author-written escape widens a scope. No kernel
  shortcut skips the term: the admin shortcut on translation children
  (`role IN ('admin') OR EXISTS(parent)`) keeps the parent's scope inside the `EXISTS`.
  Publishing and translation Schemas may be field-scoped.
- **Correlated fields.** Fields are independent sets. Two scoped Schemas, or one scope
  and an SQL filter, over `region` and `store` grant every combination of the two sets.
  A rule that must pair values ("TW with store A, JP with store B") uses one combined
  field, such as `regionStore: ["TW:A", "JP:B"]`.
- **Writes.**
  - An insert that supplies a value must supply one inside the set (`AUTH_DENIED`, and
    no row is written).
  - An insert without a value auto-fills when the set has one value, and fails with
    `INPUT_VALIDATION_FAILED` otherwise. An anonymous insert is `UNAUTHENTICATED`.
  - A field-scoped Schema always generates the id.
  - Store and Admin inserts share one pre-check.
  - Procedure `INSERT … VALUES` and upsert into a field-scoped Schema follow the same
    pre-check, bound to the value written. `INSERT … SELECT`, and an insert into a table
    the target `restrict`s, run only in trusted mode. (Amended 2026-10-19: every such
    Procedure was trusted-only, so no member could create a field-scoped row in SQL.)
  - The scoped column can never be changed by `SET`: not by Store, by the write
    allowlist, by `DO UPDATE SET`, or by Admin update fragments.
  - A non-trusted write of an `x-mantle-ref` to a scoped Schema must name a parent the
    caller reads that shares the child's value of every common scope field, checked in
    the same statement by Store, Procedure SQL and native Admin's generic create and
    patch (ADR-0034 §8; the full rule is in `schema.md`). (Amended 2026-10-19, #1757: the
    reference was not checked, so a child could name a missing parent or one in another
    partition. #1761 extends the check to native Admin generic writes.)
- **Uniqueness.**
  - Every `uniqueIndexes` entry and every `ON CONFLICT` target is prefixed with
    `[owner?, scoped field?]`. Storage adds the prefix, and both dialects are tested.
  - Uniqueness is therefore per partition. A conflict can never reveal another
    partition's row.
- **Out of set equals missing.** For `findById`, update, delete and `row:true`, a row
  outside the set returns the same code, message and status as a row that does not
  exist.
- **Lowering.**
  - SQLite: `col IN (SELECT value FROM json_each(?))`, binding `'[null]'` for a missing
    or empty set; a single value binds as a one-element set.
  - PostgreSQL: `col = ANY(CAST(CAST($n AS text) AS text[]))`, with every element
    double-quoted and escaped, and NULL bound for an empty set.

  Each field is bound once per statement.
- **Paging.** `col IN field` counts as fan-out fixed for the paging proof, so an index
  such as `[region, createdAt]` serves `ORDER BY createdAt`. The cost is bounded by
  elements × limit. Admin and public variants are each proven.

  **Amended (#1644, 2026-10-15):** the text above is withdrawn. A user-field `IN` term
  (scope or restrict) never fixes an index prefix; only equality does. The statement is
  prepared for a set of values, so `ORDER BY createdAt` after `[region, createdAt]`
  reads and sorts all of the caller's rows on every page, for one value, several values
  and `{ all: true }` alike; no per-value fan-out exists. Generate proves one statement per
  View, the first variant lowering visits (public or caller, before trusted): its
  `ORDER BY` must be served by a declared index after the columns that equality fixes. The
  `{ all: true }` form is that statement with scope `IN` terms replaced by `OR 1 = 1`, and
  restricts kept, so the proof holds for it too. Trusted reads drop scope terms
  (`= auth.uid()` and user-field alike) and restrict terms, and are not proved; see
  [generated surfaces](../handbook/reference/surface.md). The proof does not promise a
  bounded read: an index on the ordered columns alone is accepted, and a scoped caller then
  scans it and filters. A View the proof refuses names the bounded order; the handbook's
  [index prefixes](../handbook/reference/schema.md#index-prefixes-for-paged-views) lists
  the ways and their costs.
- **Public Views.** Row policy applies in public mode too. A public View over a
  field-scoped Schema returns nothing to anonymous visitors, and generate warns with
  `USER_SCOPE_PUBLIC_ANON_EMPTY`. A member with fields sees their own range. Tests pin
  that anonymous callers carry no fields, because anonymous responses may be cached
  publicly.

### 5. Where roles and fields come from

**Members and admins alike.** The references are not admin-only. `auth.hasRole('vip')`
and `auth.user('plan')` work for members the same way they work for admins, because both
are Better Auth users. Whatever sets `user.role` or a field (the admin plugin, an
`additionalFields` entry, `customSession`, or the application's own Better Auth plugin
for groups or teams) feeds the same references.

**Self-hosted: Better Auth.** Mantle reads the session Better Auth already produces:
- `roles` is `user.role` split on commas (the admin plugin's storage).
- `fields` is `session.user.<field>` for each field the application reads. A field may
  be:
  - a stored `additionalFields` entry, which must have `input: false`
    (`AUTH_CONFIGURATION_ERROR` otherwise, so a user can never write their own scope);
  - or a derived field added by `customSession`, which runs on the server.
- Better Auth's `customSession` output is not stored in the cookie cache, so derived
  fields are recomputed on each session read. Mantle caches them per request only.
- Bearer and credential callers (API keys, OAuth access tokens) have no session. An
  optional `authLoader(load, { user: ({ user, credential, token }) => fields })` maps
  them; `token` holds verified token claims, such as those emitted by Better Auth's
  `customAccessTokenClaims`. The callback receives no request, and fields the
  application never reads are dropped.
- `mantle generate` checks the fields it collected against the Better Auth configuration
  it can see and reports a field that has no stored or derived source
  (`USER_FIELD_UNSOURCED`, a warning).

The handbook shows how fields are filled from Better Auth (`additionalFields` with `input: false`, and `customSession`).

Sections 6–10 are superseded by the amendment above; see the handbook’s [Gateway mode](../handbook/reference/authorization.md#gateway-mode).

### 11. Version safety

- `binds`, `bindValues` and `renderTerm` switch exhaustively and throw on an unknown
  recipe or operator.
- Generated modules that use roles or user fields import an `USER_REFS_V1` sentinel, so an
  older runtime fails to link instead of shifting binds.
- One exhaustive `modeOf(caller)` chooses the lowered mode at every dispatch site, and a
  host caller never runs a trusted variant.

## Deliberate bypasses

These paths ignore scope by design. The handbook lists them:
- the system caller and `runtime.store`;
- the TTL sweep;
- `ctx.db` for non-host callers;
- unscoped Schemas, flagged `unscopedReads` by `mantle describe`;
- the author-written role escape (section 4).

## Consequences

- **Portability.** The same manifest runs self-hosted, under a managed host and in local
  tests.
  - The mechanism is open source: the SQL references,
    enforcement, the Better Auth wiring, the host contract, the test tools and the
    conformance suite.
  - Deciding who holds which roles and field values belongs to the identity system or
    gateway in front of the application, not to Mantle.
  - The same references serve members and admins.
- **Authors and agents.** An author declares nothing new and writes rules with names
  agents already know: Better Auth's `user.role` and `user.<field>`, and the
  `hasRole` predicate. What a self-hosted application can supply depends on its Better
  Auth setup. What a host can supply is the host's
  documentation to publish.
- **Breaking changes for the unreleased 0.2:**
  - `auth.role()` removed in favour of `auth.hasRole()`;
  - the rename of `staff` to `admin` (`ctx.admin`, `/mcp/admin`, the default role), the
    open `requires: ctx.admin` role names and the scope grammar;
  - the `Caller` shape and the `HandlerContext` union;
  - the `/mcp/admin` allowlist;
  - the Admin gate and the extension contract;
  - the new `mantle describe` report.
- **Cost.** An application that uses no role or user field generates byte-identical code.
  The shared kernel code, including the bind case, must fit the existing `startup:*`
  budgets.

## Alternatives rejected

- **Custom claims (`auth.claim(name)`).** An earlier draft of this ADR used a
  claims vocabulary from OIDC providers. Mantle's identity layer is Better Auth, whose
  applications read `user.role` and `user.<field>`; a separate claims layer was one more
  concept to learn, with its own callback and test tools.
- **Roles and fields declared in the manifest** (a `kind: Auth` or `kind: Access`). It
  puts a role model into the application, which must stay agnostic: who holds which role
  and what a field means belong to the identity system. Types and the vocabulary are
  derived from use instead.
- **A host staff mode (`staff: "host"`) or a Mantle `staffRoles` setting.** Better Auth's
  `adminRoles`, the admin/member layering and the host's own gate already express it, so
  either would only add a concept Better Auth already has.
- **Keeping the name `staff`.** The self-hosted privileged layer is Better Auth's admin,
  and a managed host may use "staff" for its own, different concept.
- **A generated catalog file committed with the application.** Only something fronting
  the application needs it, so a self-hosted project would carry an unused file and a
  public file format. `mantle describe` produces the same data on demand.
- **A set-valued `auth.role()`.** Agents read `auth.role()` as Supabase's deprecated
  database-role function, and a singular name returning a set invites misreading `IN`.
- **Permissions in SQL** (`hasPermission`). Permissions decide which target a caller may
  call. Mixing them into row scope would duplicate the target gate.
- **A host-only scope source (`host()`).** It was meaningless in a self-hosted
  application and could not be tested locally.
- **A field-level annotation** (a revived `x-mantle-bind`). It compiles to the same plan
  as `scope`, so it would change the grammar twice.
- **Host session variables usable only in SQL.** SQL filters can be bypassed by joins
  and negation, so they cannot be a boundary.

## Acceptance

Each item below runs on bun:sqlite, D1, Bun.SQL and postgres.js. The rows are the
ADR-0034 position matrix: join, `LEFT JOIN`, subquery, CTE, set operation, window,
`INSERT … SELECT`, `DO UPDATE`, Store search, cursor paging and `findById`. The callers
are:
- anonymous;
- a member with fields and a member without;
- a local admin with and without fields, one holding an escape role, and a member
  holding a role with an escape role's name;
- a host caller inside the set, outside it, with an empty set, with a missing field and
  with an escape role;
- the system caller.

Then:
- Every surface (REST, MCP, web, Admin, Store, handlers, publishing and translations).
- Single and array values with `=`, `IN` and scope; mixed operators refused; `=` with an
  array value matching no row.
- A role used only in `requires` or SQL, a misspelled role failing closed, and
  `adminRoles` deciding admin admission.
- Fields from `additionalFields` (with `input: true` refused) and from `customSession`.
- Inserts inside and outside the set, and single-value auto-fill.
- `SET` on the scoped column refused in every path.
- Unique and upsert behaviour that never crosses partitions.
- The element encodings: NULL text, quotes, backslash, comma, braces and lone
  surrogates.
- No local admin: Admin and `/mcp/admin` refuse every local user while host callers
  pass.
- Admin targets checked against Better Auth statements for local admins. Host callers
  do not manage members: gateway-mode applications load no Better Auth instance.
- Member roles and fields with `auth.hasRole()` and `auth.user()`, from the admin plugin,
  `additionalFields`, `customSession` and a test plugin.
- A forged header or props on a public entry.
- Version skew failing to link.
- Batch refusal and pinning.
- The `mantle dev` binding rules.

## 2026-10-26 amendment — Schema locks (#1822)

- **A separate axis.** `scope` decides which rows a caller sees ("you cannot see it"); a Schema `lock` decides which visible rows are frozen ("you can see it, but it does not change now"). A lock is a data-state invariant, not an authorization rule: no role, admin included, bypasses it, and `{ all: true }` does not lift it. It is never folded into `scope`, whose fixed template cannot express `EXISTS`.
- **Bypass list.** Only an explicit trusted write skips a lock: the system caller (a migration, a maintenance script, a ref handler that deliberately opens a system Store), `runtime.store`, and the TTL sweep, a trusted delete of expired rows. `ctx.db` for non-host callers is application SQL outside Mantle's policy and never carries a lock either.

## 2026-11-21 amendment — OR between `restrict` terms (#2105)

- **Need.** "A row is visible to its creator OR to an owner of the organization it belongs to" cannot be declared: `restrict` joins terms with AND only, so applications re-implemented the rule in handlers, invisible to `describe`, Admin and MCP. Grammar-revise round: the use case is this one; the semantics are below; the handbook's [View restrict](../handbook/reference/view.md#restrict) is the spec revision.
- **Grammar.** A View or Procedure `restrict` value, wherever `restrict` is accepted today (SQL Procedures, not ref handlers), is:

  ```
  restrict := conj ( OR conj )*
  conj     := factor ( AND factor )*
  factor   := term | "(" restrict ")"
  term     := <column> = auth.uid()
            | <column> IN auth.user('<field>')
  ```

  The two terms are the only value terms `restrict` has; each keeps its current rules (an `= auth.uid()` column is `author_id` or the Schema's own owner column; the field name rules). `AND` binds tighter than `OR`, as in SQL; keywords are case-insensitive. Each AND-chain keeps today's checks (at most one `= auth.uid()`, a column or field once); column names compare without case, as generation resolves them, so a term repeated in two spellings is one term inside an OR-clause and a repeated column in an AND-chain is refused. A value with OR or parentheses has at most 8 terms, which bounds the normal form below; a value of AND alone keeps no limit, as before. A value without OR or parentheses parses exactly as before.
- **Normal form.** Generate rewrites a value to an AND of OR-clauses. Single-term clauses stay `owner`/`terms` in the plan and in `describe`, so existing manifests produce the same plan, SQL, describe and target hashes; each clause of two or more terms is listed under `or`. A View that reads a restricted View carries its clauses too. In `describe` diffs, removing or changing a clause widens, adding one narrows (refined by #2128, below). Generation resolves each distinct term once, so a mistake the rewrite copies into several clauses is reported once.
- **Diff direction (amended 2026-11-21, #2128).** "Changing a clause widens" reported dropping a disjunct, which matches fewer rows, as a widening. A `describe` diff compares each Schema's policy as its AND of clauses, a single-term clause (`owner`, `terms`) being a clause of one, so a clause that moves between `or` and the single terms is the same rule. Rows first: a clause of the old policy that no clause of the new one implies (implies: its disjuncts are a subset) may admit new rows, so the Schema is widened, whatever else changed; adding a disjunct, removing a clause or swapping a term widens. Otherwise rows are removed when a new clause is implied by no old one, and are the same when not. Then the callers refused before SQL: a user-field term refuses a caller holding `{ all: true }` for its field (`AUTH_DENIED`, "does not lift a restrict") and a host that did not forward the field (`HOST_CONTRACT`), inside an OR-clause too, where an application caller's missing or empty field only makes the term false. With rows removed the Schema is narrowed, unless a user-field term of the old policy appears nowhere in the new one: those callers go from refused to admitted, so neither direction holds and it is `changed`. With the same rows, a user-field term that disappears widens, one that appears narrows, both or neither is `changed`. So dropping the `= auth.uid()` disjunct of `author_id = auth.uid() OR org IN auth.user('ownerOrgIds')` narrows and dropping the user-field one is `changed`. A target is narrowed only when every Schema is, widened when any is, and `changed` otherwise; `changed` means no direction can be stated and some callers may gain, never "no effect".
- **Refused.** `scope` stays AND-only (`Schema.spec.scope is AND-only`): insert auto-fill, "scoped columns are never SET" and partitioned uniqueness need every scoped column on every row. A Schema `lock.when` keeps its own SQL grammar and its rule that an OR of correlations is not index-proven. `auth.user()` in SQL stays `USER_REF_SCOPE_ONLY`.
- **Safety.** The effective rule is `scope AND restrict`, so `scope AND (t1 OR t2)` never admits a row `scope` does not; "restrict never widens" is untouched. *(Amended 2026-11-30, #2188: a gateway's opt-in lets a host caller's `{ all: true }` satisfy a restrict's `IN auth.user` terms on that field; what the invariant now means is stated in that amendment.)* Every column named in a restrict, in any clause, is never SET. A Procedure INSERT into a Schema its target restricts with a clause is treated as with an `IN` restrict term today: with a Schema field scope the Procedure is trusted-only (system callers), and without one generation refuses it (`USER_FIELD_POSITION`); callers insert such rows through the Schema's Store. UPDATE and DELETE carry the clauses in their WHERE.
- **Caller values in a clause.** A missing or empty field makes that term match no row: it binds an empty set (`json_each('[]')`, `= ANY('{}')`), which is false, not NULL, so the other terms still decide; a creator with no owned organizations still sees their rows. For the application's own auth, missing and empty mean the same (a user record or session without the field holds no values). A host caller (gateway mode) is the exception for a missing field: a field the manifest names that the host did not forward at all is a host configuration error, not a caller without values, and stays `HOST_CONTRACT` (412) inside a clause too, so a misconfigured gateway never silently shows an owner fewer rows; a forwarded `[]` binds the empty set. `{ all: true }` is still refused with `AUTH_DENIED` (it never lifts a restrict term, and is never silently read as "none"), and an anonymous caller still gets `UNAUTHENTICATED`. Outside a clause, a missing or empty field is refused as before. *(Amended 2026-11-30, #2188: a host caller's `{ all: true }` makes a term true, so its clause true, on output generated with the gateway's lift and behind a gateway configured with it; every other caller keeps `AUTH_DENIED`.)*
- **Index rule.** A clause never fixes an index prefix; it is a residual filter, like an `IN` user-field term (#1644). A paged View's `ORDER BY` must be served by a declared index after the columns that top-level equalities fix (an input, a literal, an `= auth.uid()` scope or unit restrict term). "Every disjunct has its own index" is not accepted: neither engine reads such an OR in index order. The refusal names the clause's columns and the bounded ways (equality inputs on every unfixed column before the ordered ones, including one a user-field scope binds to a set, or an index on the ordered columns, which callers read in order and filter). An OR in the View's own SQL gets the same refusal.
- **Bind capability (§11).** A clause term binds a user recipe with `any`, which a runtime without this amendment ignores: it would refuse a creator whose field is empty instead of binding the empty set. Generated output whose plan has a clause passes `USER_REFS_V2` (2) to `userRefs`; the runtime accepts 1 and 2, so an older runtime, which accepts only 1, fails when the module loads (`USER_REFS_VERSION`). Output without a clause keeps `USER_REFS_V1`, byte for byte. *(Amended 2026-11-30, #2188: output generated with the gateway's lift and a restrict field term passes `USER_REFS_V3`; other output is unchanged.)*
- **Plans observed** (5,000 rows, indexes on both disjunct columns, `WHERE tenant = ? AND (author_id = ? OR org_id IN set) ORDER BY created_at, id LIMIT 20`): SQLite 3.53 (bun:sqlite; D1 uses the same planner) scans the table and sorts in a temp B-tree, and with `[tenant, created_at, id]` searches that index (`tenant=?`) and filters, without a sort.
  PostgreSQL 16 runs a BitmapOr over the two indexes and sorts every match, and with `[tenant, created_at, id]` runs an Index Scan on `tenant` with the OR as a Filter, without a sort.
- **Declined: `auth.memberOf(...)`** or any term that reads an auth plugin's tables. Mantle enforces values; the identity system or gateway decides them (amendment "enforcement only"). Membership and roles reach row policy as verified user fields the application maintains, such as `ownerOrgIds` beside `orgIds` (Better Auth `additionalFields` with `input: false`, `customSession`, or a host's fields). A plugin-table term would make the SQL depend on one plugin's schema, add a lookup to every request and have no meaning under the host contract.
- **Reopening it** needs evidence that a maintained field cannot carry the membership: applications whose callers exceed the 64-value field limit, or measured cost or staleness of deriving the field per session, reported as extension point requests by more than one application.

## 2026-11-30 amendment — a gateway may let a host's `{ all: true }` lift `restrict` (#2188)

- **Need.** Behind a trusted gateway, an application's top-level administrators live in the host's directory and must see and act on every row of a target whose `restrict` limits rows to the caller's own work (`handler_subject = auth.uid() OR unit IN auth.user('units')`). `{ all: true }` lifts a `scope` term but was refused by every `restrict` term (`AUTH_DENIED`, "does not lift a restrict"). The workarounds fail: a host can expand "all" into explicit values only for an enumerable field under the 64-value cap, and must keep that catalogue in sync; a subject-like field (a handler, an assignee) has no value set, so the application declares a second, wider admin-only target for every restricted one, doubling the surface and its review.
- **Decision.** An application opts in twice, with one value, off by default: at generation (`mantle generate … --gateway-all-values lift-restrict`, `GenerateRequest.gateway`), and in the gateway configuration of its REST, MCP, Admin and web surfaces (`gateway: { tenant, allValues: "lift-restrict" }`). With both, a host caller whose forwarded value of a field is `{ all: true }` satisfies every `<column> IN auth.user('<field>')` term of a `restrict` on that field, as it already satisfies a `scope` term on it. Either alone lifts nothing: output generated without the declaration has no liftable term, so the surfaces' option alone is still refused with `AUTH_DENIED`; output generated with it filters for every caller until the surfaces set the option. Precisely:
  - **Host callers only.** Only `hostCaller`, which the surfaces call in gateway mode with the configured option, can mark a caller; the mark lives with the caller's private branded identity and is lost when the caller is copied, like `{ all: true }` itself. An application's own callers (Better Auth sessions, `authenticatedAs`), app credentials (`credential: "oauth"` on an application caller), system callers and every caller of an application without the option keep today's rule: `{ all: true }` on a restrict field is `AUTH_DENIED`.
  - **Field by field.** Only a term on a field the host forwarded as `{ all: true }` is lifted: it is true, so an OR-clause that contains it is true. Every other term keeps today's rules, wherever it stands: explicit values match only their rows, a forwarded `[]` binds the empty set, and a field the manifest names that the host did not forward is `HOST_CONTRACT` (412) even when a neighbouring term of its clause is lifted (a misconfigured gateway is reported, not hidden by a lifted neighbour).
  - **`= auth.uid()` is never lifted.** It names the caller's own rows and has no "all" value. An application that wants a host's administrators to pass an ownership term writes a user-field disjunct beside it (`handler_subject = auth.uid() OR handler_subject IN auth.user('handlers')`).
  - **Writes.** Procedure UPDATE and DELETE carry the lifted clauses in their WHERE, as reads do. Every column a restrict names is still never SET, and a Procedure INSERT into a restricted Schema keeps its rule (trusted-only with a Schema field scope, refused without), so the option never chooses a row's restricted value.
- **What "restrict never widens" now means.** The effective rule is still `scope AND restrict`, and a `restrict` still admits no row its Schema's `scope` hides: the option lifts restrict terms, never scope terms, and the scope terms of a field the host did not forward as `{ all: true }` still apply. What changes is only that, for an application that opts in at generation and in its gateway, a host caller holding `{ all: true }` for a restrict field reads and writes the rows that field's terms would otherwise hide. Without both halves the invariant reads exactly as before, for every application, gateway or not; with it, the trust it adds is the trust the application already places in its host to assert identity and field values, which the host can already exercise for enumerable fields by forwarding every value.
- **Visible.** The generation-time declaration is what makes the widening reviewable: it marks every restrict `IN auth.user` term of the plan `lift: true`. `describe`, given the same flag, reports an app-level `gateway: { allValues: "lift-restrict" }` and the marked terms in each target's `restrict` (and its variants'), so every affected target's `targetHash` changes, and `diffApp` reports a `restrict` change with direction `widened` for each, by target id (a term that loses the mark is `narrowed`). A gateway that pins with a report made without the flag gets `TARGET_HASH_MISMATCH` from output generated with it. The runtime cannot widen beyond what the report shows: without generated marks there is nothing to lift. The remaining step is to pass `describe` the flag exactly when `generate` gets it, as with the manifests themselves; the surfaces' option can only keep a reported widening from applying, never add one.
- **SQL and bind capability (§11).** In output generated with the declaration, a restrict `IN auth.user` term prints both forms, like a scope term: `/*r:<field>*/<filter>/*|*/<filter> OR 1 = 1/*;*/`, reading one parameter. The runtime keeps the always-true form only for a lifted term, and its recipe carries `lift`, so the parameter binds the empty set exactly then; any other caller keeps the filter and today's refusals. Such output passes `USER_REFS_V3` (3) to `userRefs`; the runtime accepts 1, 2 and 3, so an older runtime, which would leave the marks in the SQL, fails when the module loads (`USER_REFS_VERSION`). Output generated without the declaration is unchanged, byte for byte, and keeps V1 or V2.
- **Index guidance.** Unchanged: paging analysis reads through the marks, and the "for `{ all: true }` callers only" index it offers still assumes a restrict remains, since a restrict keeps filtering every caller but a lifted host.
- **Not changed.** Host contract v1 (`ctx.props.mantle`) has no new key; the option is the application's, not the host's per request. Schema `lock`s are not lifted. `auth.user()` in SQL stays `USER_REF_SCOPE_ONLY`.
