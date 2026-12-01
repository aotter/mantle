# The four atoms

The manifest grammar is closed: Schema, View, Procedure and Trigger.

| Atom | Declares | Native output |
| --- | --- | --- |
| Schema | Fields, indexes, scope, TTL, lifecycle and Admin presentation | Initial DDL and typed Store collection |
| View | One SQL SELECT with input, authorization and surface | Typed query; optional paging and exposure |
| Procedure | SQL statements or a ref handler contract | Typed operation with declared authorization |
| Trigger | HTTP or MCP exposure of a Procedure | Selected route/tool binding |

Alongside the atoms, a `UserField` declaration states one caller field: one no scope or restrict names, such as one only `authorize` reads, or one they also use, when the two agree ([declared user fields](../reference/authorization.md#declared-user-fields)). It is not a fifth atom: it declares no relation and generates no query.

A Trigger source is HTTP or MCP; a lifecycle or schedule source fails validation. Application code owns scheduling and side effects. Unknown manifest keys fail validation; a new runtime capability does not open the grammar.

SQL is authored in PostgreSQL syntax and rendered for exactly postgres or sqlite. Generation applies row policy; the app supplies its own native handle and verified Caller. See [manifest reference](../reference/manifest.md) and [supported declarations](../reference/features.md).
