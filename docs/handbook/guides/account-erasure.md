---
description: Implement account erasure in an application and connect it to the host, self-service deletion and receipts.
---
# Account erasure

The application owns its policy, transactions and retries of business operations. The host confirms the scope,
revokes access and retries delivery. Core checks the declaration, binds each request to a subject and plan, and
records the handler's counts. A receipt reports what the application returned. It cannot prove every copy was erased.

## Declare an action on every Schema

Omit `erasure` everywhere to leave the capability off. Once enabled, describe the policy on every Schema.
Use `custom` for work done by your handler, or `retain` for data intentionally kept. Both need a reason visible
to the host. Review referenced rows, database triggers, published content, external copies and backups with the owner.

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: notes }
spec:
  title: Private notes
  lifecycle: operational
  erasure: { action: custom, reason: Delete notes written by the departing member }
  schema: { type: object, properties: { body: { type: string } } }
```

Run `mantle generate cloudflare-d1 generated manifests/*.yaml --erasure src/policy.ts` and use the same arguments
with `--check`. Both commands load the trusted module and require a named function `erase`. Keep imports of
generated types type-only so first generation works. The CLI never calls the handler. Typecheck and test the app.
Programmatic generation takes `erasureModule`, an import specifier relative to the generated output.

```ts
// src/policy.ts
import type { ErasureHandler } from "../generated/erasure.js";

export const erase: ErasureHandler = async (db, { subject, requestId }) => {
  const [, , result] = await db.batch([
    db.prepare("INSERT OR IGNORE INTO note_counts (request_id, n) SELECT ?, count(*) FROM notes WHERE author_id = ?")
      .bind(requestId, subject),
    db.prepare("DELETE FROM notes WHERE author_id = ?").bind(subject),
    db.prepare("SELECT n FROM note_counts WHERE request_id = ?").bind(requestId),
  ]);
  const deleted = result!.results[0]!.n;
  if (typeof deleted !== "number") throw new Error("Missing note count");
  return { notes: { deleted, detached: 0 } };
};
```

This D1 example assumes authors own their notes and writes have stopped. Add the application receipt table in a migration:
`CREATE TABLE note_counts (request_id TEXT PRIMARY KEY, n INTEGER NOT NULL) STRICT;`.
The batch keeps the original count even if the process stops after deletion and before Core stores the result.
On another host use its transaction and durable deduplication primitives.

Return nonnegative integer `deleted` and `detached` counts for exactly the custom Schemas. Core supplies zeros for
retained Schemas. Throw on failure. Requests may overlap. The handler must be idempotent by `requestId`, including
across crashes. Core does not wrap application work in a database transaction. A retry after Core saved counts
resumes the pending external hook or returns the completed receipt.

## Migrating earlier alphas

Move `delete`, `detach`, `anonymize`, `follow` and `ignore` behavior into the application. Keep explicit retention reasons.
Implement and test the handler before changing the declaration. Drain old requests before switching plans.
Keep the existing `_mantle_erasure` table and migrate new installations from the generated DDL. Reconfirm the new
plan and release with the host. The plan hash covers declarations, not handler code. Pin the implementation separately.
Test that other people's data survives, copied data follows policy, failures can retry and published records still
resolve after detaching authors. A row's optimistic lock version can change without a new publication.

## Erase a subject

```ts
// src/erase.ts
import { eraseSubject } from "../generated/erasure.js";

/** Every object under the user's prefix, a page (up to 1,000 keys) at a time. */
export async function eraseFiles(files: R2Bucket, subject: string) {
  let cursor: string | undefined;
  do {
    const page = await files.list({ prefix: `users/${subject}/`, cursor });
    if (page.objects.length) await files.delete(page.objects.map(o => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function eraseAccount(env: { DB: D1Database; FILES: R2Bucket }, userId: string, requestId: string) {
  const receipt = await eraseSubject(env.DB, userId, {
    requestId,
    // Data outside the database. Runs after the handler succeeds, and again on a retry until it returns. Idempotent.
    onErase: ({ subject }) => eraseFiles(env.FILES, subject),
  });
  // { requestId, planHash, schemas: { notes: { deleted, detached }, ... }, completedAt }
  return receipt;
}
```

Pass the database itself. A reused request id with a different subject or plan fails. Supply the same idempotent
`onErase` on each attempt if external cleanup is required.

## Self-service deletion

With the built-in auth, add the `accountDeletion` plugin after Better Auth's `admin` plugin (it bans the user first,
and refuses to start without it). It turns on Better Auth's `user.deleteUser`; Better Auth still owns the confirmation:
an emailed link (`sendDeleteAccountVerification`) or, without it, a fresh session.

```ts
// src/auth-delete.ts
import { accountDeletion } from "@aotter/mantle/auth/identity";
import { erasurePlan } from "../generated/erasure.js";
import { eraseAccount } from "./erase.js";

export const accountErasure = (env: { DB: D1Database; FILES: R2Bucket }) =>
  accountDeletion((subject, { requestId }) => eraseAccount(env, subject, requestId), {
    planHash: erasurePlan.planHash,
    sendDeleteAccountVerification: async ({ user, url }) => {
      // AGENT: send `url` to user.email with the app's email sender.
      console.log(user.email, url);
    },
  });
```

In `src/auth.ts`, add `accountErasure(env)` to `plugins`, after `admin(...)`. The account page calls Better Auth's
`/delete-user` (the client's `deleteUser()`). Do not also set `user.deleteUser.beforeDelete`: it would replace the
plugin's, and Better Auth would then refuse every deletion.

Self-service deletion and Admin's member removal (`identity.deleteUser`, also used by `revokeInvite`) ban the user
(refused for the last admin), end their sessions and call `erase` before the identity goes; `erase` must return the
completed receipt. The request id Mantle passes is opaque and stable for one ban of one user under one plan. Remove users
through Admin or `identity.deleteUser`: the raw `/api/auth/admin/remove-user` route deletes nothing on its own (409
`ERASURE_REQUIRED`). A user unbanned while the deletion runs keeps the identity (409 `ERASURE_FENCE_STALE`); deleting
again bans and erases afresh. [ADR-0051](https://github.com/aotter/mantle/blob/v0.2.3-alpha.14/docs/adr/0051-account-erasure.md) gives the mechanism.

If erasure fails, the user stays banned and signed out and the identity stays. The banned user cannot sign in again,
so an admin finishes it by deleting the user; the same request id resumes where the erasure stopped.

## Host erasure contract

A host that keeps identities itself ([gateway mode](../reference/authorization.md#gateway-mode)) asks the application to
erase a subject with a POST whose execution context carries `ctx.props.mantleErasure`:

```json
{ "v": 1, "tenant": "example", "subject": "user-id", "requestId": "host-request-id", "planHash": "<from describe>" }
```

`subject` is the id the app wrote into `author_id` and owner columns: a member's user id, and `host:<id>` for rows the
same person wrote as an admin-layer host caller. Erase both for a person who used both layers, each with its own
request id.

Mount the generated route before every other boundary:

```ts
// src/erasure-route.ts
import { erasure } from "../generated/erasure.js";
import { eraseFiles } from "./erase.js";

export const eraseRoute = erasure<{ DB: D1Database; FILES: R2Bucket }>({
  gateway: { tenant: "example" },
  db: env => env.DB,
  onErase: async ({ subject }, env) => eraseFiles(env.FILES, subject),
});
// in fetch(request, env, ctx): const erased = await eraseRoute(request, env, ctx); if (erased) return erased;
```

- 200 carries the receipt. A 5xx is retried with the same `requestId`.
- 412 `HOST_CONTRACT`: not a plain object with exactly the five own keys, a wrong `v` or tenant, a request that is not
  a POST, `props.mantle` sent with it, or an entry without gateway mode. 412 `ERASURE_PLAN_MISMATCH`: the pinned
  `planHash` is not the app's, or the request id was claimed under another plan. 412 `ERASURE_REQUEST_REUSED`: the
  request id belongs to another subject. 412 `ERASURE_HOOK_PENDING`: the request was claimed with `onErase` and this
  entry has none. Every other gateway entry refuses `mantleErasure` with 412. Stop on a 412 and read describe again.
- The host previews the impact, and pins the plan, from `describe`'s `erasure` without calling the application.

## What stays the application's job

- **Data outside the database**: object storage, caches, search indexes. Erase it in `onErase`.
- **Recipients** the application sent personal data to (Art. 19): email providers, analytics, partners. Tell them.
- **Backups**: a restore brings erased rows back. Keep the request ids with their subjects outside the backup and
  replay the erasures after a restore.
- **change-email OTPs** are keyed by the requested new address, which is not stored; they expire with their TTL.
- **Audit records**: a Schema that must keep rows declares `retain` with its legal reason; use `custom` to detach an author.
- **Files** uploaded through media have no owner column; erase them by their storage key in `onErase`.
