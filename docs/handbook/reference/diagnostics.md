# Diagnostics and errors

Generation returns diagnostics with `code`, `path` and `message`. Grammar/SQL errors retain compiler codes and source locations. `GENERATE_UNSUPPORTED` identifies declarations or boundary features the native generator cannot honor; it must not silently omit behavior.

Bare queries preserve native errors except required conflict/uncertain-write classifications. At a JSON boundary, `wire(error)` or `surfaceFailure(error)` from `@aotter/mantle/contracts` redacts unclassified native failures. Selected generated REST/MCP/Admin boundaries apply their own error envelopes.

| Core code | HTTP | Meaning |
| --- | --- | --- |
| INPUT_VALIDATION_FAILED | 400 | Invalid external input, paging or Store operation |
| UNAUTHENTICATED | 401 | Caller lacks required authenticated authority |
| AUTH_DENIED | 403 | Predicate, role or session-origin refusal; a generic Admin write to a read-only Schema |
| NOT_FOUND | 404 | Missing or excluded resource |
| METHOD_NOT_ALLOWED | 405 | Path exists for another method |
| CONFLICT | 409 | Unique clash, stale lock, failed row/state guard or a PostgreSQL transaction race |
| OUTCOME_UNKNOWN | 503 | Write may have committed; reconcile without automatic retry |

