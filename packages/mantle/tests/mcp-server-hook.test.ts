/**
 * `mcp({ server })`: the application's hook gets each request's SDK server after Core registered its tools. On both
 * eras it adds prompts, every capability stays `listChanged: false`, and the tool catalogue is Core's.
 */
import { expect, spyOn, test } from "bun:test";
import { fromJsonSchema, type McpServer } from "@modelcontextprotocol/server";
import type { Caller } from "../src/kernel/contracts.js";
import { mcp, type Options, type Tool } from "../src/kernel/mcp.js";
import { mantleProps } from "./gateway-fixture.js";
import { fixtureCaller } from "./apps/fixtures.js";
import { mcpClient } from "./mcp-client.js";
import { ERAS, eraRequest } from "./mcp-wire.js";

const tools: Tool<object>[] = ["echo", "admin_echo"].map((name, index) => ({
  name,
  surface: index ? "admin" : "public",
  target: { kind: "procedure", name },
  description: name,
  inputSchema: { type: "object" },
  validate: raw => raw as Record<string, unknown>,
  run: async () => ({ ok: true }),
}));
const base: Options<unknown, object> = { db: () => ({}), caller: () => ({ kind: "anonymous" }) };
const review = (server: McpServer, name = "review") =>
  server.registerPrompt(
    name,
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
const admin = fixtureCaller({
  kind: "user",
  subject: "u",
  role: "admin",
  admin: true,
  scopes: ["mcp"],
  credential: "oauth",
  credentialId: null,
  clientId: null,
});

test("the hook adds prompts and resources on either era, advertised without list changes; its context names the request", async () => {
  for (const era of ERAS) {
    const seen: unknown[] = [];
    const handle = mcp<{ tenant: string }, object>(tools, {
      ...base,
      async server(server: McpServer, { request, env, caller, surface }) {
        seen.push([new URL(request.url).pathname, env, caller.kind, surface]);
        review(server);
        server.registerResource("notes", "notes://today", { mimeType: "text/plain" }, uri => ({
          contents: [{ uri: uri.href, text: "today" }],
        }));
      },
    });
    const client = await mcpClient((request, env) => handle(request, { tenant: "t", ...(env as object) }), undefined, {
      era,
    });
    const { tools: listing, prompts, resources } = client.getServerCapabilities() ?? {};
    expect([era, listing, prompts, resources]).toEqual([
      era,
      { listChanged: false },
      { listChanged: false },
      { listChanged: false },
    ]);
    expect((await client.listPrompts()).prompts).toEqual([
      expect.objectContaining({ name: "review", arguments: [{ name: "id", required: true }] }),
    ]);
    expect((await client.getPrompt({ name: "review", arguments: { id: "7" } })).messages).toEqual([
      { role: "user", content: { type: "text", text: "Review row 7." } },
    ]);
    expect((await client.listResources()).resources.map(resource => resource.uri)).toEqual(["notes://today"]);
    expect((await client.readResource({ uri: "notes://today" })).contents).toEqual([
      { uri: "notes://today", text: "today" },
    ]);
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["echo"]);
    expect((await client.callTool({ name: "echo", arguments: {} })).structuredContent).toEqual({ ok: true });
    await client.close();
    expect(seen[0]).toEqual(["/mcp", { tenant: "t" }, "anonymous", "public"]);
  }
});

test("the hook runs for an admitted caller with its surface, and never for a request that is refused", async () => {
  for (const era of ERAS) {
    const seen: unknown[] = [];
    let caller: Caller = { kind: "anonymous" };
    const handle = mcp(tools, {
      ...base,
      caller: () => caller,
      server: (_server, context) => void seen.push([context.caller.kind, context.surface]),
    });
    const refused = await handle(eraRequest(era, "https://app.test/mcp/admin", "tools/list"), {});
    expect([refused!.status, seen]).toEqual([401, []]);
    caller = admin;
    const client = await mcpClient(handle, "https://app.test/mcp/admin", { era });
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["admin_echo"]);
    await client.close();
    expect(seen[0]).toEqual(["user", "admin"]);
  }
});

test("without the hook nothing changes; with it the tool catalogue is byte-identical and stays Core's", async () => {
  for (const era of ERAS) {
    const refused: string[] = [];
    const plain = mcp(tools, base),
      hooked = mcp(tools, {
        ...base,
        server(server: McpServer) {
          review(server);
          server.server.registerCapabilities({ tools: { listChanged: true }, resources: { listChanged: true } });
          for (const attempt of [
            () => server.registerTool("extra", { description: "x" }, () => ({ content: [] })),
            () => server.server.setRequestHandler("tools/list", () => ({ tools: [] })),
            () => server.server.setRequestHandler("tools/call", () => ({ content: [] })),
            () => server.server.removeRequestHandler("tools/list"),
            () => server.server.removeRequestHandler("tools/call"),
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
    expect(refused).toEqual(Array(5).fill(expect.stringContaining("tools/list and tools/call are Core's")));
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

test("a prompt named like a tool is not that tool's request: a host's access event names its own pin", async () => {
  const events: { target: string }[] = [];
  const handle = mcp(tools, {
    db: () => ({}),
    gateway: { tenant: "example" },
    accessTargets: async () => ({ "procedure:admin_echo": { targetHash: "hash" } }),
    onAccess: event => void events.push(event),
    server: (server: McpServer) => void review(server, "echo"),
  });
  const response = await handle(
    eraRequest(ERAS[1], "https://app.test/mcp", "prompts/get", { name: "echo", arguments: { id: "1" } }),
    {},
    { props: { mantle: mantleProps({ target: "procedure:admin_echo", targetHash: "hash" }) } } as never,
  );
  await Promise.resolve();
  expect(response!.status).toBe(403);
  expect(events.map(event => event.target)).toEqual(["procedure:admin_echo"]);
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
    // The access event records the server's error, not the client's input.
    const events: { outcome: string; reason?: string }[] = [];
    const host = mcp(tools, {
      db: () => ({}),
      gateway: { tenant: "example" },
      accessTargets: async () => ({ "procedure:echo": { targetHash: "hash" } }),
      onAccess: event => void events.push(event),
      server() {
        throw new Error("hook failed");
      },
    });
    const response = await host(
      eraRequest(ERAS[1], "https://app.test/mcp", "tools/call", { name: "echo", arguments: {} }),
      {},
      { props: { mantle: mantleProps({ target: "procedure:echo", targetHash: "hash" }) } } as never,
    );
    await Promise.resolve();
    expect([response!.status, events]).toEqual([
      500,
      [expect.objectContaining({ outcome: "error", reason: "INTERNAL_ERROR" })],
    ]);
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
