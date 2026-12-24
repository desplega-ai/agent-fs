import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getRegisteredOps } from "@/core";
import { createMcpServerFactory } from "@/mcp/server.js";
import { createTestConfigDir, createTestContext } from "../../../core/src/test-utils.js";
import { createApp } from "../app.js";

// The tool table is shared by every request, so nothing of one request may reach another.

let cleanup: () => void;
let app: ReturnType<typeof createApp>;
beforeEach(async () => {
  ({ cleanup } = createTestConfigDir());
  const { db, s3 } = await createTestContext();
  app = createApp(db, s3);
});
afterEach(() => cleanup());

async function register(email: string) {
  const res = await app.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  return (await res.json()) as { apiKey: string; userId: string };
}

async function rpc(apiKey: string, method: string, params: object = {}, headers: Record<string, string> = {}) {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${apiKey}`,
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as any).result;
}

const call = async (apiKey: string, name: string, args: object = {}, headers?: Record<string, string>) =>
  JSON.parse((await rpc(apiKey, "tools/call", { name, arguments: args }, headers)).content[0].text);

describe("POST /mcp", () => {
  test("lists every op and identity tool with its input schema, the same on each request", async () => {
    const { apiKey } = await register("list@example.com");
    const first = await rpc(apiKey, "tools/list");
    expect(await rpc(apiKey, "tools/list")).toEqual(first);

    const names = first.tools.map((t: any) => t.name);
    expect(names).toEqual(expect.arrayContaining([...getRegisteredOps(), "health", "whoami", "member-invite"]));
    expect(first.tools.find((t: any) => t.name === "stat").inputSchema).toMatchObject({
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    });
  });

  test("concurrent requests of two users each act as their own user", async () => {
    const a = await register("a@example.com");
    const b = await register("b@example.com");
    const asked = Array.from({ length: 20 }, (_, i) => (i % 2 ? a : b));
    const answers = await Promise.all(asked.map(({ apiKey }) => call(apiKey, "whoami")));
    expect(answers.map((r) => r.userId)).toEqual(asked.map((u) => u.userId));
  });

  test("share links are built on the address of the request that asked", async () => {
    const { apiKey } = await register("share@example.com");
    await call(apiKey, "write", { path: "/a.txt", content: "hi" });
    const hosts = ["one.example", "two.example", "one.example"];
    const links = await Promise.all(
      hosts.map((Host) => call(apiKey, "share-create", { path: "/a.txt" }, { Host, "X-Forwarded-Proto": "https" }))
    );
    expect(links.map((l) => new URL(l.url).origin)).toEqual(hosts.map((h) => `https://${h}`));
    expect(links.map((l) => l.urlSource)).toEqual(["request", "request", "request"]);
  });

  test("a bad argument is refused before the op runs", async () => {
    const { apiKey } = await register("bad@example.com");
    const result = await rpc(apiKey, "tools/call", { name: "cat", arguments: { path: 5 } });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Invalid arguments for tool cat");
  });
});

test("servers of two requests are separate but share the tool schemas", async () => {
  const { db, s3 } = await createTestContext();
  const createServer = createMcpServerFactory({ db, s3, embeddingProvider: null });
  const [a, b] = [createServer(), createServer()] as any[];
  expect(a).not.toBe(b);
  expect(a._registeredTools.stat.inputSchema).toBe(b._registeredTools.stat.inputSchema);
});
