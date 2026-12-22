# Schema

A Schema declares one table and its typed Store collection. Required keys are title and an object JSON Schema. Optional keys include lifecycle, singleton, scope, lock, transitionChecks, TTL, erasure, indexes, uniqueIndexes, checks, searchableFields, localized, translates and uiSchema. Unknown keys fail validation.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: orders }
spec:
  title: Orders
  lifecycle: operational
  scope: "owner = auth.uid()"
  uniqueIndexes: [[owner, orderNumber]]
  searchableFields: [orderNumber]
  checks: ["qty > 0"]
  schema:
    type: object
    additionalProperties: false
    required: [owner, orderNumber, qty]
    properties:
      owner: { type: string }
      orderNumber: { type: string }
      qty: { type: integer, minimum: 1 }
```

## Global singleton

Use `singleton: true` for at most one row across all callers. Visibility still follows the normal row rules.
For example, an editor can change the homepage headline in Admin and visitors can read it through a public View.
Save both documents in `manifests/homepage.yaml`. This example assumes the headline contains no personal data.
Its [erasure policy](#erasure) keeps the headline when the editor's account is erased and clears the author link.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: homepage }
spec:
  title: Homepage
  singleton: true
  lifecycle: operational
  erasure: { action: detach }
  schema:
    type: object
    required: [headline]
    properties:
      headline: { type: string }
---
apiVersion: cms.mantle.aotter.net/v2
kind: View
metadata: { name: homepage-content }
spec:
  surface: public
  sql: SELECT headline FROM homepage
```

Run `mantle generate cloudflare-d1 generated manifests/homepage.yaml --admin` in a D1 app with Admin installed.
For custom server code, pass a verified caller and check their permission to edit before calling the Store.
Keep the version from when the editor loaded the form. Fetching a fresh version at submit time could overwrite another edit.

```ts
import { store } from './generated/generated.js';
import type { Caller } from '@aotter/mantle/contracts';

export function homepageEditor(db: Parameters<typeof store>[0], caller: Caller) {
  const home = store(db, caller).collection('homepage');
  return {
    load: () => home.get(),
    save(headline: string, version: number | null) {
      return home.update({ headline }, { lock: version });
    },
  };
}
```

The table starts empty. `load()` returns `null` when no row is visible. Pass `null` to `save` for the first insert. A second first save or a stale update fails
with `CONFLICT`. Reload and reconcile the changes before retrying. A public View can use `SELECT headline FROM homepage`
without a key predicate or ordering. The result has zero or one row, subject to normal visibility rules.

Admin opens the editor directly. The Schema's `update` grant covers the first save and later edits. With Admin enabled,
`get_homepage` returns `{ entry: null }` or `{ entry: { id, version, data, … } }`. Pass `{ expectedVersion: null, data: { headline: "Welcome" } }`
to `update_homepage` for the first save. Use `entry.version` for later edits. After a lost reply, read back before deciding whether to retry. Read-only Schemas omit
the update tool. Use `lifecycle: publishing` for drafts and the existing publish and unpublish operations.
A published row has no separate draft. To prepare changes while the current version stays online, use [revisions](../guides/revisions.md).

For translations, keep the singleton as the parent and use a regular [translation child](../concepts/lifecycle-and-locales.md)
with a unique index on the linking field and locale. Shared fields live on the parent. A translated array is a whole
field per locale. For shared media and ordering with translated captions, model the items separately and translate
their text fields. In an authored public View, select the fallback explicitly. With a shared `slug` and a required
`locale` input, this returns the parent title while a translation is absent or unpublished.

```sql
SELECT COALESCE(
  (SELECT t.title FROM translations t WHERE t.slug = p.slug AND t.locale = input.locale),
  p.title
) AS title
FROM posts p
```

A singleton cannot declare `scope` or `translates`. For one record per tenant and category, use a regular Schema with
`uniqueIndexes: [[tenantId, category]]`. When converting an existing table, reconcile duplicate rows before adding
the generated unique index. The migration does not select or discard rows for you.

## Fields and storage

A string `pattern` needs a `maxLength`: generation bounds each regex's backtracking and, when it refuses one (`INVALID_PATTERN`), names the largest `maxLength` it accepts. Anchor patterns with `^` and avoid nested quantifiers such as `(-[a-z0-9]+)*`.

| Field | sqlite | postgres |
| --- | --- | --- |
| string | TEXT | text |
| date-time | integer microseconds | timestamptz |
| date | integer days | date |
| integer | INTEGER | int8 |
| number | REAL | float8 |
| boolean | 0/1 | bool |
| object/array | JSON text | jsonb |
| geo | lat/lng columns, R*Tree | lat/lng columns |

