// What a mount gets for each error. The published bundle is minified, so no class keeps its name there:
// scripts/e2e.ts asks the bundle itself for the ones that a request can cause.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createTestDb, MockS3Client } from "../../../../core/src/test-utils.js";
import * as core from "../../../../core/src/index.js";
import { dispatchIpc, type IpcContext } from "../handlers.js";

let ctx: IpcContext & { s3: any };
let drive: string;

beforeEach(async () => {
  const db = createTestDb();
  const { user, apiKey } = await core.createUser(db, { email: "errors@example.com" });
  drive = (await core.listDrives(db, (await core.listUserOrgs(db, user.id))[0].id))[0].id;
  ctx = { db, s3: new MockS3Client(), embeddingProvider: null, resolveApiKey: () => apiKey };
});
afterEach(() => ctx.db.close());

test.each([
  [new core.NotFoundError("x"), 404, "NOT_FOUND"],
  [new core.PermissionDeniedError("x"), 403, "PERMISSION_DENIED"],
  [new core.EditConflictError("x"), 409, "EDIT_CONFLICT"],
  [new core.ValidationError("x"), 415, "VALIDATION"],
  [new core.AgentFSError("QUOTA_EXCEEDED", "x"), 413, "QUOTA_EXCEEDED"],
  [new core.StorageUnavailableError("x"), 503, "STORAGE_UNAVAILABLE"],
  [new core.IndexingInProgressError("x"), 503, "INDEXING_IN_PROGRESS"],
  [new core.EmbeddingProviderError("x"), 502, "EMBEDDING_PROVIDER_ERROR"],
  [new Error("x"), 500, "INTERNAL"],
])("%p with a minified class name", async (error, http_status, code) => {
  error.name = "j";
  ctx.s3.getObject = () => Promise.reject(error);
  expect(await dispatchIpc(ctx, { op: "open_read", drive, path: "/a.md" })).toEqual({
    error: { http_status, code, message: "x" },
  });
});