A `CONFLICT` carries `kind`: `"row"` when a row statement, or a Procedure step marked `onNoRows: conflict`, changed no row (missing or not visible, a stale version, or a
state its WHERE no longer allows; one message covers all three, so it never reveals whether the row exists), `"unique"`
for a unique-index clash, `"serialization"` for a definitive PostgreSQL serialization failure (`40001`) or deadlock (`40P01`), `"check"` for a Schema check or [transition check](schema.md#transition-checks) (with `schema` and `check`) and `"lock"` when a [Schema lock](schema.md#locks)
holds the row (with `schema`, `verb`, `lock` and `message`, the lock's static text; the row is visible to the caller, so
naming the lock reveals nothing new). Match `kind`, not the message. A `"lock"` refusal never succeeds on retry: change the
state that locks the row first (for a live revision, switch the post to another revision).
A Procedure step with a `name` adds `step` to its `"row"` conflict ([Procedure](procedure.md)). To recover from `"row"`, read the record again and decide from its current state: retry with its current version only when the change still applies, and never retry blindly. A Procedure can name a precise reason itself (a ref handler that reads the row first, or a RETURNING the caller checks).

A `"serialization"` conflict means PostgreSQL refused and rolled back the write, whether the refusal happened during a statement or COMMIT. The native error remains attached as the in-process `cause`, never exposed on the wire. Re-read the relevant state before deciding whether to retry; Mantle never retries automatically. A lost COMMIT response or missing server evidence stays `OUTCOME_UNKNOWN`, not `CONFLICT`.

Unknown errors map to redacted `INTERNAL_ERROR` (500). A custom `ContractError` outside the core set must carry an explicit status. Media uses its selected `mediaError` contract. Never expose SQL errors, tokens or credentials.

The runtime runs no DDL or schema checks. Schema installation and failures belong to [the native migration tool](../concepts/runtime-and-adapters.md#schema-installation-and-migrations), not a boot diagnostic; write each migration from the diff of `schema.sql` ([schema migrations](../guides/migrations.md)).

Some refusals are decisions, not missing features; each has a pattern ([what Core does, and what it does not](../concepts/core-boundary.md)):

| Refusal | Why, and what to do instead |
| --- | --- |
| `INVALID_MANIFEST_ENVELOPE` at `/spec/requires/guard` ("requires.guard is not accepted") | `requires` is closed; state caller conditions once in `authorize(target, caller)`: [caller conditions](authorization.md#caller-conditions) |
| `TRIGGER_SCHEDULE_REQUIRES_AUTH` | A [scheduled Trigger](trigger.md#scheduled-triggers) runs as system. Keep user actions protected and target a separate maintenance Procedure. |
| `TRIGGER_SCHEDULE_INPUT_INVALID` | Check static `target.input` (default `{}`) against the Procedure input schema. For a TTL sweep, only `limit` (1–500) is allowed. |
| `SQL_RELATION` "… is not a declared Schema; SQL never reads auth tables …" for an auth table such as `member` or `user` | Views read declared Schemas only: [organization members and invitations](authorization.md#organization-members-and-invitations) |
| `USER_REF_SCOPE_ONLY` | Caller values reach SQL only through a `scope` or `restrict` term: [user fields](authorization.md#user-fields) |
| A role list in `requires` (`{ ctx.admin: [editor] }`) | Decide per-target roles in `authorize` or a handler: [authorization](authorization.md) |
| None: two owners can hold the same value of a scoped Schema's `uniqueIndexes` field, since its unique indexes start with the scope columns | For a value unique across all owners use a registry Schema: [a value unique across all owners](schema.md#a-value-unique-across-all-owners) |

`Schema.spec.publishing` that is malformed or on a Schema that is not `lifecycle: publishing` is `SCHEMA_PUBLISHING_INVALID`. A Store update that sets a field `publish` requires to null on a published row is `INPUT_VALIDATION_FAILED`, naming the field, for every caller. A malformed `Schema.spec.lock` entry is `SCHEMA_LOCK_INVALID`; a lock `when` outside the [lock subset](schema.md#locks) is `SQL_SHAPE` (or the SQL compiler's own code), and an `EXISTS` no declared index serves is `LOCK_INDEX_MISSING`, whose message names the index to declare.

A Procedure `handler` with other than exactly one of `sql`, `steps` and `ref`, an empty `steps` list, a step key other than `sql`, `onNoRows` and `name`, an empty step `sql`, an `onNoRows` other than `conflict`, or a step `name` that is not an identifier of at most 64 characters or repeats another step's is `INVALID_MANIFEST_ENVELOPE` at that pointer. A step that holds several statements or none, and `onNoRows` on a row-classified statement, are `SQL_SHAPE` at `/spec/handler/steps/<i>/sql` and `/spec/handler/steps/<i>/onNoRows`; any other SQL refusal in a step points at that step, its line counted from the step's first line.

A Trigger with `target.view` ([GET Triggers for a View](trigger.md#get-triggers-for-a-view)) reports one root cause, checked in this order: `TRIGGER_TARGET_VIEW_UNKNOWN` (no such View, with a suggestion) or `TRIGGER_TARGET_VIEW_SURFACE` (an `admin` or `internal` View) at `/spec/target/view`; `TRIGGER_PATH_INVALID` (an empty, `.`, `..` or `%` segment, or a trailing `/`), then `TRIGGER_PATH_RESERVED` (the first segment after `/api/` is `views`, `auth` or a parameter; the message names the generated View route when the path equals one) at `/spec/source/path`; `TRIGGER_PATH_PARAM_INVALID` (a `{name}` that is not a scalar input, or is repeated) at `/spec/source/path`; and `TRIGGER_PATH_COLLISION` at `/spec/source` for two GET Triggers with the same path apart from parameter names.

Named [transition checks](schema.md#transition-checks) fail validation with `SCHEMA_TRANSITION_CHECK_INVALID` (malformed shape, `_mantle*` prefix, duplicate name, non-boolean `when`, disallowed construct/temporal comparison, or unknown/`_rid` column). [Database-event Triggers](trigger.md#database-event-triggers) report parse errors with `INVALID_MANIFEST_ENVELOPE` (mixing transport and database keys) or `TRIGGER_DB_INVALID`, and graph/compile errors in order: `TRIGGER_DB_SOURCE_UNKNOWN` (`on.schema` or `on.of`), `TRIGGER_DB_TARGET_INVALID` (`insert.schema` unknown, self-target, `publishing`, or missing `required` column), `TRIGGER_DB_SCOPE_MISMATCH` (mismatched scope projection or disallowed cross-partition `x-mantle-ref`), `TRIGGER_DB_MULTI_HOP` (target is itself `on.schema` of another DB Trigger), `TRIGGER_DB_VALUE_INVALID` (invalid `OLD`/`NEW` for `events`, non-boolean `when`, `TypeCast`, nullable-to-`required` without `COALESCE`, or type mismatch), and `DDL_NAME_COLLISION` (colliding physical 63-byte DDL names).

User-field generation diagnostics are `AUTH_ROLE_REMOVED` (`auth.role` / `auth.hasRole`), `USER_REF_SCOPE_ONLY` (`auth.user` outside `scope` / `restrict`), `USER_FIELD_INVALID` (literal name/value or template grammar), `USER_FIELD_POSITION` (SET of a partition) and `USER_FIELD_CONFLICT` (column type/enum disagreement, a `UserField` declaration whose type, `multiple` or enum differs from what a scope or restrict infers, including a field used both as a bare boolean `auth.user()` term and as a set, a reference to a field-scoped Schema without its scope terms, or a `restrict` outside its [grammar](view.md#restrict): an unknown key or column, a term other than `= auth.uid()`, `IN auth.user()` and a bare `auth.user()` such as `auth.memberOf()`, a bare `auth.user()` in an OR-clause without a column term, unbalanced parentheses, more than 8 terms in a value with OR or parentheses, a column named twice in one AND-chain in any spelling). OR in a Schema `scope` fails validation with `scope is AND-only`. A paged View whose order an OR-clause would have to fix is `GENERATE_UNSUPPORTED`: `... past '<column>', which an OR (such as a restrict OR-clause) never fixes ...`, naming the [bounded ways](schema.md#index-prefixes-for-paged-views). Warnings are `USER_FIELD_VALUES_UNENUMERATED` (no enum list), `USER_SCOPE_PUBLIC_ANON_EMPTY` (anonymous public reads are refused), `USER_SCOPE_ADMIN_VALUES` (an admin target reads field-scoped rows) and `USER_SCOPE_JOIN_DROPS` (a join of Schemas scoped by different fields). A generated app supplies the literal bind capability version, USER_REFS_V1, or USER_REFS_V2 when a restrict has an OR-clause; a version the runtime does not know throws `USER_REFS_VERSION` when the generated module loads, before native SQL. A `UserField` with a reserved or invalid name, an unknown `type`, a `multiple` or `enum` on a `boolean`, or an `enum` that is empty, repeats a value or holds a value of another type is `INVALID_MANIFEST_ENVELOPE` at that pointer ([declared user fields](authorization.md#declared-user-fields)).
