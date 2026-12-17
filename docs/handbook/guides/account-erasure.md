---
description: Let a user delete their account and erase the app's data about them - a declared action per Schema, an idempotent eraseSubject with a receipt, self-service deletion and the host erasure contract.
---
# Account erasure

A user who leaves can ask for their account and their data to be erased (GDPR Art. 17). Mantle splits the work the way
erasure practice does: the application declares, for each Schema, what erasing a person does to its rows; Mantle shows
that plan before anything runs, ends the person's access first, runs the plan once per request, and returns a receipt
that holds no personal data. The decision is [ADR-0050](../../adr/0050-account-erasure.md).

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
  (its owner column is NOT NULL) and for a `required` field in `anonymize`.
- `retain`: invoices stay; the reason is part of the plan a host or auditor reads.

Nothing is implicit. Until every Schema declares `erasure`, generate prints one warning naming each missing Schema with a
suggested action (`delete` for an owner-scoped Schema, `detach` otherwise), and the app offers no erasure: no
`generated/erasure.ts`, no `erasure` in [describe](../reference/describe.md). Upgrading Mantle never turns deletion on.
A Schema that a [database Trigger](../reference/trigger.md#database-event-triggers) copies on UPDATE or DELETE accepts
only `retain`, because the Trigger could copy the erased values elsewhere.

Generate then writes `generated/erasure.ts` and adds the receipt table `_mantle_erasure` to `schema.sql`. An existing
database adds that table with a [migration](migrations.md).

## Erase a subject

`eraseSubject(db, subject, { requestId, onErase })` runs the plan as the system in one transaction (one D1 batch), on
every target. It returns the receipt:

```ts
// src/erase.ts
import { eraseSubject } from "../generated/erasure.js";

export async function eraseAccount(env: { DB: D1Database; FILES: R2Bucket }, userId: string) {
  const receipt = await eraseSubject(env.DB, userId, {
    requestId: `account:${userId}`,
    // Data outside the database. Runs after the SQL commits; runs again on a retry until it returns. Idempotent.
    onErase: async ({ subject }) => {
      const listed = await env.FILES.list({ prefix: `users/${subject}/` });
      if (listed.objects.length) await env.FILES.delete(listed.objects.map(o => o.key));
    },
  });
  // { requestId, planHash, schemas: { notes: { deleted, detached }, ... }, completedAt }
  return receipt;
}
```

- The same `requestId` returns the stored receipt. A crash after the SQL committed never reads as zero rows: the retry
  finds the stored counts and runs only `onErase`. Use one request id per subject; never reuse it for another.
- The receipt holds counts, the plan hash and times, never the subject.
- Surviving rows (detached) get `version + 1` and a new `updated_at`, so an editor holding the old version gets a
  conflict instead of writing the old author back.

## Self-service deletion

With the built-in auth, pass `accountDeletion` as Better Auth's `user.deleteUser`. Better Auth still owns the
confirmation: an emailed link (`sendDeleteAccountVerification`) or, without it, a fresh session.

```ts
// src/auth-delete.ts
import { accountDeletion } from "@aotter/mantle/auth/identity";
import { eraseAccount } from "./erase.js";

export const deleteUser = (env: { DB: D1Database; FILES: R2Bucket }) =>
  accountDeletion(subject => eraseAccount(env, subject), {
    sendDeleteAccountVerification: async ({ user, url }) => {
      // AGENT: send `url` to user.email with the app's email sender.
      console.log(user.email, url);
    },
  });
```

In `src/auth.ts`, add `user: { deleteUser: deleteUser(env) }` to the Better Auth options. The account page calls Better
Auth's `/delete-user` (the client's `deleteUser()`).

Every deletion path then runs the same steps, in this order: the caller's authorization, the last-admin check, the
user's sessions end and the user is banned, `erase` runs with request id `account:<user id>`, and only then is the
identity removed with its email-keyed OTP proofs. Admin's member removal (`identity.deleteUser`), `revokeInvite` and the
raw `/api/auth/admin/remove-user` route take the same path. If erasure fails, the user stays banned and the identity
stays. The banned user cannot sign in again, so an admin retries by deleting the user; the fixed request id resumes the
erasure where it stopped.

## Host erasure contract

A host that keeps identities itself ([gateway mode](../reference/authorization.md#gateway-mode)) asks the application to
erase a subject with a POST whose execution context carries `ctx.props.mantleErasure`:

```json
{ "v": 1, "tenant": "example", "subject": "user-id", "requestId": "host-request-id", "planHash": "<from describe>" }
```

Mount the generated route before every other boundary:

```ts
// src/erasure-route.ts
import { erasure } from "../generated/erasure.js";

export const eraseRoute = erasure<{ DB: D1Database }>({
  gateway: { tenant: "example" },
  db: env => env.DB,
  onErase: async ({ subject }, env) => {
    // the same idempotent clean-up as above, with `env`
    void subject;
    void env;
  },
});
// in fetch(request, env, ctx): const erased = await eraseRoute(request, env, ctx); if (erased) return erased;
```

- 200 carries the receipt. Any other status is retried with the same `requestId`.
- 412 `HOST_CONTRACT`: an unknown key, a wrong `v` or tenant, a request that is not a POST, `props.mantle` sent with it,
  or an entry without gateway mode. 412 `ERASURE_PLAN_MISMATCH`: the pinned `planHash` is not the app's. Every other
  gateway entry refuses `mantleErasure` with 412. Stop on a 412 and read describe again.
- The host previews the impact, and pins the plan, from `describe`'s `erasure` without calling the application.

## What stays the application's job

- **Data outside the database**: object storage, caches, search indexes. Erase it in `onErase`.
- **Recipients** the application sent personal data to (Art. 19): email providers, analytics, partners. Tell them.
- **Backups**: a restore brings erased rows back. Keep the receipts' request ids and replay the erasures after a restore.
- **Audit records**: a Schema that must keep rows declares `retain` with its legal reason; erasure of the link to a person
  in rows that stay is `detach`.
- **Files** uploaded through media have no owner column; erase them by their storage key in `onErase`.