System columns include id, version, created_at, updated_at and author_id; publishing adds status/published_at. Initial DDL declares a field NOT NULL when an `operational` Schema lists it in `required` and it does not allow null; `default` never does, and no column gets a DDL `DEFAULT` ([server-maintained fields](#admin-uischema)). Do not declare reserved fields. Manifest native column names in indexes use camelCase (`createdAt`); generated Store/SQL use storage names (`created_at`). Scope is omitted from returned rows.

Declared date/date-time outputs are SQL-formatted strings (`YYYY-MM-DD`, UTC ISO with six fractional digits). Computed timestamps remain native. Inputs and other output scalars follow [the native contract](../guides/native-execution.md). Date conversion through JS Date loses microseconds.

Generated types constrain Store fields and writes; Store does not interpret a JSON Schema on each call. Validate untrusted inputs at the boundary. Selected Admin emits full/partial field checks; drafts may be incomplete, while publishing checks required data. Native constraints remain database-enforced.

## Row rules

Schemas default to operational. Publishing opts into draft/published/archived and generated admin/system transitions. Store cannot assign system columns or scope; generated policy fills them. `publishing: { liveEdits: true }` (only with `lifecycle: publishing`) allows Admin and Store to edit published entries in place. Otherwise edits are draft-only by default. A handler can [explicitly update live content](../concepts/lifecycle-and-locales.md#editing-live-content) on a single Store write. The implicit `publishing` lock never binds the generated transitions. No update clears a field `publish` requires from a published row (`INPUT_VALIDATION_FAILED`): a Store update that sets one to null is refused, while Admin's live edit validates the whole merged entry as `publish` does. See [lifecycle and locales](../concepts/lifecycle-and-locales.md).

Owner and field columns prefix every unique index in that order ([a value unique across all owners](#a-value-unique-across-all-owners)). User reads/writes see their own rows; anonymous reads see none. System callers bypass scope. TTL uses `{ field, expireAfterSeconds }` over a date-time field; expired rows become invisible but remain stored until a system sweep. TTL is not allowed on translations.

### Locks

`lock` freezes a row while a condition on it holds. It is a data-state invariant, not an authorization rule: it binds every caller, admins included.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: posts }
spec:
  title: Posts
  lifecycle: publishing
  indexes: [[current_revision]]
  schema:
    type: object
    properties:
      slug: { type: string }
      current_revision: { type: string, x-mantle-ref: post_revisions }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: post_revisions }
spec:
  title: Post revisions
  lifecycle: operational
  lock:
    - name: live_revision
      on: [update, delete]
      when: EXISTS (SELECT 1 FROM posts p WHERE p.current_revision = post_revisions.id)
      message: "This revision is live. Create a new revision and switch to it."
  schema:
    type: object
    required: [post, body]
    properties:
      post: { type: string, x-mantle-ref: posts }
      body: { type: string }
```

- `when` true means locked. It reads the existing row only (like RLS `USING`); new rows stay with `checks`. `on` lists `update` and/or `delete`; names are unique per Schema.
- A caller's update or delete of the Schema gets `AND NOT (<when>)` in its WHERE, beside scope and the version check, so the write stays one atomic statement. Several locks are ANDed. A NULL `when` refuses the write: a lock fails closed. So `when: body = 'keep'` also locks a row whose `body` is NULL; write `body IS NOT NULL AND body = 'keep'` to lock only the rows that hold the value. An `ON CONFLICT DO UPDATE` carries the `update` locks too, as a set op: an upsert whose conflicting row is locked leaves it unchanged and returns no row for it, like `DO NOTHING`; use a row-classified `UPDATE` to get `CONFLICT` `kind: "lock"`.
- It applies to every caller-facing write: Admin's generic patch and delete (which the Admin MCP App and WebMCP reach through the same routes), caller-mode SQL Procedures' `UPDATE`/`DELETE` of the locked Schema (over REST, MCP or a direct call), the generated publishing transitions (`<schema>.publish` / `.unpublish` / `.archive`, which carry the `update` locks) and Stores bound to a caller (`store(db, caller)`, a ref handler's `ctx.store`). Only a trusted write (the system caller, a system Store, the TTL sweep) bypasses it: the maintenance escape hatch, visible in code review.
- A refused write is `CONFLICT` with `kind: "lock"` and `{ schema, verb, lock, message }` ([diagnostics](diagnostics.md)). When the write changed no row, one read of the row as the caller sees it classifies the failure: a missing or invisible row stays `kind: "row"`.
- `when` allows the Schema's own columns, constants, comparisons (`=`, `<>`, `<`, `>`, `<=`, `>=`, `IN (…)`), `AND`/`OR`/`NOT`, `IS [NOT] NULL` and `[NOT] EXISTS (SELECT … FROM <declared Schema> [alias] WHERE …)`. It calls no function (`now()`, `auth.*`, aggregates, windows) and reads no `input.*`, so it holds the same for every caller and request. Inside a subquery every column is qualified: `p.current_revision` for the subquery's Schema, `post_revisions.id` for the locked row (an unqualified `id` would silently read `posts.id`). A subquery reads one Schema, without join, `WITH`, `GROUP BY`, `ORDER BY`, `LIMIT` or `DISTINCT`, and its alias may not hide the locked Schema's name. `when` is one expression: a trailing `ORDER BY`, `GROUP BY` or `LIMIT` is refused. The compiler gives each subquery relation a reserved `_mantle_lock_<n>` alias, so the alias of a write the lock guards can never capture its references (relation aliases starting with `_mantle` are refused in authored SQL).
- Subqueries read the stored rows, without the reader's scope, publishing filter or TTL: a referencing row the caller cannot see still locks.
- **Concurrency.** The lock is a predicate on the write's database snapshot, not a lock on every row its subquery reads. On PostgreSQL READ COMMITTED, a concurrent change in another Schema can make a cross-row `EXISTS` condition true after an UPDATE has already passed that check. For a publication guarantee across editors, the [revisions recipe](../guides/revisions.md) first CAS-seals the revision's own row and locks on that stored seal; its parent pointer changes only after sealing succeeds. A transaction around the pointer change alone does not serialize unrelated autocommit edits.
- Admin knows before the edit: its editor and list reads evaluate each lock per row, and each entry carries `locks: { update, delete }` (per verb, the holding lock's `{ lock, message }` or `false`), so Save, Delete and transitions are disabled with the message ([native Admin](../guides/native-admin.md)). On a publishing Schema the draft-only rule shows there too, as the implicit lock `publishing`, after any declared lock on the same verb. The write's WHERE remains the authority.
- **Index rule.** Locks are index-proven reads, like [paged Views](#index-prefixes-for-paged-views): every guarded write runs them. Each `EXISTS` needs an equality (`=` to the locked row's column, an outer subquery's column or a literal, or `IN (<literals>)`) among its top-level `AND` terms on the first column of a declared index, unique index or `id` of its Schema. The example needs `indexes: [[current_revision]]` on `posts`; otherwise generation fails with `LOCK_INDEX_MISSING`, naming the index to declare. A condition on the locked row's own columns needs no index. An `OR` of correlations is not index-proven: split it into separate locks.

### Transition checks

`transitionChecks` enforces named `BEFORE UPDATE` row-transition invariants comparing `OLD.<column>` and `NEW.<column>` inside the database on every `UPDATE` — across Store writes, Admin generic edits, SQL Procedures, and trusted system writes (ADR-0048).

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: purchase_orders }
spec:
  title: Purchase orders
  lifecycle: operational
  schema:
    type: object
    additionalProperties: false
    required: [orderState, amount]
    properties:
      orderState: { type: string, enum: [draft, approved, paid, closed] }
      amount: { type: integer, minimum: 0 }
      notes: { type: string }
  transitionChecks:
    - name: closed-is-terminal
      when: "OLD.orderState IS DISTINCT FROM 'closed' OR NEW.orderState = 'closed'"
      message: "Closed orders cannot be reopened."
    - name: amount-immutable-after-paid
      when: "OLD.orderState NOT IN ('paid', 'closed') OR NEW.amount IS NOT DISTINCT FROM OLD.amount"
      message: "Order amount cannot change after payment."
```

- Each entry has `{ name, when, message }`. `name` matches `/^[A-Za-z][A-Za-z0-9_-]*$/`, is unique case-insensitively per Schema, and may not start with `_mantle`.
- `when` must be a statically boolean expression over `OLD.<col>` and `NEW.<col>` on this Schema (`checks` functions `lower`, `upper`, `length`, `abs`, comparisons, `IS [NOT] DISTINCT FROM`, `IS [NOT] NULL`, `IN`, `BETWEEN`, `COALESCE`, `CASE`, integer `+`/`-`). Subqueries, `CAST`, `auth.*`, `input.*`, `_rid`, floating-point/decimal binary arithmetic, untyped `NULL` in simple `CASE`/`IN`/`BETWEEN`, and JSON equality/ordering comparisons are refused; native temporal columns (`created_at`, `updated_at`) are permitted only in `IS [NOT] NULL` and `IS [NOT] DISTINCT FROM`. PostgreSQL pins `lower`/`upper` to `COLLATE pg_catalog."C"` to match SQLite's ASCII folding, and text ordering (`<`, `>`, `BETWEEN`) follows column collation (`COLLATE "C"` in Mantle's initial PostgreSQL DDL, matching SQLite `BINARY`).
- **Fail-closed on NULL.** Both SQLite/D1 and PostgreSQL evaluate `(<when>) IS NOT TRUE`, so `FALSE` and `NULL` both abort the `UPDATE` and map to `CONFLICT` with `fields: { kind: "check", schema, check: "<name>" }`. Use `IS [NOT] DISTINCT FROM` when comparing nullable columns.
- **Target hashes.** Read-only Views on the Schema keep their existing `targetHash`; only writer targets that can mutate the Schema include `transitionChecks` in their behavior hash.
- Changing, renaming, or removing a transition check updates `generated/schema.sql` and requires a [migration](../guides/migrations.md#transition-checks-and-database-event-triggers).

`localized` and `translates: { parent, on }` declare a translation child. Parent visibility and publication are retained, with matching scope where needed. Locale values stay plain strings.

### Erasure

`erasure` says what [account erasure](../guides/account-erasure.md) does to the Schema's rows: `{ action: delete }`
(owner-scoped: rows the subject owns go, and the subject's `author_id` on other owners' rows is cleared; otherwise rows
the subject authored go), `{ action: detach, anonymize: [field, ...] }` (`author_id` and the listed fields become NULL;
not on an owner-scoped Schema, whose owner column is NOT NULL; only fields that are not `required` and not scope columns)
or `{ action: retain, reason: "..." }` (rows stay; describe reports the reason). A Schema that a database Trigger copies
on UPDATE or DELETE accepts only `retain`, and so does a Schema such a Trigger fills from a Schema that does not
`retain`. A translation of a Schema erased by `delete` declares `delete` too.

Rows that point at rows erasure deletes are declared next to `action`, over `x-mantle-ref` fields of the same storage
type, to `id` or to a single-field unique key that is unique as stored: storage prefixes a scoped Schema's unique
indexes with the scope columns the key is not, so such a key is refused when that adds the owner column, and needs the
referencing Schema to partition by the same user field for each partition column it adds (the join then matches those
columns too):

- `follow: [field, ...]`: a row whose field matches a row the plan deletes gets this Schema's action too, recursively.
  For `detach` such a row keeps `author_id`; that field and the `anonymize` fields become NULL, so the field must be
  nullable and not also in `anonymize`. When both Schemas partition by the same user field, the partition columns must
  match too. Not on an owner-scoped Schema; followed references form no cycle.
- `ignore: { field: "reason" }`: the link does not decide erasure; the row goes only if it matches otherwise.

Both point only at Schemas whose action is `delete`, and only `delete` and `detach` take them. Every reference of a
`delete` or `detach` Schema into a `delete` Schema is in one of the two. Generate warns about each Schema without
`erasure` and each uncovered reference; the app offers erasure only when there are none. Invalid declarations fail with
`SCHEMA_ERASURE_INVALID`, and so does a `transitionChecks` entry that can never hold once erasure sets its columns to
NULL (`NEW.request = OLD.request` on a followed `request`): every erasure would fail. Allow the NULL
(`… OR NEW.request IS NULL`).

## Indexes, checks and search

Indexes are ordered composite scalar/native columns. A paged View's `ORDER BY` must match an index on the base Schema after any fixed equality prefix ([index prefixes](#index-prefixes-for-paged-views)), ending with `id` as the tiebreak: `ORDER BY created_at DESC, id DESC` needs `indexes: [[createdAt, id]]` (generation reports `Missing index for ORDER BY ...` otherwise). Required operational fields are NOT NULL; publishing drafts may be incomplete. Store sortable types use indexed/non-null columns, with explicit nullable published_at support.

### Index prefixes for paged Views

Only equality fixes an index prefix: `col = input.x`, `col = 'literal'` and an `= auth.uid()` scope or restrict. A user-field term (`region IN auth.user('region')`, as a `scope` or `restrict`) binds a set of values, so it never fixes a prefix, even when the caller holds one value or `{ all: true }`: the statement is prepared for a set, and an `ORDER BY` after that column would read and sort all of the caller's rows on every page. With `scope: "region IN auth.user('region')"`, `indexes: [[region, orderNo, id]]` and `ORDER BY orderNo`, generation refuses the View, names the bounded order and links here. The bounded ways:

- `ORDER BY region, orderNo`, served by the same index: rows come back grouped by region. `region DESC, orderNo DESC` reads it backwards; on PostgreSQL confirm with `EXPLAIN` that no Sort remains. Every column added to the `ORDER BY` must be non-null and nameable in SQL; a `publishing` Schema field other than a user-field scope column can be null, and the `scope` owner column cannot be named, so the refusal then says this order is unavailable.
- A View input bound with equality, `WHERE region = input.region ORDER BY orderNo`: the input fixes the prefix, and the scope still applies. Every set-bound column before the ordered ones needs its own equality.
- For `{ all: true }` callers, an index on the equality-fixed columns, then the ordered columns, then `id`: `[orderNo, id]` here, `[tier, orderNo, id]` with `WHERE tier = input.tier`. It is not bounded for scoped callers, who scan the index and filter, and it does not help a View with any `restrict`, which [`{ all: true }` never lifts](view.md#restrict).

A restrict OR-clause (`author_id = auth.uid() OR orgId IN auth.user('ownerOrgIds')`) fixes no prefix either, not even its `= auth.uid()` term: neither engine reads such an OR in index order (SQLite scans and sorts; PostgreSQL ORs two bitmap index scans and sorts every match), even when each column has its own index. With `indexes: [[orgId, title, id]]` and `ORDER BY title, id` generation refuses the View and names the ways: an equality input on the leading column (`WHERE orgId = input.org`), after which the clause filters a bounded range, or an index on the ordered columns, `[title, id]`, which every caller reads in order and filters. When a user-field scope also binds a column before the ordered ones to a set (`[region, orgId, title, id]` under `scope: "region IN auth.user('region')"`), the refusal names it too: the equality way needs an input on each of them. An OR written in the View's own SQL (`WHERE orgId = input.org OR …`) fixes no prefix either and gets the same guidance.

Declaring both indexes does not make one View bounded for every caller. System (trusted) reads drop scope terms, so a scope-first index such as `[owner, at]` is not a proved range scan for them.

`uniqueIndexes` accept declared fields only, never native entry columns such as `authorId`. For per-member uniqueness, declare a required string `member` field, write `member: caller.subject` in a handler, and use `uniqueIndexes: [[member, orderNumber]]`; do not take `member` from client input.

Publishing fields may be NULL in drafts even when required, so they cannot be View paging keys. Store accepts `published_at` ordering, but View paging rejects it. Use `ORDER BY id`, or keep the business date in an operational Schema as an indexed, required non-null field. See [View paging](view.md#results-and-paging).

`checks` are restricted SQL expressions over the table's columns, emitted in initial DDL. Native databases enforce them; bare database errors are not automatically mapped to input-validation failures. `searchableFields` defaults to none: Store and Admin list search then match the exact id only, and Admin's search box says so. Name the fields people search by, such as the list `primaryField` or a `title`; with Admin selected, `mantle generate` warns when a Schema has no `searchableFields` but has such a field that could be one (a plain string, not a date, date-time or reference). Searchable fields must be plain string fields. SQLite/D1 emit FTS5 trigram tables and maintenance triggers; PostgreSQL uses ILIKE. Short SQLite terms use LIKE. Store search additionally matches exact id and combines with row policy.

The runtime never creates, alters or checks tables. Initial DDL is for an empty database. Changed fields, checks, indexes and search DDL require [agent-owned native migrations](../concepts/runtime-and-adapters.md#schema-installation-and-migrations), written from the diff of `schema.sql` ([schema migrations](../guides/migrations.md)), including explicit data migration for destructive/type changes. Mantle drops nothing.

### A value unique across all owners

A scoped Schema's unique indexes start with its scope columns, so uniqueness is per owner or partition
(ADR-0046); there is no global flag. A value
that must be unique across all owners, such as a custom hostname or a public handle, gets an unscoped registry Schema
whose unique index is the global namespace. Only the Procedures that write the scoped row write the registry, in the
same program, so both commit or neither does; on D1 the program is one batch.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: domains }
spec:
  title: Domains
  lifecycle: operational
  scope: "owner = auth.uid()"
  uniqueIndexes: [[owner, hostname]]
  indexes: [[owner, hostname, id]]
  schema:
    type: object
    required: [owner, hostname]
    properties:
      owner: { type: string }
      hostname: { type: string, minLength: 1, maxLength: 253 }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: hostnames }
spec:
  title: Hostname registry
  lifecycle: operational
  uniqueIndexes: [[hostname], [domainId]]
  schema:
    type: object
    required: [hostname, domainId]
    properties:
      hostname: { type: string, maxLength: 253 }
      domainId: { type: string }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: claim-hostname }
spec:
  description: Add a hostname. Refused (409) when anyone already holds it.
  requires: { auth: { all: [ctx.user] } }
  input:
    type: object
    additionalProperties: false
    required: [hostname]
    properties:
      hostname: { type: string, minLength: 1, maxLength: 253 }
  output: { type: object }
  handler:
    sql: |
      INSERT INTO domains (hostname) VALUES (input.hostname) RETURNING id;
      INSERT INTO hostnames (hostname, domainId) SELECT d.hostname, d.id FROM domains d WHERE d.hostname = input.hostname
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: rename-hostname }
spec:
  description: Change a domain's hostname at the version you read. Refused (409) when anyone holds the new one.
  requires: { auth: { all: [ctx.user] } }
  input:
    type: object
    additionalProperties: false
    required: [id, expectedVersion, hostname]
    properties:
      id: { type: string }
      expectedVersion: { type: integer }
      hostname: { type: string, minLength: 1, maxLength: 253 }
  output: { type: object }
  handler:
    sql: |
      UPDATE hostnames SET hostname = input.hostname
        WHERE domainId IN (SELECT d.id FROM domains d WHERE d.id = input.id AND d.version = input.expectedVersion);
      UPDATE domains SET hostname = input.hostname WHERE id = input.id AND version = input.expectedVersion
        RETURNING id, version
---
apiVersion: cms.mantle.aotter.net/v2
kind: Procedure
metadata: { name: release-hostname }
spec:
  description: Remove a domain and free its hostname for anyone.
  requires: { auth: { all: [ctx.user] } }
  input:
    type: object
    additionalProperties: false
    required: [id]
    properties:
      id: { type: string }
  output: { type: object }
  handler:
    sql: |
      DELETE FROM hostnames WHERE domainId IN (SELECT d.id FROM domains d WHERE d.id = input.id);
      DELETE FROM domains WHERE id = input.id RETURNING id
```

- **Claim.** The first statement inserts the caller's row. The second copies hostname and id into the registry from
  the scoped row the caller can read, never from input. A hostname another owner holds fails the registry's unique
  index: `CONFLICT` (409) with `kind: "unique"` and the message `A unique constraint of the Schema was violated.`, and
  the scoped insert rolls back. The refusal names no owner or row.
- **Rename.** The registry row follows its domain by `domainId`. A held name is the same `CONFLICT`; a stale
  `expectedVersion` changes neither row and is `CONFLICT` `kind: "row"`.
- **Release.** The registry row goes first, selected through the domain the caller can read, then the domain. An id
  the caller cannot see is `CONFLICT` and deletes nothing.

With a field scope (`orgId IN auth.user('orgIds')`) the claim takes `orgId` as input
([field scope](#field-scope)) and the registry statements stay the same. What stays disclosed is existence: anyone who
may claim learns that a value is taken, not by whom. Bound claim attempts per caller if that matters
([quotas](../guides/sql-patterns.md#per-caller-quotas-a-handler-answers-429)). The registry holds only while every
write of `domains.hostname` goes through these Procedures: a Store write, Admin's generic create or patch, or another
Procedure that sets `hostname` bypasses it. Name `hostnames` in no other Procedure or View: it is unscoped, so a
Procedure that wrote it directly could change another owner's entry.

## Admin uiSchema

A property marked `readOnly: true` in the JSON Schema is server-maintained (a counter, a total): Admin's generic create stores its `default` whatever the input says, Admin edits ignore it, and only Procedures (or server code through the Store) change it afterwards. JSON Schema defaults are applied by Admin's generic create only, not by the Store or the database: initial DDL emits no `DEFAULT` for a field, so server code through the Store and a SQL Procedure that inserts the row set the field themselves. A root `readOnly: true` makes the whole Schema read-only in Admin: a generic Admin write is refused with 403 `AUTH_DENIED` (not a 409 version conflict).

`default` does not make a column NOT NULL; `required` does (in an `operational` Schema). For a server-maintained value that is never NULL, list it in both, `required: [name, total]` with `total: {type: integer, readOnly: true, default: 0}`: initial DDL declares `total` NOT NULL, Store and View row types read it as `number` rather than `number | null`, Admin's create still fills the default when the client omits it, and the Store's insert type requires server code to pass it. Without `required` the column stays nullable, and an INSERT that omits it stores NULL. Adding `required` to an existing table is a [migration](../concepts/runtime-and-adapters.md#schema-installation-and-migrations): backfill NULLs, then add NOT NULL once no deployed code still writes the table without the field ([order with a deploy](../guides/migrations.md#order-with-a-deploy)).

`fields.<name>.widget` selects a built-in control (`textarea`); `list.primaryField`, `list.columns` and enum `filterField` select list presentation (operational Schemas only; a publishing Schema's list shows its title field and status); `nav.parentField` chooses the parent a child folds under (required when two or more required `id` references exist) and `nav.standalone` lists the child in the sidebar; `nav.group/order/hidden` place it in the sidebar ([sidebar](../guides/native-admin.md#sidebar)). `list.columns` must not repeat `list.primaryField` or itself (`SCHEMA_UI_INVALID`). Generation validates these against declared fields/indexes. Components that render a field, cell or record aside are not manifest references: they live in `defineAdmin` ([customising Admin](../guides/native-admin.md#customising-admin)), and a manifest that still names one (`widget: <extension>/<contribution>`, `widget` `options`, `list.cells`, `panels`) is refused. JSON Schema root `schema.readOnly: true` disables generic Admin writes, not declared Procedures; `uiSchema.readOnly` is rejected with `SCHEMA_UI_INVALID`. `x-mantle-ref` relates a field to another Schema id or single-field unique field. It is not a foreign key: the database does not check that the referenced row exists, and deleting that row leaves the reference dangling. Check existence in the write (a JOIN or `EXISTS` in the Procedure, with `onNoRows: conflict` on its step when a missing parent must be a 409) and guard deletes with `NOT EXISTS` ([SQL patterns](../guides/sql-patterns.md)).

A property's `x-mcp-hint` tells Admin, MCP Apps and agents how a value reads: `money-minor` is an integer of minor
units shown as an amount, `timestamp-ms` an integer of epoch milliseconds shown as a date and time, and `quantity` a
count or whole amount shown with digit grouping in the viewer's language (`impressions: { type: integer, x-mcp-hint:
quantity }` shows `900,000` in lists, records and operation snapshots; the input keeps plain digits). An integer
without a hint is shown as it is stored, since years, codes and sort orders read wrong when grouped.

See [Admin](../guides/admin-ui.md) and [diagnostics](diagnostics.md).

### Field scope

`scope` is one predicate of terms joined by `AND` only (OR is refused: insert auto-fill, never-SET scoped columns and partitioned uniqueness need every term on every row; a View or Procedure [`restrict`](view.md#restrict) accepts OR): at most one `<column> = auth.uid()` and any number of `<column> IN auth.user('<field>')`, for example `scope: "tenant = auth.uid() AND region IN auth.user('region')"`. Scoped columns are required, non-null, and lead an index. The scope protects every SQL relation, Store, REST/MCP and native Admin access.

A caller whose value for a field is `{ all: true }` drops that field's term only; the other terms still apply. Generated SQL holds one statement per target and selects the form for each caller at run time; values are always bound parameters. Neither roles nor the admin layer widen a field scope or a translation parent's visibility. A Schema whose `x-mantle-ref` points to a field-scoped Schema must carry the same scope terms.

For inserts, one allowed partition autofills a missing value; multiple values require an explicit allowed partition, and missing/empty values fail with `AUTH_DENIED`. Callers holding `{ all: true }` and system callers always provide an explicit partition. A Procedure `INSERT … VALUES` follows the same rule for user callers, checked before any SQL runs: leave the partition column out to autofill a caller's single value, or take it from an input declared with the column's own type (`VALUES (input.region, …)`) or a matching literal, which must be inside the caller's set; any other expression there is refused. A Procedure that callers holding several values or `{ all: true }` use, such as an Admin create action, takes the partition as an optional input. `INSERT … SELECT` into a field-scoped Schema, and an insert into a Schema the target `restrict`s, run only for system callers, which this check does not cover: they name the partition themselves; use the scoped Store for user writes there. The partition is never writable through SET, including upsert and native Admin patch. An excluded id behaves like a missing row: reads return not found; Store update/delete and row-classified Procedure UPDATE/DELETE affecting zero rows return HTTP 409 (`CONFLICT`). Native Admin's visible-row pre-read returns 404 for either id. SQLite binds a JSON array; PostgreSQL binds a quoted, escaped array. Public Views over field scope warn that anonymous callers are refused.

#### References to a scoped Schema

A non-null `x-mantle-ref` value that points to a scoped Schema (field or owner scope) must name a row of that Schema the caller can read, matched on `id` or on the object form's `field`, and that row must have the same value as the child for every scope field the two share (`ADR-0034`: a reference between scoped Schemas stays inside one owner or partition). A Store insert or update, a Procedure `INSERT … VALUES`, `UPDATE … SET` or `DO UPDATE SET`, and native Admin's generic create and patch check it in the same statement; a missing, unreadable or other-partition parent behaves like a missing row: a single-row statement returns HTTP 409 (`CONFLICT`), and an `ON CONFLICT` insert or a set update writes nothing for that row. A caller holding several values or `{ all: true }` can still not point a child in one partition at a parent in another. `INSERT … SELECT` that writes such a reference runs only for system callers. A caller's `UPDATE … SET` or `DO UPDATE SET` of such a reference takes no subquery, which could read the parent's columns as its own. Trusted writes (`store(db, caller)` or a ref handler's `ctx.store` with a system caller, `{ kind: "system", reason }`) are not checked, like the other row rules. NULL is always allowed; deleting a parent does not touch its children.

## Reserved entry columns

Every Schema row has native columns that a Schema must not declare as data properties: `id`, `status`, `version`,
`createdAt`, `updatedAt` and `authorId` (SQL `id`, `status`, `version`, `created_at`, `updated_at`, `author_id`).
Use a domain name for your own fields (`requestStatus`, `submittedAt`). Views read native columns and `spec.indexes`
can index them without declaring them; `uniqueIndexes` cannot include them. `status` and `published_at` belong to
the publishing lifecycle; `version` backs `expectedVersion`; `author_id` is the verified creator used by
`restrict: { <schema>: "author_id = auth.uid()" }`.

A seed or other SQL that inserts rows outside Mantle (`wrangler d1 execute --file seed.sql`) sets the native columns
itself. Procedures and the Store fill every one of them for you; prefer them for fixtures. The Store accepts no
value for these columns or the scope column, for any caller: it sets them itself, so SQL is also the only way to keep
their existing values.

| Column | SQLite and D1 | PostgreSQL | If the SQL omits it |
|---|---|---|---|
| `id` | text, unique | text, unique | the insert fails |
| `version` | integer, `1` for a new row | `int8` | `1` |
| `created_at` | integer microseconds since the Unix epoch (`1767225600000000` is 2026-01-01T00:00:00Z) | `timestamptz` | the insert fails |
| `updated_at` | integer microseconds, like `created_at` | `timestamptz` | SQLite and D1 store `0`, which Admin shows as 1970-01-01; PostgreSQL stores `now()` |
| `author_id` | the creator's Better Auth user id, or `NULL` | the same | `NULL`: `restrict: { <schema>: "author_id = auth.uid()" }` shows the row to no member |
| `status` (publishing) | `'draft'`, `'published'` or `'archived'` | the same | `'draft'` |
| `published_at` (publishing) | integer microseconds when `status` is `'published'`, otherwise `NULL` | `timestamptz` or `NULL` | `NULL` |
| scope column (owner or field scope) | the field the `scope` names (`owner` in `owner = auth.uid()`), text, not null | the same | the insert fails |

### Seed in bulk

For a performance pass, seed the local database the dev server uses (`wrangler dev` on D1, your own PostgreSQL), not
the one a test harness starts and discards. Generate the rows in the database instead of sending each one: local D1
refuses a statement larger than about 100 KB (`SQLITE_TOOBIG`), so a long `INSERT … VALUES` list fails where one
generating statement does not. On SQLite and D1, a recursive CTE counts the rows:

```sql
-- seed.sql: 100,000 events, one hour apart (date-time fields are integer microseconds on SQLite and D1)
INSERT INTO events (id, version, created_at, updated_at, title, startsAt, capacity, seats_taken, closed)
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
SELECT 'seed-' || i, 1, 1767225600000000 + i, 1767225600000000 + i, 'Event ' || i,
  (1767225600 + i * 3600) * 1000000, 50, 0, 0 FROM n;
```

Apply it with `wrangler d1 execute DB --local --file seed.sql` (`DB` is the binding in `wrangler.jsonc`). On
PostgreSQL write `FROM generate_series(1, 100000) AS i` instead of the CTE, use `now() + i * interval '1 hour'` for the timestamps, and run
it with `psql -f seed.sql`. Seed related tables the same way, choosing parent ids by `i` (`'seed-' || (i % 5000 + 1)`).

Units differ by table: entry timestamps (`created_at`, `updated_at`, `published_at` and declared `date-time` fields)
are microseconds on SQLite and D1, while the optional media library's `media_assets.created_at` is epoch
**milliseconds** on every dialect ([media](../cloudflare/media-r2.md)). A declared `date` field is integer days since
1970-01-01 on SQLite and D1. [Seed data](../guides/local-testing.md#seed-data) shows a complete seed for each dialect.
