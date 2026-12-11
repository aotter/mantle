# The four atoms

The manifest grammar is closed: Schema, View, Procedure and Trigger.

| Atom | Declares | Native output |
| --- | --- | --- |
| Schema | Fields, indexes, checks, locks, transition checks, scope, TTL, lifecycle and Admin presentation | Initial DDL and typed Store collection |
| View | One SQL SELECT with input, authorization and surface | Typed query; optional paging and exposure |
| Procedure | SQL statements or a ref handler contract | Typed operation with declared authorization |
| Trigger | HTTP or MCP exposure of a Procedure or public View, or a row inserted into another Schema on each change of one | Selected route/tool binding, or a native database trigger |

Alongside the atoms, a `UserField` declaration states one caller field: one no scope or restrict names, such as one only `authorize` reads, or one they also use, when the two agree ([declared user fields](../reference/authorization.md#declared-user-fields)). It is not a fifth atom: it declares no relation and generates no query.

A Trigger source is HTTP or MCP; a lifecycle or schedule source fails validation. A [database-event Trigger](../reference/trigger.md#database-event-triggers) has no source: the database runs it on each insert, update or delete of its Schema. Application code owns scheduling and side effects. Unknown manifest keys fail validation; a new runtime capability does not open the grammar.

SQL is authored in PostgreSQL syntax and rendered for exactly postgres or sqlite. Generation applies row policy; the app supplies its own native handle and verified Caller. See [manifest reference](../reference/manifest.md) and [supported declarations](../reference/features.md).
