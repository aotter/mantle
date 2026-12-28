# ADR-0046: Roles and user fields in SQL scope

**Status:** Accepted for 0.2.0 (2026-10-14, issue #1492), amended the same day by the section "Amendment: enforcement only", which takes precedence over the sections it names; §4 Paging amended 2026-10-15 (#1644); OR between `restrict` terms added 2026-11-21 (#2105), its diff direction amended the same day (#2128); an `authorize` rejection with status 429 keeps it (#2126, 2026-11-21); `dryRun` leaves host contract v1 (#2101, 2026-11-21), which supersedes "Dry runs" and the dry-run parts of "Host contract v1" and "`onAccess(event)` hook"; GET View Triggers get `rest:GET` targets and `matchTarget` HEAD is limited to built-in View routes (#2174, 2026-11-27, ADR-0047), whose fingerprints and `targetHash` formula v2 were withdrawn before release (2026-11-30, #2185); a boolean user-field term in a `restrict` OR-clause (#2188, 2026-11-30); a `UserField` manifest declares a field no `scope` or `restrict` names (2026-12-01).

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
- `{ all: true }` drops scope terms only. It never drops a `restrict` term.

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
- **Safety.** The effective rule is `scope AND restrict`, so `scope AND (t1 OR t2)` never admits a row `scope` does not; "restrict never widens" is untouched. Every column named in a restrict, in any clause, is never SET. A Procedure INSERT into a Schema its target restricts with a clause is treated as with an `IN` restrict term today: with a Schema field scope the Procedure is trusted-only (system callers), and without one generation refuses it (`USER_FIELD_POSITION`); callers insert such rows through the Schema's Store. UPDATE and DELETE carry the clauses in their WHERE.
- **Caller values in a clause.** A missing or empty field makes that term match no row: it binds an empty set (`json_each('[]')`, `= ANY('{}')`), which is false, not NULL, so the other terms still decide; a creator with no owned organizations still sees their rows. For the application's own auth, missing and empty mean the same (a user record or session without the field holds no values). A host caller (gateway mode) is the exception for a missing field: a field the manifest names that the host did not forward at all is a host configuration error, not a caller without values, and stays `HOST_CONTRACT` (412) inside a clause too, so a misconfigured gateway never silently shows an owner fewer rows; a forwarded `[]` binds the empty set. `{ all: true }` is still refused with `AUTH_DENIED` (it never lifts a restrict term, and is never silently read as "none"), and an anonymous caller still gets `UNAUTHENTICATED`. Outside a clause, a missing or empty field is refused as before.
- **Index rule.** A clause never fixes an index prefix; it is a residual filter, like an `IN` user-field term (#1644). A paged View's `ORDER BY` must be served by a declared index after the columns that top-level equalities fix (an input, a literal, an `= auth.uid()` scope or unit restrict term). "Every disjunct has its own index" is not accepted: neither engine reads such an OR in index order. The refusal names the clause's columns and the bounded ways (equality inputs on every unfixed column before the ordered ones, including one a user-field scope binds to a set, or an index on the ordered columns, which callers read in order and filter). An OR in the View's own SQL gets the same refusal.
- **Bind capability (§11).** A clause term binds a user recipe with `any`, which a runtime without this amendment ignores: it would refuse a creator whose field is empty instead of binding the empty set. Generated output whose plan has a clause passes `USER_REFS_V2` (2) to `userRefs`; the runtime accepts 1 and 2, so an older runtime, which accepts only 1, fails when the module loads (`USER_REFS_VERSION`). Output without a clause keeps `USER_REFS_V1`, byte for byte.
- **Plans observed** (5,000 rows, indexes on both disjunct columns, `WHERE tenant = ? AND (author_id = ? OR org_id IN set) ORDER BY created_at, id LIMIT 20`): SQLite 3.53 (bun:sqlite; D1 uses the same planner) scans the table and sorts in a temp B-tree, and with `[tenant, created_at, id]` searches that index (`tenant=?`) and filters, without a sort.
  PostgreSQL 16 runs a BitmapOr over the two indexes and sorts every match, and with `[tenant, created_at, id]` runs an Index Scan on `tenant` with the OR as a Filter, without a sort.
- **Declined: `auth.memberOf(...)`** or any term that reads an auth plugin's tables. Mantle enforces values; the identity system or gateway decides them (amendment "enforcement only"). Membership and roles reach row policy as verified user fields the application maintains, such as `ownerOrgIds` beside `orgIds` (Better Auth `additionalFields` with `input: false`, `customSession`, or a host's fields). A plugin-table term would make the SQL depend on one plugin's schema, add a lookup to every request and have no meaning under the host contract.
- **Reopening it** needs evidence that a maintained field cannot carry the membership: applications whose callers exceed the 64-value field limit, or measured cost or staleness of deriving the field per session, reported as extension point requests by more than one application.

## 2026-11-30 amendment — a boolean user-field term in a `restrict` OR-clause (#2188)

- **Need.** "A row is visible when its store is one of the caller's stores, or to a caller allowed every store" cannot be declared. `{ all: true }` never lifts a restrict term, and that rule stays. The workaround (a constant column per table, matched by an `IN` term) costs every table a column and a migration. Grammar-revise round: the use case is this one; the semantics are below; the handbook's [View restrict](../handbook/reference/view.md#restrict) is the spec revision. A host or gateway option, a generate or describe flag, and a new user-reference bind version were considered (#2193) and withdrawn (#2194): the widening must be written in the manifest, where reviewers, `describe`, `targetHash` and `diffApp` see it.
- **Grammar.** `restrict` gains a third value term, a bare `auth.user('<field>')`:
  ```
  term := column "=" "auth.uid()" | column IN "auth.user('" field "')" | "auth.user('" field "')"
  ```
  ```yaml
  restrict: { quotations: "store IN auth.user('stores') OR auth.user('allStores')" }
  ```
  The field name rules are unchanged. The term counts toward the 8-term limit. After the rewrite to an AND of OR-clauses, it is accepted only inside a clause that also has a column term (`= auth.uid()` or `IN`); a clause of bare terms only (for example `auth.user('x')`, `auth.user('x') AND owner = auth.uid()` or `auth.user('x') OR auth.user('y')`) is refused at generate: deciding whether a caller may use a target at all is `authorize(target, caller)`'s job, not a row rule's. `NOT`, comparisons and any other use of `auth.user()` stay refused, and `auth.user()` in SQL stays `USER_REF_SCOPE_ONLY`.
- **Field type.** The field's inferred type is `boolean`, single-valued. A field used both as a bare term and in an `IN` term (or in a `scope`) is refused at generate, as any type conflict is. Caller values are validated like other fields: only `true` or `false`; any other type, or an array, is `USER_FIELD_INVALID` (400) when the identity is built. `null` is a missing value, as for every field.
- **Truth.** The term is true only when the caller's value is boolean `true`. For an application caller a missing field or `false` is false, and the clause's other terms decide. A host caller (gateway mode) follows the #2105 rule for a field it did not forward at all: `HOST_CONTRACT` (412), so a misconfigured gateway never silently shows a caller fewer rows; the host forwards `false` for callers without it. `{ all: true }` on the boolean field is `AUTH_DENIED`, as for every restrict term *(amended 2026-12-01: refused when the identity is built, see "declared user fields")*; an anonymous caller is `UNAUTHENTICATED`. Every other term of the clause binds as before: an `IN` term's field must still be forwarded (a forwarded `[]` matches no row), and `{ all: true }` for it is still `AUTH_DENIED`.
- **Not a role escape.** The withdrawn `auth.hasRole(...) OR …` put role names, which `authorize` owns, into row rules. A boolean term is a verified user field the application maintains like any membership field: declared in the manifest, typed in `access.userFields`, and listed by `describe`.
- **Safety.** The effective rule stays `scope AND restrict`, so the term never admits a row `scope` does not, and `{ all: true }` still never drops a restrict term. The term names no column: it adds nothing to "columns named in a restrict are never SET", never fixes an index prefix, and leaves the Procedure INSERT rule of #2105 unchanged. The generated SQL compares the bound value with a constant, so a runtime that does not know the term cannot read it as true.
- **describe and diff.** `describe` lists the term in its clause, and its field under `access`. Diffs follow #2128 with the term as a user-field term: adding `OR auth.user('x')` to a clause widens; removing it changes rows and callers as any user-field disjunct does. Existing manifests produce the same plan, SQL, describe and target hashes.

## 2026-12-01 amendment — declared user fields (`kind: UserField`)

- **Need.** A field exists only where a `scope` or `restrict` names it (§1, "the vocabulary comes from use"), and generated boundaries pass only `access.userFields`, so a field the application reads only in `authorize(target, caller)` (for example `duties: [orders, refund_request]`, deciding who may call a refund Procedure) never reaches `caller.fields`, and a host cannot learn its type or values from `describe`. Workarounds were a constant column scoped by the field, or a manually composed boundary passing its own `fields`, invisible to `describe`. This amends §1 for such fields; inferred fields are unchanged.
- **Grammar.** A new manifest kind, one field per document, named by `metadata.name`:

  ```yaml
  apiVersion: cms.mantle.aotter.net/v2
  kind: UserField
  metadata: { name: duties }
  spec: { type: string, multiple: true, enum: [orders, refund_request], description: What the caller handles }
  ```

  `spec` is closed: `type` (`string`, `integer`, `number`, `boolean`), `multiple` (default `false`), `enum` (optional, non-empty, distinct values of the field's type that the runtime would accept: integers, finite numbers, strings of 1–256 UTF-8 bytes) and `description` (a string or locale map). A `boolean` is never `multiple` and has no `enum`. The name follows §1's field name rules (Better Auth core fields and `mantle*` are refused). Shape errors are `INVALID_MANIFEST_ENVELOPE`; names are unique per kind. A `UserField` declares no relation and generates no query, so it is a declaration alongside the four atoms of [ADR-0001](0001-four-atom-manifest-model.md), not a fifth atom. It may name a field no use names, or one a `scope` or `restrict` also uses, when the two agree (merge rule below).
- **Merge rule.** Declarations merge after every `scope` and `restrict` use. A declaration must state what its uses infer: the same type (a declared `integer` needs integer columns), and the same arity (`multiple: true` for a field an `IN auth.user()` term reads, `false` for a bare boolean term); when the declaration and a compared column both have an `enum`, they are the same set, compared value by value without normalization (`"é"` composed and decomposed are two values). Anything else is `USER_FIELD_CONFLICT` at the `UserField` document, naming both shapes. The inferred definition is kept: a declaration with the same enum in another order changes nothing, and one without an `enum` takes the column's. A declaration may add an enum the columns lack. An `integer` column narrows a declared `number` to integers, as it narrows any field, and that field's enum must then hold integers (`USER_FIELD_CONFLICT` otherwise). A declared `integer` is `{ type: "number", integer: true }`. A declared-only field without an `enum` gets `USER_FIELD_VALUES_UNENUMERATED`, as an inferred one does.
- **Runtime.** Declared fields are part of `access.userFields` and of the generated `userFields` constant. Values are validated at run time, when the identity is built, as every field is (§2); generated code has no per-field TypeScript type, and `caller.fields` values are the shared `UserValue` union, so `authorize` checks a value's shape before using it (an array, or a single value, for a `multiple` field; `{ all: true }` when the source stores it). Generated REST, MCP, web and Admin boundaries pass the fields to `hostCaller` for gateway callers; for its own sessions the application passes the constant to `resolveCaller(request, auth, { fields: userFields })`, as for any field, and a field not passed is discarded. A plan with only declared fields has `access`, so its generated modules link the user-reference capability as a plan with a scope does.
- **`{ all: true }` and booleans.** With this amendment the runtime refuses `{ all: true }` for a `boolean` field when the identity is built (`USER_FIELD_INVALID`, 400; `HOST_CONTRACT`, 412, for a host), as any other non-boolean value: `{ all: true }` is the state of a set, and a boolean holds only `true` or `false`. Under #2188 such a value was accepted at identity and refused with `AUTH_DENIED` when a bare restrict term bound it; it is now refused earlier, for declared and inferred boolean fields alike.
- **describe.** `describe` lists every field under `access`, declared or inferred, with `type`, `integer`, `multiple`, `enum` and a declaration's `description`, so a host can render a picker. The description is carried beside `userFields` (`access.descriptions` in the plan) and is part of neither `targetHash` nor generated code. The field definition is: a declaration that adds a field or changes a merged definition (adds an enum) changes every target's pin, as a new inferred field does; one that matches what the uses infer changes none. Manifests without `UserField` produce the same plan, generated output, describe and target hashes.
- **Not row policy.** A declared field reaches only `authorize` and application code. Row isolation stays in `scope` and `restrict`: an `authorize` check on a declared field decides whether a caller may use a target, never which rows it sees.

## 2026-12-28 amendment — record lists in declared user fields (#2352)

- **Need.** A duty may apply in one unit and a different duty in another. Parallel arrays lose the association. A packed string hides the component types from both identity validation and generated metadata.
- **Grammar.** A v2 `UserField` may declare `spec: { type: object, multiple: true, properties: { unit: { type: string }, duty: { type: string }, level: { type: integer }, active: { type: boolean } } }`. Only `description` may be added. Require 1–8 named properties (`^[a-z][a-zA-Z0-9_]{0,62}$`), each with exactly one key, `type`, one of `string`, `integer`, `number`, `boolean`. All properties are required. No nesting, enums or optional keys.
- **Authority.** An absent field grants nothing. As with scalar fields, a top-level `null` is absent, allowing existing identities with an unset JSON column. A supplied value must be an array of 0–64 plain records, preserving order and duplicates. Reject a single object, `{ all: true }`, missing or extra properties and non-scalar values. Check each scalar as above, copy and freeze each record and the array before exposing it to application code. The application decides what values such as `active` mean. Any use in `scope` or `restrict` conflicts. No enum warning applies.
- **Compatibility.** Describe and generated definitions use `type: record`, `multiple: true` and `properties` with normalized scalar types (including `integer: true` for integers). This avoids older validators treating a record as a scalar through `typeof`. Record definitions enter every target hash and require user-reference version 3. Output with only scalar fields keeps its previous version. Applications reading the shared field types must handle the new array case. No storage or row-policy change.
