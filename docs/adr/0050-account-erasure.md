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
   - `delete`: on an owner-scoped Schema, rows whose owner column is the subject are deleted, and the subject's
     `author_id` on rows other users own is cleared; otherwise rows the subject authored are deleted.
   - `detach`: `author_id` and every `anonymize` field become NULL. The owner column is `NOT NULL`, so an owner-scoped
     Schema accepts only `delete` or `retain`. `anonymize` may name only declared fields that are not `required` and
     not scope columns.
   - `retain`: rows stay; `reason` is required and describe reports it.
   - Nothing is implicit. Generate warns about every Schema without `erasure` and suggests `delete` (owner-scoped) or
     `detach`. The application supports erasure only once every Schema declares it, so an upgrade never authorizes
     deletion by itself.
2. **Database triggers.** A Schema that is the source of a database-event Trigger
   ([ADR-0048](0048-database-triggers-and-transition-checks.md)) on UPDATE or DELETE could copy `OLD` values elsewhere;
   it accepts only `retain` in this version. Compile names the Trigger.
3. **The plan is visible before anything runs.** Compile keeps `erasure` beside `plan.schemas`, so declaring it changes
   no target hash. `describe` reports `erasure: { contract: 1, planHash, schemas: [{ schema, action, columns,
   anonymize?, reason? }] }`, ordered by Schema name, only when every Schema declares it. `planHash` is the SHA-256 of
   the canonical `{ contract, schemas }`; `diffApp` reports a change to it as `id: "erasure"`. Schemas have no foreign
   keys between them, so the order is only for determinism. A publishing Schema keeps drafts and published rows in one
   table, so one statement covers both. Detached rows get `version + 1` and a new `updated_at`.
4. **Generated `erasure.ts`, `eraseSubject(db, subject, { requestId, onErase? })`.**
   - The first statement claims `requestId` in `_mantle_erasure` and stores each Schema's counts, computed in SQL; the
     deletes and updates follow in the same transaction (a D1 batch). The table is in generated `schema.sql`; an existing
     database adds it with a migration.
   - A repeated `requestId` returns the stored receipt `{ requestId, planHash, schemas: { name: { deleted, detached } },
     completedAt }`, so a crash after commit never reads as zero counts. The receipt holds no subject.
   - `onErase({ subject, requestId })` handles data outside the database. It runs after the SQL commits; `completedAt`
     is set when it returns, and a retry with the same id runs only `onErase`. It must be idempotent.
   - A request id is not bound to a subject: a caller never reuses one for another subject.
5. **Host erasure contract v1.** In gateway mode, `ctx.props.mantleErasure = { v: 1, tenant, subject, requestId,
   planHash }`, answered by the generated `erasure({ gateway, db, onErase? })` route as a POST.
   - Validated strictly, like `hostCaller`: an unknown key, a wrong `v` or a tenant mismatch is `412 HOST_CONTRACT`; a
     `planHash` that is not the app's is `412 ERASURE_PLAN_MISMATCH`.
   - Sent together with `mantle`, or to an entry without gateway mode, it is `412 HOST_CONTRACT`. `forwarded()` and
     `gatewayCaller` learn the key, so every other gateway entry refuses it.
   - 200 carries the receipt; any other status is retried with the same `requestId`.
6. **Self-service and every other deletion path.** `accountDeletion(erase, options)` (from `@aotter/mantle/auth/identity`)
   returns Better Auth `user.deleteUser` options; confirmation stays Better Auth's (an emailed link or a fresh session).
   `identity.deleteUser`, `revokeInvite`, the raw `/admin/remove-user` route and self-service deletion share one removal:
   authorization first, then the last-admin check, then the user's sessions end and the user is banned, then `erase` runs
   with request id `account:<id>`, and only then does Better Auth remove the identity and Mantle its email-keyed OTP proofs.
   If erasure fails, the user stays fenced and the identity stays.

## Consequences

- A fenced user cannot sign in, so a failed self-service deletion is retried through an admin deletion path; the fixed
  request id makes that retry resume where the first stopped.
- `author_id` has no index; erasure scans each Schema once. An application with large tables adds one.
- A Schema `check` or transition check that a detach would break fails the erasure loudly; the application fixes the
  check or chooses another action.
- The receipt table keeps request ids and counts only. Backups are the application's: a restore must replay erasures.
- What leaves the database is the application's: object storage through `onErase`, and recipients it sent data to.
