/** Required application seam `mcp-server-hook` (packages/mantle/tests/application-seams.ts). Public imports only, no casts. */
import type { McpServer } from "@modelcontextprotocol/server";
import { mcp, type Tool } from "@aotter/mantle/mcp";

export const serve = (tools: readonly Tool<object>[]) =>
  mcp(tools, {
    db: () => ({}),
    caller: () => ({ kind: "anonymous" }),
    server(server: McpServer, { caller, surface }) {
      server.registerPrompt("seam_prompt", { description: "A prompt." }, () => ({
        messages: [{ role: "user", content: { type: "text", text: `${surface} ${caller.kind}` } }],
      }));
    },
  });
