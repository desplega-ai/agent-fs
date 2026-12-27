import { expect, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { AgentS3Client } from "../client.js";
import { STREAM_ABOVE_BYTES } from "../../storage/adapter.js";

test.each([
  ["downloads leave storage connections for the ops", undefined, { prompt: true }],
  ["public link downloads leave storage connections for the downloads of members", { publicLink: true }, undefined],
])("unread %s", async (_, paused, other) => {
  const big = Buffer.alloc(8 * STREAM_ABOVE_BYTES);
  const server = http.createServer((req, res) => {
    const body = req.url!.includes("small") ? Buffer.from("small") : big;
    res.writeHead(200, { "content-length": body.length });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = new AgentS3Client({
    provider: "minio",
    bucket: "b",
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    accessKeyId: "k",
    secretAccessKey: "s",
  });
  Object.assign(client, { deadlineMs: 1000 });
  // More than the 50 sockets of one pool: the last ones wait and time out.
  const open = await Promise.allSettled(Array.from({ length: 55 }, () => client.getObjectStream("o/drives/d/big", undefined, paused)));
  try {
    expect(open.filter((o) => o.status === "rejected").length).toBeGreaterThan(0);
    const { body } = await client.getObjectStream("o/drives/d/small", undefined, other);
    expect(new TextDecoder().decode(body as Uint8Array)).toBe("small");
    // A large one too: it must not wait behind the paused downloads.
    const large = await client.getObjectStream("o/drives/d/big", undefined, other);
    expect((await new Response(large.body as ReadableStream).bytes()).length).toBe(big.length);
  } finally {
    // Left open, they slow the paused reads of the tests that follow.
    await Promise.all(open.map((o) => o.status === "fulfilled" && (o.value.body as ReadableStream).cancel()));
    server.closeAllConnections();
    server.close();
  }
});
