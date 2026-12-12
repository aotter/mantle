# ADR-lite: Let the host issue the MCP challenge

**Status** Accepted for #2277. Additive application seam `mcp-host-challenge`.

A host that authenticates clients before forwarding requests ([ADR-0046](0046-roles-and-user-fields.md))
may serve its own OAuth discovery. A challenge pointing to an application with no metadata endpoint
sends clients to a dead end. Rewriting the header couples the host to Core's wire formatting.

Extend the existing `mcp` option to `resourceMetadata?: string | false`. Omission keeps same-origin discovery
and a URL still overrides it. Only explicit `false` suppresses Core's `WWW-Authenticate` header on both endpoints.
The host then owns the client-facing challenge. This choice is independent of caller resolution and changes
no authorization checks, refusal bodies, status codes, access events or observations.
