# Examples

Use the [SDK examples index](../../examples/README.md) (`mantle help examples`) to find a pattern by task.
Read the linked manifest before taking the parts your host supports.

- **Manifest only.** [Rate card](../../examples/rate-card/README.md) combines a global singleton, a database-event
  Trigger and a scheduled SQL Procedure. Applying the manifest defines the job. Its [scheduler](../reference/trigger.md#scheduled-triggers)
  still needs a host to run it.
- **Existing app.** Keep its host and use [typed queries](../guides/typed-queries.md) or
  [service composition](../cloudflare/service-entry.md). Examples with handler refs require application code.
- **New standalone Worker.** Follow the [quickstart](../start/quickstart-worker.md) to start from a manifest.

The [reference service](https://github.com/aotter/mantle/tree/v0.2.3-alpha.14/docs/examples/reference-service) is the release smoke test for packed packages, not a starting point. Its source lives in the tagged repository; it is not included in the npm docs.
