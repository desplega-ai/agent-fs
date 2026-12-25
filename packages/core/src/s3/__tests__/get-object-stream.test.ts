import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { AgentS3Client } from "../client.js";
import { StorageUnavailableError } from "../../errors.js";

const KEY = "o/drives/d/v.mp4";
const CHUNK = Buffer.alloc(1024 * 1024, "0123456789abcdef");
const CHUNKS = 64;
const SIZE = CHUNK.length * CHUNKS;

let server: http.Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

/** An S3 stand-in on node:http, which sends `Content-Length` and stops writing while the reader is behind. */
async function stub(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return new AgentS3Client({
    provider: "minio",
    bucket: "b",
    region: "us-east-1",
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    accessKeyId: "k",
    secretAccessKey: "s",
  });
}

/** Shorten the private deadlines. */
const shorten = (client: AgentS3Client, limits: { chunkWaitMs?: number; deadlineMs?: number }) => Object.assign(client, limits);

/** Serves `SIZE` bytes; `seen` is what happened to the latest request, so the dropped first one of a large object does not count. */
function video() {
  let requests = 0;
  const seen = { sent: 0, closed: false };
  const handler = (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(200, { "content-length": SIZE, "content-type": "video/mp4", etag: '"v"' });
    const request = ++requests;
    Object.assign(seen, { sent: 0, closed: false });
    res.on("close", () => { if (request === requests) seen.closed = true; });
    Readable.from((function* () {
      for (let i = 0; i < CHUNKS; i++) {
        if (request === requests) seen.sent += CHUNK.length;
        yield CHUNK;
      }
    })()).pipe(res);
  };
  return { seen, handler };
}

async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(20);
  expect(done()).toBe(true);
}

const stream = (body: Uint8Array | ReadableStream<Uint8Array>) => {
  expect(body).toBeInstanceOf(ReadableStream);
  return body as ReadableStream<Uint8Array>;
};

describe("AgentS3Client.getObjectStream", () => {
  test("storage sends no faster than the reader reads, and every byte arrives", async () => {
    const { seen, handler } = video();
    const got = await (await stub(handler)).getObjectStream(KEY);
    expect(got).toMatchObject({ size: SIZE, contentType: "video/mp4", etag: '"v"' });

    const hash = createHash("sha256");
    let received = 0;
    for await (const chunk of stream(got.body) as unknown as AsyncIterable<Uint8Array>) {
      if (received === 0) {
        await Bun.sleep(200);
        expect(seen.sent).toBeLessThan(SIZE / 2);
      }
      received += chunk.length;
      hash.update(chunk);
    }
    expect(received).toBe(SIZE);
    expect(hash.digest("hex")).toBe(createHash("sha256").update(Buffer.concat(Array(CHUNKS).fill(CHUNK))).digest("hex"));
  });

  test("cancelling the stream ends the storage read", async () => {
    const { seen, handler } = video();
    const reader = stream((await (await stub(handler)).getObjectStream(KEY)).body).getReader();
    await reader.read();
    await reader.cancel();
    await until(() => seen.closed);
    expect(seen.sent).toBeLessThan(SIZE);
  });

  test("a reader slower than the storage deadlines still gets the whole body", async () => {
    const client = await stub(video().handler);
    shorten(client, { chunkWaitMs: 300, deadlineMs: 300 });
    const reader = stream((await client.getObjectStream(KEY)).body).getReader();
    let received = (await reader.read()).value!.length;
    await Bun.sleep(700);
    for (let next = await reader.read(); !next.done; next = await reader.read()) received += next.value.length;
    expect(received).toBe(SIZE);
  });

  test("a body that stalls errors and closes the storage connection", async () => {
    let closed = false;
    const client = await stub((_req, res) => {
      res.on("close", () => { closed = true; });
      res.writeHead(200, { "content-length": SIZE });
      res.write(CHUNK);
    });
    shorten(client, { chunkWaitMs: 200 });
    const err = await new Response(stream((await client.getObjectStream(KEY)).body)).arrayBuffer().catch((e) => e);
    expect(err).toBeInstanceOf(StorageUnavailableError);
    expect(err.message).toContain("stopped sending");
    await until(() => closed);
  });

  test("a body cut off by storage is an error a caller can retry, it never just ends early", async () => {
    const client = await stub((_req, res) => {
      res.writeHead(200, { "content-length": SIZE });
      res.write(CHUNK, () => res.destroy());
    });
    const body = stream((await client.getObjectStream(KEY)).body);
    await expect(new Response(body).arrayBuffer()).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  test("a small body is read whole, and a stall in it is an error before any answer", async () => {
    let stall = false;
    const client = await stub((req, res) => {
      res.writeHead(206, { "content-length": 3, "content-range": "bytes 2-4/10", "content-type": "text/plain" });
      expect(req.headers.range).toBe("bytes=2-4");
      if (stall) res.write("2");
      else res.end("234");
    });
    const got = await client.getObjectStream(KEY, { start: 2, end: 4 });
    expect(got.body).toEqual(new Uint8Array(Buffer.from("234")));
    expect(got).toMatchObject({ size: 3, totalSize: 10 });

    stall = true;
    shorten(client, { deadlineMs: 200 });
    await expect(client.getObjectStream(KEY, { start: 2, end: 4 })).rejects.toBeInstanceOf(StorageUnavailableError);
  });

  test("a small object is answered while large downloads hold every streaming connection", async () => {
    let open = 0;
    const large = video().handler;
    const client = await stub((req, res) => {
      if (req.url!.includes("small")) return void res.end("ok");
      open++;
      res.on("close", () => { open--; });
      large(req, res);
    });
    shorten(client, { deadlineMs: 2000 });
    // 50 is the AWS SDK's connection cap per client. None of these bodies is read.
    const paused = await Promise.all(Array.from({ length: 50 }, () => client.getObjectStream(KEY)));
    await until(() => open === 50);

    expect((await client.getObjectStream("o/drives/d/small.txt")).body).toEqual(new Uint8Array(Buffer.from("ok")));

    await Promise.all(paused.map((got) => stream(got.body).cancel()));
    await until(() => open === 0);
  });

  test("a missing object is NoSuchKey", async () => {
    const client = await stub((_req, res) => {
      res.writeHead(404, { "content-type": "application/xml" }).end("<Error><Code>NoSuchKey</Code></Error>");
    });
    await expect(client.getObjectStream(KEY)).rejects.toMatchObject({ name: "NoSuchKey" });
  });
});
