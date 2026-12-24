import { afterEach, describe, expect, test } from "bun:test";
import { StorageUnavailableError } from "../../errors.js";
import { setWriteDeadlineMsForTests } from "../../ops/answer-within.js";
import { dispatchOp } from "../../ops/index.js";
import { AgentS3Client } from "../../s3/client.js";
import { createTestContext } from "../../test-utils.js";
import { startDeadline } from "../deadline.js";

afterEach(() => setWriteDeadlineMsForTests(15_000));

/** Keep the event loop stuck: `times` turns of `ms` each. */
async function blockLoop(times: number, ms: number) {
  for (let i = 0; i < times; i++) {
    const until = performance.now() + ms;
    while (performance.now() < until);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function client(port: number, deadlineMs: number) {
  const s3 = new AgentS3Client({
    provider: "minio", bucket: "b", region: "us-east-1",
    endpoint: `http://127.0.0.1:${port}`, accessKeyId: "k", secretAccessKey: "s",
  });
  (s3 as unknown as { deadlineMs: number }).deadlineMs = deadlineMs;
  return s3;
}

describe("storage deadline", () => {
  test("a busy server does not fail a read that storage answered", async () => {
    const storage = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("bytes") });
    try {
      const s3 = client(storage.port!, 200);
      await s3.getObject("o/drives/d/warm-up");
      const read = s3.getObject("o/drives/d/a.txt");
      await blockLoop(3, 300);
      expect(new TextDecoder().decode((await read).body)).toBe("bytes");
    } finally {
      storage.stop(true);
    }
  });

  test("a busy server does not fail a write that storage took", async () => {
    const { ctx, s3 } = await createTestContext();
    setWriteDeadlineMsForTests(200);
    const put = s3.putObject.bind(s3);
    s3.putObject = async (...args) => {
      await blockLoop(3, 300);
      return put(...args);
    };
    expect(await dispatchOp(ctx, "write", { path: "/a.txt", content: "a" })).toMatchObject({ version: 1 });
  });

  test("a busy server does not fail a streamed read that storage answered", async () => {
    const s3 = client(1, 200);
    Object.assign(s3, { chunkWaitMs: 200 });
    let sent = 0;
    const source = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent++) return controller.close();
        await blockLoop(3, 300);
        controller.enqueue(new Uint8Array([1]));
      },
    }, { highWaterMark: 0 });
    const paced = (s3 as any).paced(source, 1, 200, () => {});
    expect(await new Response(paced).bytes()).toEqual(new Uint8Array([1]));
  });

  test("storage that never answers fails on a busy server too", async () => {
    const silent = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const read = client(silent.port, 200).getObject("o/drives/d/a.txt").catch((e) => e);
      await blockLoop(3, 300);
      expect(await read).toBeInstanceOf(StorageUnavailableError);
    } finally {
      silent.stop(true);
    }
  });

  test("forgives busy time up to its limit, then expires while the server is still busy", async () => {
    const started = performance.now();
    let expiredAt = 0;
    startDeadline(200, () => { expiredAt = performance.now() - started; }, 300);
    // Without the limit it would expire after 1,200 ms: 50 ms of each turn count.
    while (!expiredAt && performance.now() - started < 5_000) await blockLoop(1, 300);
    expect(expiredAt).toBeGreaterThanOrEqual(500);
    expect(expiredAt).toBeLessThan(1_100);
  });

  test("the waits of one deadline share the busy time it forgives", async () => {
    const started = performance.now();
    let expiredAt = 0;
    const deadline = startDeadline(400, () => { expiredAt = performance.now() - started; }, 600);
    await blockLoop(1, 600);
    deadline.rearm(400);
    await blockLoop(1, 600);
    await Bun.sleep(400);
    // With 600 ms of busy time for each wait it would expire after 1,550 ms.
    expect(expiredAt).toBeGreaterThanOrEqual(1_000);
    expect(expiredAt).toBeLessThan(1_500);
  });

  // Each call that starts inside a long turn reads the clock. None may reset what the others measured.
  test("calls that start while the loop is stuck keep the busy time of the others", async () => {
    let expired = false;
    const first = startDeadline(300, () => { expired = true; });
    const others = [];
    const until = performance.now() + 900;
    while (performance.now() < until) {
      const next = performance.now() + 20;
      while (performance.now() < next);
      others.push(startDeadline(10_000, () => {}));
    }
    await Bun.sleep(50);
    expect(expired).toBe(false);
    for (const deadline of [first, ...others]) deadline.cancel();
  });

  test("a cancelled deadline never expires", async () => {
    let expired = false;
    startDeadline(20, () => { expired = true; }).cancel();
    await Bun.sleep(60);
    expect(expired).toBe(false);
  });
});
