# ADR-0050: Account erasure

**Status:** Accepted (issue #2300).

**Date:** 2026-12-17

**Amends:** [ADR-0001](0001-four-atom-manifest-model.md) (adds the closed `Schema.spec.erasure` key to the v2 grammar),
[ADR-0008](0008-structured-diagnostic-shape.md) (adds `SCHEMA_ERASURE_INVALID`),
[ADR-0046](0046-roles-and-user-fields.md) (adds the host erasure contract v1 beside host contract v1), and
[ADR-0032](0032-store-centric-core-and-service-contract.md) (corrects how `deleteUser` works).

**Non-goals:** media ownership (files go through `onErase`), data export, grace periods, automatic or scheduled
deletion, and erasure of anything a host keeps outside the application.

---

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
   - A request id is bound to its subject and plan. The fingerprint is HMAC-SHA-256 of the subject keyed by the request
     id: equal subjects under different requests do not match, and no key has to be kept (a guessable subject id can
     still be confirmed by guessing). Reusing an id for another subject is `412 ERASURE_REQUEST_REUSED`; under another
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
   - Self-service deletion (`beforeDelete`, after Better Auth has checked the confirmation) and `identity.deleteUser`
     (after its `user:delete` and self checks; `revokeInvite` uses it) prepare the removal, outside Better Auth's
     deletion transaction:
     - Fence: ban the user with `banExpires` cleared and a fresh random nonce in `banReason`, in one statement whose
       last-admin guard refuses the last admin (so two concurrent removals cannot both pass); read the ban back and
       record the fence in a verification row only server code writes. A fence holds while the user is banned with that
       reason and unchanged since; if an admin unbanned, re-banned or changed the user, the next attempt fences again.
     - End the user's sessions and run `erase` under the request id `account-<first 16 of the plan hash>-<fence
       nonce>` (the nonce is random; `eraseSubject` binds the id to its subject and plan): a retry under the same fence resumes, a new fence runs the SQL again, so rows
       written while the user was reactivated go too. `erase` must return the completed receipt for that request id and
       plan; Mantle checks it.
     - Remove the email-keyed OTP proofs (so a hook failure after its user delete, on D1, cannot leave them), then
       record short-lived evidence of the completed request.
   - Better Auth's user delete hook, inside its deletion transaction and through its own adapter, deletes an identity
     only when the fence still holds and the evidence names that fence's request id; otherwise `409 ERASURE_REQUIRED`.
     No field an admin can set counts as evidence. The hook then deletes the user row itself, in one statement that
     requires the fence's ban (`banned`, the nonce reason and the fence's `updatedAt`); sessions and accounts follow by `ON DELETE CASCADE`. D1
     has no transaction between the hook and Better Auth's own delete, so a change in between (an unban) makes that
     statement delete nothing: the identity stays and the deletion fails with `409 ERASURE_FENCE_STALE`; the next
     attempt bans and erases afresh. An admin who copies the nonce reason and re-bans within the same millisecond as the
     fence's own write keeps it valid; this residual is accepted. The hook then removes the fence and evidence rows, first, so a later
     failure leaves neither, and the email-keyed OTP proofs issued since the preparation, through Better Auth's own identifier lookup (hashed
     identifiers and secondary storage included; change-email OTPs are keyed by an address that is not stored and expire
     with their TTL). A path that skips the preparation, such as the raw `/admin/remove-user` route or
     an application `beforeDelete` that replaces the plugin's, deletes nothing.
   - If erasure fails, the user stays banned and signed out with the identity kept. The banned user cannot sign in, so
     recovery is an admin deleting the user again. This admin-only recovery is the accepted behaviour for this version.

## Consequences

- A failed self-service deletion needs an admin to finish it (decision 6).
- `author_id` has no index. Erasure reads each Schema in the claim's counts and again in its delete or update, so up
  to three scans of an owner-scoped Schema. An application with large tables adds the index.
- A Schema `check` or transition check that a detach would break fails the erasure loudly; the application fixes the
  check or chooses another action.
- The receipt table keeps request ids and counts only. Backups are the application's: a restore must replay erasures.
- What leaves the database is the application's: object storage through `onErase`, and recipients it sent data to.
