---
description: Let a user delete their account and erase the app's data about them - a declared action per Schema, an idempotent eraseSubject with a receipt, self-service deletion and the host erasure contract.
---
# Account erasure

A user who leaves can ask for their account and their data to be erased (GDPR Art. 17). Mantle splits the work the way
erasure practice does: the application declares, for each Schema, what erasing a person does to its rows; Mantle shows
that plan before anything runs, ends the person's access first, runs the plan once per request, and returns a receipt
that holds no personal data. The decision is [ADR-0051](https://github.com/aotter/mantle/blob/v0.2.3-alpha.14/docs/adr/0051-account-erasure.md).

## Declare an action on every Schema

Each Schema gets `erasure` ([reference](../reference/schema.md#erasure)). The subject is a user id; the columns that hold
it are `author_id` (every row) and the scope owner column (`owner = auth.uid()`).

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: notes }
spec:
  title: Notes
  lifecycle: operational
  scope: "owner = auth.uid()"
  indexes: [[owner]]
  erasure: { action: delete }
  schema:
    type: object
    required: [owner, body]
    properties:
      owner: { type: string }
      body: { type: string }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: comments }
spec:
  title: Comments
  lifecycle: operational
  erasure: { action: detach, anonymize: [signature] }
  schema:
    type: object
    required: [body]
    properties:
      body: { type: string }
      signature: { type: [string, "null"] }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: invoices }
spec:
  title: Invoices
  lifecycle: operational
  erasure: { action: retain, reason: "Tax law keeps invoices for seven years." }
  schema:
    type: object
    required: [total]
    properties:
      total: { type: integer }
```

- `delete`: the person's own notes go. A note they wrote in someone else's scope stays, with `author_id` cleared.
- `detach`: comments stay, but `author_id` and `signature` become NULL. `detach` is refused on an owner-scoped Schema
  (its owner column is NOT NULL) and for a `required` field in `anonymize`. A `transitionChecks` entry still runs on
  erasure's UPDATE: one that can never hold with those columns NULL is refused at generate, so allow the NULL in it.
  Generate cannot see row state: a check that refuses the NULL only for some rows (for example once `OLD.status` is
  `approved`) fails the whole erasure for those rows, and every retry fails the same way, so allow the NULL there too.
- `retain`: invoices stay; the reason is part of the plan a host or auditor reads.

## Follow references to erased rows

Rows other people wrote about the subject's rows hold the subject's data too: a customer submits a request, and staff
add notes that quote it. The notes' author is staff, so `delete` alone would miss them. Declare the reference instead:

```yaml
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: requests }
spec:
  title: Requests
  lifecycle: operational
  erasure: { action: delete }
  schema:
    type: object
    required: [subject]
    properties:
      subject: { type: string }
---
apiVersion: cms.mantle.aotter.net/v2
kind: Schema
metadata: { name: request_notes }
spec:
  title: Request notes
  lifecycle: operational
  erasure:
    action: delete
    follow: [request]
    ignore: { reply_to: "The note it answers does not decide erasure." }
  schema:
    type: object
    required: [body]
    properties:
      request: { type: [string, "null"], x-mantle-ref: requests }
      reply_to: { type: [string, "null"], x-mantle-ref: request_notes }
      body: { type: string }
```

- `follow`: a note whose `request` points at a request erasure deletes goes too, and so does a note the person wrote.
  Following works across several hops. With `detach`, a note reached through `request` keeps its author: only `request`
  and the `anonymize` fields become NULL.
- `ignore`: the link does not decide erasure. A note goes only if it matches otherwise; the reason is part of the plan.
- Every reference into a Schema erased by `delete` needs one of the two; both point only at such Schemas, and a
  `retain` Schema needs neither. The [reference](../reference/schema.md#erasure) lists what a followed field must be.

Nothing is implicit. Until every Schema declares `erasure`, and every reference into a Schema erased by `delete` is in
`follow` or `ignore`, generate prints a warning naming each missing Schema (with a suggested action) or reference, and
the app offers no erasure: no `erasure` in [describe](../reference/describe.md), and
`generated/erasure.ts` holds only an `erasure` route that answers nothing, so an entry can mount the route before the
plan is complete. The call is refused: 412 `HOST_CONTRACT` from a Mantle boundary, or the entry's own answer (a 404)
where no boundary takes the request. Read `erasure` in describe, not the file, to learn whether the app can erase. Upgrading Mantle never turns deletion on. The [reference](../reference/schema.md#erasure)
lists the rules for database Triggers and translations.

Generate then writes the plan into `generated/erasure.ts` and adds the receipt table `_mantle_erasure` to `schema.sql`. An existing
database adds that table with a [migration](migrations.md).

## Erase a subject

`eraseSubject(db, subject, { requestId, onErase })` runs the plan as the system in one transaction (one D1 batch), on
every target. It returns the receipt:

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
    // Data outside the database. Runs after the SQL commits, and again on a retry until it returns. Idempotent.
    onErase: ({ subject }) => eraseFiles(env.FILES, subject),
  });
  // { requestId, planHash, schemas: { notes: { deleted, detached }, ... }, completedAt }
  return receipt;
}
```

- The same `requestId` returns the stored receipt. A crash after the SQL committed never reads as zero rows: the retry
  finds the stored counts and runs only `onErase`.
- A request id belongs to one subject and one plan. Reusing it for another subject is 412 `ERASURE_REQUEST_REUSED`;
  after the plan changed, 412 `ERASURE_PLAN_MISMATCH`. Neither runs anything.
- A request claimed with `onErase` stays incomplete until a call with `onErase` returns: retrying without it is 412
  `ERASURE_HOOK_PENDING`. Always pass the same `onErase` for a request id.
- On PostgreSQL a concurrent transaction can abort the erasure (`CONFLICT`, `kind: "serialization"`): nothing was
  written, so retry with the same `requestId`.
- Pass the database, not a transaction handle: `eraseSubject` runs its own transaction and refuses one it is inside.
- The receipt, and the `_mantle_erasure` table, hold counts, the plan hash and times, never the subject.
- Surviving rows (detached) get `version + 1` and a new `updated_at`, so an editor holding the old version gets a
  conflict instead of writing the old author back.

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
- **Audit records**: a Schema that must keep rows declares `retain` with its legal reason; erasure of the link to a person
  in rows that stay is `detach`.
- **Files** uploaded through media have no owner column; erase them by their storage key in `onErase`.
