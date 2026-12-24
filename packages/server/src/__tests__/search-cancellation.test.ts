import { expect, test } from "bun:test";
import { createTestContext } from "../../../core/src/test-utils.js";
import { createApp } from "../app.js";

test.each(["search", "vec-search"])("HTTP disconnect cancels %s inference", async (op) => {
  const { db, s3, apiKey, orgId, driveId } = await createTestContext();
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const app = createApp(db, s3, {
    name: "embeddinggemma", dimensions: 768,
    async embedDocuments() { return []; },
    async embedQuery(_text, signal) {
      started.resolve();
      signal!.addEventListener("abort", () => cancelled.resolve(), { once: true });
      await cancelled.promise;
      throw new Error("cancelled");
    },
  });
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
  const controller = new AbortController();
  try {
    const response = fetch(`http://127.0.0.1:${server.port}/orgs/${orgId}/ops`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ op, driveId, query: "profile" }),
      signal: controller.signal,
    });
    await Promise.race([started.promise, response.then(r => { throw new Error(String(r.status)); })]);
    controller.abort();
    await expect(response).rejects.toMatchObject({ name: "AbortError" });
    expect(await Promise.race([cancelled.promise.then(() => true), Bun.sleep(1500).then(() => false)])).toBe(true);
  } finally {
    controller.abort();
    cancelled.resolve();
    server.stop(true);
  }
});
