# ADR-lite: The application gets each request's MCP SDK server

**Status:** Accepted, issue #2189. Adds the `mcp(...)` option `server`, an application seam (`mcp-server-hook`). No
grammar, no new export, no new dependency: the option types its parameter `object`, so no declaration names the optional
SDK peer. Additive: an application that does not set it is served byte for byte as
before.

## Context

- Core builds one `McpServer` from the official SDK (`@modelcontextprotocol/server`) per MCP request
  (`packages/mantle/src/kernel/mcp-server.ts`) and registers the caller's tools and App resources on it. The application
  shapes that server only through `serverInfo` and `instructions`, so it cannot serve an MCP feature Core does not
  register itself.
- Prompts are the case in hand: `prompts/list` and `prompts/get` put an entry in a client's prompt menu, so a person
  starts a common task with one click. A Core prompt registry with built-in workflows was proposed in #284 and closed as
  not planned: workflow recipes for coding agents belong in a skill. Prompts a person picks in an MCP client, where no
  skill is installed, are the application's own.
- [ADR-0040](0040-thin-native-toolkit.md): Mantle is a thin toolkit over native hosts. The native object here is the
  SDK's `McpServer`, whose API already registers prompts, resources and request handlers.

## Decision

1. **One option, the SDK object itself.** `mcp(tools, { server?(server, { request, env, caller, surface }) })`. Core
   calls it on each MCP request it serves, on both protocol eras (stateless 2025 revisions and 2026-07-28), after the
   caller is admitted and after Core registered its tools and App resources, and awaits it. The application calls the
   SDK's own API (`server.registerPrompt(...)`). `caller` and `surface` let it choose per caller or endpoint; Core adds
   no policy, no prompt types, no prompt registry and no manifest kind. #284 stays closed: Core ships no prompts.
2. **Core keeps what it owns.** `tools/list` and `tools/call`, with the catalogue wrappers (the unknown-tool message,
   `toolsPageSize` paging) and per-caller filtering: inside the hook `server.registerTool` and setting or removing a
   `tools/*` handler throw. That guards the obvious calls and is not a sandbox. The server stays stateless: after the hook every advertised capability has `listChanged: false`, even
   where the SDK would advertise `true` (it does for prompts once one is registered).
3. **Errors are the application's.** A hook that throws fails the request with the SDK's server error (HTTP 500),
   logged to the console; a host caller's access event records `INTERNAL_ERROR`.
4. **Without the hook nothing changes:** no `prompts` capability, and `tools/list` is byte-identical.
5. **Startup.** The hook runs in the SDK-side module that loads on the first MCP request; the MCP startup graph does not
   grow.

## Consequences

- The application can register anything the SDK offers on a request-scoped, stateless server (prompts, other
  resources, completions). What needs a session or server-to-client requests does not work, as for Core's own tools.
- The parameter is typed `object` so Mantle's declarations compile without the optional SDK peer
  (`scripts/check-package.ts` checks that none names it). The application annotates it as the SDK's `McpServer`, which
  a method parameter accepts, and compiles against the SDK version Core peers on; an SDK major upgrade can change what
  the hook sees. That is the price of not wrapping it.
- Host-forwarded callers may only connect and call tools, so what the hook registers reaches direct clients. For a
  cookie session, prompt reads count as catalogue reads.
- Checked by `packages/mantle/tests/mcp-server-hook.test.ts` on both eras and the `mcp-server-hook` seam.
