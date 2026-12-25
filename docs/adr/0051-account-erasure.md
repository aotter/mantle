# ADR-0051: Account erasure

**Status:** Accepted (issue #2300). Amended 2026-12-20 for references (issue #2312).

**Date:** 2026-12-17

**Amends:** [ADR-0001](0001-four-atom-manifest-model.md) (adds the closed `Schema.spec.erasure` key to the v2 grammar),
[ADR-0008](0008-structured-diagnostic-shape.md) (adds `SCHEMA_ERASURE_INVALID`),
[ADR-0046](0046-roles-and-user-fields.md) (adds the host erasure contract v1 beside host contract v1), and
[ADR-0032](0032-store-centric-core-and-service-contract.md) (corrects how `deleteUser` works).

**Non-goals:** media ownership (files go through `onErase`), data export, grace periods, automatic or scheduled
deletion, and erasure of anything a host keeps outside the application.

---

## Proposed amendment • application-owned erasure

Replaces decisions 1–4 and 7–9 for the next alpha. Decisions 5–6 still apply. The sections below record
the earlier implementation for migration.

The application knows which business records must survive. A trigger can copy a value without an author.
Detaching an author can also advance the optimistic lock version without creating a new publication.
Neither the reference graph nor a column list proves that erasing a person leaves an application consistent.

- As with the [schedule runner](0049-scheduled-triggers.md), Core owns the portable contract.
  Omit erasure everywhere or declare `custom` or `retain` and a reason on each Schema. The plan hash covers
  these declarations and the application implementation mode. Pin the deployed release separately.
- Generation requires one application module exporting `erase` whenever the plan exists. The CLI checks
  the export before writing artifacts, including during `--check`. Describe reads only the declaration.
- The application owns the transaction, copies, references, redaction, retention and deduplication. Its handler
  takes the database and a subject, request id and plan hash. It returns counts for every custom Schema.
  Core supplies zero counts for retained Schemas. It emits no application data mutations.
- Core persists a claim before dispatch and accepts the first valid counts using a conditional update.
  A handler can run again after a crash or during concurrent delivery. Persist business results atomically
  with the application's writes. External cleanup remains an idempotent post-handler hook.
  The existing receipt table needs no new columns. Pending claims use `pending` or `pending-hook` in
  `counts` until validated counts replace them. Only a completed receipt confirms delivery.
- The host owns confirmation, suspension, release pinning, retry and manual resolution. The response still
  follows contract v1. A receipt attests to reported work only. It cannot certify legal compliance.

Drain old requests before upgrading. The [migration guide](../handbook/guides/account-erasure.md)
covers the change. Earlier alpha declarations that requested generated SQL fail validation.

## Context

An end user could not delete their own account. An administrator's `identity.deleteUser` removed only the auth rows:
application rows kept the user's id in `author_id` and in scope owner columns, with whatever personal data sat beside it,
and nothing in the application was told. A host that keeps identities outside the application (gateway mode) had no way
to ask it to erase a subject.

Right-to-erasure practice converges on one model: the application, as controller, declares a policy for each table; the
platform runs it idempotently, revokes access first, and reports completion with a receipt that holds no personal data.

## Decision

1. **Explicit `Schema.spec.erasure`.** `{ action: delete | detach | retain, anonymize?, reason? }`.
   - Subject columns are `author_id` and the scope owner column (`column = auth.uid()`). User-field scope columns are
     not subject links.
   - `delete`: on an owner-scoped Schema, rows whose owner column is the subject are deleted. Rows another user owns
     are never deleted, even where the subject wrote them (an import, an admin edit): their `author_id` is cleared, as
     `detach` would. On a Schema without an owner column, rows the subject authored are deleted.
   - `detach`: `author_id` and every `anonymize` field become NULL. The owner column is `NOT NULL`, so an owner-scoped
     Schema accepts only `delete` or `retain`. `anonymize` may name only declared fields that are not `required` and
     not scope columns.
   - `retain`: rows stay; `reason` is required and describe reports it.
   - A translation (`translates`) of a Schema that declares `delete` must declare `delete` too. Its rows go by
     `author_id`: translations the subject wrote go; a translation of the subject's entry that another account wrote, or
     an import without an author, stays (an accepted residual).
   - Nothing is implicit. Generate warns about every Schema without `erasure` and suggests `delete` (owner-scoped, or a
     translation of a Schema erased by `delete`) or `detach`. The application supports erasure only once every Schema declares it, so an upgrade never authorizes
     deletion by itself.
2. **Database triggers.** A Schema that is the source of a database-event Trigger
   ([ADR-0048](0048-database-triggers-and-transition-checks.md)) on UPDATE or DELETE could copy `OLD` values elsewhere;
   it accepts only `retain` in this version. Rows a Trigger inserts carry no `author_id`, so erasure by author cannot
   find them: a Schema that a Trigger fills from a Schema that does not `retain` also accepts only `retain`. Compile
   names the Trigger.
3. **The plan is visible before anything runs.** Compile keeps `erasure` beside `plan.schemas`, so declaring it changes
   no target hash. `describe` reports `erasure: { contract: 1, planHash, schemas: [{ schema, action, columns,
   anonymize?, reason? }] }`, ordered by Schema name, only when every Schema declares it. `planHash` is the SHA-256 of
   the canonical `{ contract, schemas }`; `diffApp` reports a change to it as `id: "erasure"`. Schemas have no foreign
   keys between them, so the order is only for determinism. A publishing Schema keeps drafts and published rows in one
   table, so one statement covers both. Detached rows get `version + 1` and a new `updated_at`.
4. **Generated `erasure.ts`, `eraseSubject(db, subject, { requestId, onErase? })`.**
   - The first statement claims `requestId` in `_mantle_erasure` and stores the plan hash, a subject fingerprint and
     the `retain` Schemas' zero counts; each other Schema's counts follow, computed in SQL by one statement per Schema
     before its writes (D1 allows only 5 terms in a compound SELECT); the deletes and updates follow in the same transaction (a D1 batch). The
     table is in generated `schema.sql`; an existing database adds it with a migration. Every statement numbers its
     binds from 1 without gaps.
   - A repeated `requestId` returns the stored receipt `{ requestId, planHash, schemas: { name: { deleted, detached } },
     completedAt }`, so a crash after commit never reads as zero counts. Neither the receipt nor the table holds the
     subject.
   - A request id is bound to its subject and plan. The fingerprint is the SHA-256 of the request id and the subject:
     equal subjects under different requests do not match, and no key has to be kept (a guessable subject id can still
     be confirmed by guessing). Reusing an id for another subject is `412 ERASURE_REQUEST_REUSED`; under another
     plan, `412 ERASURE_PLAN_MISMATCH`. Neither runs SQL or `onErase`.
   - `onErase({ subject, requestId })` handles data outside the database. It runs after the SQL commits. A claim made
     with `onErase` stays incomplete until a call with `onErase` returns; a retry without it is
     `412 ERASURE_HOOK_PENDING` and changes nothing. A claim made without `onErase` is complete when it commits.
     `onErase` must be idempotent.
   - `eraseSubject` runs its own transaction: given a transaction handle (Mantle's, the driver's, or a SQLite database
     inside `BEGIN`) it refuses with `INPUT_VALIDATION_FAILED`, because `onErase` would run for SQL that could still
     roll back.
5. **Host erasure contract v1.** In gateway mode, `ctx.props.mantleErasure = { v: 1, tenant, subject, requestId,
   planHash }`, answered by the generated `erasure({ gateway, db, onErase? })` route as a POST.
   - Validated strictly, like `hostCaller`: a plain object with exactly these five own properties (nothing inherited, no
     symbols); otherwise, or with a wrong `v` or tenant, `412 HOST_CONTRACT`. A `planHash` that is not the app's is
     `412 ERASURE_PLAN_MISMATCH`.
   - Sent together with `mantle`, or to an entry without gateway mode, it is `412 HOST_CONTRACT`. `forwarded()` treats
     the own properties `mantle` and `mantleErasure`, and no other key, as forwarded authority; `gatewayCaller` refuses
     `mantleErasure`, so every other gateway entry answers 412.
   - The subject is any non-empty id, without the 255-character limit of request ids: the id the app writes into
     `author_id` and owner columns: a member's user id; for rows an
     admin-layer host caller wrote, `host:<id>`. A host erases both for a person who used both layers.
   - 200 carries the receipt; a 412 means stop and read describe again; any other status is retried with the same
     `requestId`.
6. **Self-service and every other deletion path.** `accountDeletion(erase, { planHash, ... })` (from
   `@aotter/mantle/auth/identity`) is a Better Auth plugin. It needs the admin plugin (it refuses to start without it)
   and turns on `user.deleteUser`; confirmation stays Better Auth's (an emailed link or a fresh session). The erase
   function is bound inside the plugin, so a copy of it keeps working.
   - Self-service deletion (after Better Auth has checked the confirmation) and `identity.deleteUser` (after its
     `user:delete` and self checks; `revokeInvite` uses it) prepare the removal outside Better Auth's deletion
     transaction: **fence** (ban the user with a fresh nonce; the last-admin guard decides in the same statement),
     **end sessions**, **erase** under a request id derived from the plan hash and the fence's nonce, check the
     receipt, remove the email-keyed OTP proofs, and **mark the fence done** for that plan. The fence is the one
     verification row only server code writes.
   - A fence holds while the user is banned by it and unchanged since. A user an admin unbanned, re-banned or changed
     gets a new fence on the next attempt, so its request id runs the SQL again and rows written meanwhile go too.
   - Better Auth's user delete hook deletes an identity only under a fence marked done for this plan
     (`409 ERASURE_REQUIRED` otherwise; no field an admin can set counts), in one statement that requires the fence's
     ban, nonce and timestamp. D1 has no transaction between the hook and Better Auth's own delete, so a fence that
     stopped holding in between leaves the identity (`409 ERASURE_FENCE_STALE`) and the next attempt starts afresh.
     A path that skips the preparation (the raw `/admin/remove-user` route, an application `beforeDelete` that
     replaces the plugin's) deletes nothing.
   - Accepted residuals: an admin who copies the nonce reason and re-bans within the same millisecond as the fence's
     own write keeps it valid; change-email OTPs are keyed by an address that is not stored and expire with their TTL.
   - If erasure fails, the user stays banned and signed out with the identity kept. The banned user cannot sign in, so
     recovery is an admin deleting the user again. This admin-only recovery is the accepted behaviour for this version.

## Amendment: references (2026-12-20, #2312)

Erasure reached a subject's rows only through `author_id` and the owner column. Rows other people wrote about those
rows (a staff note on a customer's request) stayed, with a dangling reference and the customer's data, and the plan
still counted as complete. Systems that erase by reference agree that the rule lives on the referencing side, that a
missing decision is an error rather than a default, and that coverage is a reachability property of the graph.

7. **`follow` and `ignore`.** `Schema.spec.erasure` gains `follow: [field, ...]` and `ignore: { field: reason }`; nothing
   goes on the field itself.
   - Each field has an `x-mantle-ref` to `id` or a single-field unique key of a Schema whose action is `delete`, with
     the same storage type. Storage prefixes a scoped Schema's unique indexes with the scope columns the key is not, so
     a unique key identifies one row only as stored: a key whose index adds the owner column is refused, and each
     partition column the index adds requires the referencing Schema to partition by the same user field, each pair
     joined. Partition pairs store the same type. Both lists are non-empty, a field is in at most one, and both are allowed only with
     `delete` or `detach`: a `retain` Schema's reason covers its references.
   - The rows of a Schema that erasure deletes are its direct rows (owner-scoped: owner = subject; otherwise
     `author_id` = subject) or rows whose followed field matches a deleted row of the referenced Schema, recursively.
     NULL and dangling references never match. When both Schemas partition by the same user field, the match also
     requires equal partition columns (paired by user field, as reference checks pair them; names may differ).
   - `delete` with `follow` deletes those rows. `detach` with `follow` keeps today's behaviour for direct matches and,
     for a row matched through a reference, clears the `anonymize` fields and that followed field and keeps
     `author_id`. A row matched both ways gets the union, in one UPDATE that bumps `version` once. A detach-followed
     field must be nullable, not a scope column and not in `anonymize`.
   - `follow` is refused on an owner-scoped Schema: it could delete another owner's rows. Followed references form no
     cycle; a self-follow or a longer cycle fails with the path. Invalid declarations fail with
     `SCHEMA_ERASURE_INVALID`.
   - `ignore` changes no SQL: the row is still erased if it matches directly or through a followed field, and otherwise
     the reference may dangle. Its reason is part of the plan.
8. **Coverage.** Every `x-mantle-ref` field of a `delete` or `detach` Schema that points at a `delete` Schema is in
   `follow` or `ignore`. Each one missing gets a generate warning naming the field and both choices, and the
   application offers no erasure, as for a Schema without `erasure`. Applications with uncovered references lose
   erasure on upgrade until they declare them.
9. **Plan and execution.** Each plan entry adds `follow: [{ field, schema, column, partition? }]` and
   `ignore: [{ field, schema, column, partition?, reason }]` (an ignored edge is published like a followed one, so
   retargeting it changes the hash, #2316), emitted only when declared, so an unchanged plan keeps its `planHash`; an edge or partition change changes it. Generate
   compiles each deleted-row predicate as a recursive `EXISTS` used by both the count and the write, runs a Schema
   before the Schemas it follows, and refuses, on every target, a plan whose predicates follow more than 16
   references deep or through more than 300 reference and partition comparisons, or whose statements exceed 100 KB
   (D1's limit; depth and comparisons keep SQLite's expression depth). The runtime, the receipt, the host contract, the translation and database-Trigger rules and `onErase`
   are unchanged; a failed statement still rolls the whole erasure back.

## Consequences

- A failed self-service deletion needs an admin to finish it (decision 6).
- `author_id` has no index. Erasure reads each Schema in the claim's counts and again in its delete or update, so up
  to three scans of an owner-scoped Schema. An application with large tables adds the index.
- A Schema `check` or transition check that a detach would break fails the erasure loudly; the application fixes the
  check or chooses another action.
- The receipt table keeps request ids and counts only. Backups are the application's: a restore must replay erasures.
- What leaves the database is the application's: object storage through `onErase`, and recipients it sent data to.
- A followed reference is read once per path that reaches it. An application with deep or wide reference graphs indexes
  the followed fields.
