/**
 * `mcp({ server })`: the application's hook gets each request's SDK server after Core registered its tools. On both
 * eras it adds prompts, every capability stays `listChanged: false`, and the tool catalogue is Core's.
 */
import { expect, spyOn, test } from "bun:test";
import { fromJsonSchema, type McpServer } from "@modelcontextprotocol/server";
import { mcp, type Options, type Tool } from "../src/kernel/mcp.js";
import { mcpClient } from "./mcp-client.js";
import { ERAS, eraRequest } from "./mcp-wire.js";

const tools: Tool<object>[] = [
  {
    name: "echo",
    surface: "public",
    description: "echo",
    inputSchema: { type: "object" },
    validate: raw => raw as Record<string, unknown>,
    run: async () => ({ ok: true }),
  },
];
const base: Options<unknown, object> = { db: () => ({}), caller: () => ({ kind: "anonymous" }) };
const review = (server: McpServer) =>
  server.registerPrompt(
    "review",
    {
      description: "Review a row.",
      argsSchema: fromJsonSchema<{ id: string }>({
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      }),
    },
    ({ id }) => ({ messages: [{ role: "user", content: { type: "text", text: `Review row ${id}.` } }] }),
  );

test("the hook adds prompts on either era, advertised without list changes; its context names the request", async () => {
  for (const era of ERAS) {
    const seen: unknown[] = [];
    const handle = mcp<{ tenant: string }, object>(tools, {
      ...base,
      async server(server, { request, env, caller, surface }) {
        seen.push([new URL(request.url).pathname, env, caller.kind, surface]);
        review(server);
      },
    });
    const client = await mcpClient((request, env) => handle(request, { tenant: "t", ...(env as object) }), undefined, {
      era,
    });
    expect([era, client.getServerCapabilities()?.prompts]).toEqual([era, { listChanged: false }]);
    expect(client.getServerCapabilities()?.tools).toEqual({ listChanged: false });
    expect((await client.listPrompts()).prompts).toEqual([
      expect.objectContaining({ name: "review", arguments: [{ name: "id", required: true }] }),
    ]);
    expect((await client.getPrompt({ name: "review", arguments: { id: "7" } })).messages).toEqual([
      { role: "user", content: { type: "text", text: "Review row 7." } },
    ]);
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["echo"]);
    expect((await client.callTool({ name: "echo", arguments: {} })).structuredContent).toEqual({ ok: true });
    await client.close();
    expect(seen[0]).toEqual(["/mcp", { tenant: "t" }, "anonymous", "public"]);
  }
});

test("without the hook nothing changes; with it the tool catalogue is byte-identical and stays Core's", async () => {
  for (const era of ERAS) {
    const refused: string[] = [];
    const plain = mcp(tools, base),
      hooked = mcp(tools, {
        ...base,
        server(server) {
          review(server);
          server.server.registerCapabilities({ tools: { listChanged: true }, resources: { listChanged: true } });
          for (const attempt of [
            () => server.registerTool("extra", { description: "x" }, () => ({ content: [] })),
            () => server.server.setRequestHandler("tools/list", () => ({ tools: [] })),
            () => server.server.setRequestHandler("tools/call", () => ({ content: [] })),
          ])
            try {
              attempt();
            } catch (error) {
              refused.push(String(error));
            }
        },
      });
    const text = async (handle: typeof plain, method: string) =>
      (await handle(eraRequest(era, "https://app.test/mcp", method), {}))!.text();
    expect(await text(hooked, "tools/list")).toBe(await text(plain, "tools/list"));
    expect(refused).toEqual(Array(3).fill(expect.stringContaining("tools/list and tools/call are Core's")));
    const capabilities = async (handle: typeof plain) => {
      const client = await mcpClient(handle, undefined, { era });
      const result = client.getServerCapabilities();
      await client.close();
      return result;
    };
    expect(await capabilities(plain)).toEqual({ tools: { listChanged: false } });
    expect(await capabilities(hooked)).toEqual({
      tools: { listChanged: false },
      resources: { listChanged: false },
      prompts: { listChanged: false },
    });
  }
});

test("a hook that throws fails the request as a server error, logged", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const era of ERAS) {
      const handle = mcp(tools, {
        ...base,
        server() {
          throw new Error("hook failed");
        },
      });
      expect((await handle(eraRequest(era, "https://app.test/mcp", "tools/list"), {}))!.status).toBe(500);
    }
    expect(errors.mock.calls.map(([, error]) => String(error))).toEqual(Array(2).fill("Error: hook failed"));
  } finally {
    errors.mockRestore();
  }
});

test("the seam's consumer module serves its prompt through the built package", async () => {
  const { serve } = await import("./seams/mcp-server.js");
  const client = await mcpClient(serve(tools));
  expect((await client.getPrompt({ name: "seam_prompt" })).messages).toEqual([
    { role: "user", content: { type: "text", text: "public anonymous" } },
  ]);
  await client.close();
});
