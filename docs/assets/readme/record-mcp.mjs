/** One real MCP call for the quickstart GIF. Cookie and protocol headers stay off screen. */
import { readFileSync } from "node:fs";

const url = process.argv[2];
const method = process.argv[3];
const cookie = readFileSync(`${process.env.HOME}/my-app/.demo-cookie`, "utf8").trim();
const params = method === "tools/call" ? { name: process.argv[4], arguments: { subject: process.argv[5] } } : {};
const response = await fetch(url, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    origin: "http://127.0.0.1:8787",
    cookie,
  },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
});
const text = await response.text();
if (!response.ok) {
  console.log(`HTTP ${response.status}`);
  console.log(text.slice(0, 240));
  process.exit(1);
}
const dataLine = text.split("\n").find(line => line.startsWith("data:"));
const body = dataLine ? JSON.parse(dataLine.slice(5).trim()) : JSON.parse(text);
if (body.error) {
  console.log(JSON.stringify(body.error));
  process.exit(1);
}
if (method === "tools/list") {
  for (const tool of body.result.tools) console.log(`${tool.name}  ${tool.title ?? ""}`.trimEnd());
} else {
  const row = body.result?.structuredContent?.results?.[0]?.[0];
  console.log(JSON.stringify(row ?? body.result));
}
