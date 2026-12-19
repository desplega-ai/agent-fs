import { describe, test, expect } from "bun:test";
import {
  GetObjectCommand,
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
} from "@aws-sdk/client-s3";
import { glob } from "../../ops/glob.js";
import { ls } from "../../ops/ls.js";
import { tree } from "../../ops/tree.js";
import { getS3Key } from "../../ops/versioning.js";
import { createTestContext } from "../../test-utils.js";
import { AgentS3Client } from "../client.js";

type ListObjectsV2Response = Omit<ListObjectsV2CommandOutput, "$metadata">;

function createClient() {
  return new AgentS3Client({
    provider: "minio",
    bucket: "test-bucket",
    region: "us-east-1",
    endpoint: "http://localhost:9000",
    accessKeyId: "minioadmin",
    secretAccessKey: "minioadmin",
  });
}

type SdkClients = Record<
  "client" | "presignClient",
  { config: { credentials: () => Promise<Record<string, unknown>> } }
>;

/** Run `fn` with these variables set (`undefined` unsets one), then restore the old values. */
async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(vars);
  try {
    await fn();
  } finally {
    apply(saved);
  }
}

function mockListResponses(responses: Array<ListObjectsV2Response | Error>) {
  const client = createClient();
  const requests: ListObjectsV2Command[] = [];
  const mock = {
    send(command: ListObjectsV2Command) {
      requests.push(command);
      const response = responses.shift();
      if (!response) throw new Error("Unexpected ListObjectsV2 request");
      if (response instanceof Error) return Promise.reject(response);
      return Promise.resolve(response);
    },
  };
  (client as unknown as { client: typeof mock }).client = mock;
  return { client, requests };
}

describe("S3 Client", () => {
  test("initializes with config", () => {
    const client = createClient();

    expect(client).toBeDefined();
    expect(client.versioningEnabled).toBe(false);
  });

  test("signs with the configured key pair", async () => {
    const { client, presignClient } = createClient() as unknown as SdkClients;
    for (const sdk of [client, presignClient]) {
      await expect(sdk.config.credentials()).resolves.toMatchObject({
        accessKeyId: "minioadmin",
        secretAccessKey: "minioadmin",
      });
    }
  });

  test("without a key pair, takes temporary credentials from the AWS SDK's default chain", async () => {
    // Environment variables are the chain's first source; AWS_PROFILE would make it skip them.
    await withEnv(
      {
        AWS_ACCESS_KEY_ID: "ASIAEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "example-secret",
        AWS_SESSION_TOKEN: "example-token",
        AWS_PROFILE: undefined,
      },
      async () => {
        const s3 = new AgentS3Client({
          provider: "s3",
          bucket: "test-bucket",
          region: "us-east-1",
          endpoint: "https://s3.us-east-1.amazonaws.com",
          accessKeyId: "",
          secretAccessKey: "",
        });
        const { client, presignClient } = s3 as unknown as SdkClients;
        for (const sdk of [client, presignClient]) {
          await expect(sdk.config.credentials()).resolves.toMatchObject({
            accessKeyId: "ASIAEXAMPLE",
            secretAccessKey: "example-secret",
            sessionToken: "example-token",
          });
        }
        const url = new URL(await s3.getPresignedUrl("some/key.txt", 60));
        expect(url.searchParams.get("X-Amz-Security-Token")).toBe("example-token");
      },
    );
  });

  test("rejects half a key pair", () => {
    const base = { provider: "s3", bucket: "test-bucket", region: "us-east-1", endpoint: "http://localhost:9000" };
    expect(() => new AgentS3Client({ ...base, accessKeyId: "minioadmin", secretAccessKey: "" })).toThrow(
      "S3 accessKeyId is set but secretAccessKey is not",
    );
    expect(() => new AgentS3Client({ ...base, accessKeyId: "", secretAccessKey: "minioadmin" })).toThrow(
      "S3 secretAccessKey is set but accessKeyId is not",
    );
  });

  test("sets bounded connection and idle socket timeouts", async () => {
    const client = createClient() as unknown as {
      client: {
        config: {
          requestHandler: { configProvider: Promise<unknown> };
          maxAttempts: () => Promise<number>;
        };
      };
    };

    await expect(client.client.config.requestHandler.configProvider).resolves.toMatchObject({
      connectionTimeout: 5_000,
      socketTimeout: 30_000,
      requestTimeout: undefined,
    });
    await expect(client.client.config.maxAttempts()).resolves.toBe(3);
  });

  test("initializes with versioningEnabled from config", () => {
    const client = new AgentS3Client({
      provider: "minio",
      bucket: "test-bucket",
      region: "us-east-1",
      endpoint: "http://localhost:9000",
      accessKeyId: "minioadmin",
      secretAccessKey: "minioadmin",
      versioningEnabled: true,
    });

    expect(client.versioningEnabled).toBe(true);
  });

  test("capabilities.versioning tracks the mutable versioningEnabled flag (startup reconciliation)", () => {
    // The daemon reconciles `versioningEnabled` with the bucket's real state at
    // startup (`s3.versioningEnabled = await s3.checkVersioningEnabled()`); this
    // only fixes the revert/diff gate if the `capabilities` getter reads the
    // live field rather than a value frozen at construction.
    const client = new AgentS3Client({
      provider: "minio",
      bucket: "test-bucket",
      region: "us-east-1",
      endpoint: "http://localhost:9000",
      accessKeyId: "minioadmin",
      secretAccessKey: "minioadmin",
    });

    expect(client.capabilities.versioning).toBe(false);
    client.versioningEnabled = true;
    expect(client.capabilities.versioning).toBe(true);
  });

  test("getPresignedUrl uses publicEndpoint host when set", async () => {
    const client = new AgentS3Client({
      provider: "minio",
      bucket: "test-bucket",
      region: "us-east-1",
      endpoint: "http://internal-minio:9000",
      publicEndpoint: "https://public.s3.example.com",
      accessKeyId: "minioadmin",
      secretAccessKey: "minioadmin",
    });

    const url = await client.getPresignedUrl("some/key.txt", 3600);
    const parsed = new URL(url);
    expect(parsed.host).toBe("public.s3.example.com");
    expect(parsed.host).not.toBe("internal-minio:9000");
  });

  test("getPresignedUrl falls back to endpoint when publicEndpoint is not set", async () => {
    const client = new AgentS3Client({
      provider: "minio",
      bucket: "test-bucket",
      region: "us-east-1",
      endpoint: "http://localhost:9000",
      accessKeyId: "minioadmin",
      secretAccessKey: "minioadmin",
    });

    const url = await client.getPresignedUrl("some/key.txt", 3600);
    const parsed = new URL(url);
    expect(parsed.host).toBe("localhost:9000");
  });

  test("getPresignedUrl signs at the given signingDate, not at the moment it runs", async () => {
    const client = createClient();
    const signingDate = new Date(Date.now() - 5000);
    const parsed = new URL(await client.getPresignedUrl("some/key.txt", 30, undefined, undefined, signingDate));
    const stamp = signingDate.toISOString().replace(/[-:]|\.\d{3}/g, "");
    expect(parsed.searchParams.get("X-Amz-Date")).toBe(stamp);
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("30");
  });

  test("getObject sends a range as the Range header and returns only those bytes", async () => {
    const client = createClient();
    const sent: GetObjectCommand[] = [];
    (client as unknown as { client: unknown }).client = {
      send(command: GetObjectCommand) {
        sent.push(command);
        return Promise.resolve({
          Body: { transformToByteArray: async () => new Uint8Array([2, 3, 4]) },
          ContentLength: 3,
          ContentType: "video/mp4",
          ...(command.input.Range && { ContentRange: "bytes 2-4/10" }),
        });
      },
    };

    const got = await client.getObject("org/drives/d/v.mp4", undefined, { range: { start: 2, end: 4 } });
    expect(sent[0].input.Range).toBe("bytes=2-4");
    expect([...got.body]).toEqual([2, 3, 4]);
    expect(got.contentType).toBe("video/mp4");
    // The size of the object the bytes came from, from the same answer.
    expect(got.totalSize).toBe(10);

    const whole = await client.getObject("org/drives/d/v.mp4");
    expect(sent[1].input.Range).toBeUndefined();
    expect(whole.totalSize).toBeUndefined();
  });

  test("lists every page and preserves the request fields", async () => {
    const { client, requests } = mockListResponses([
      {
        Contents: [{ Key: "docs/first.txt", Size: 1 }],
        CommonPrefixes: [{ Prefix: "docs/a/" }],
        IsTruncated: true,
        NextContinuationToken: "next-page",
      },
      {
        Contents: [{ Key: "docs/later.txt", Size: 2 }],
        CommonPrefixes: [{ Prefix: "docs/a/" }, { Prefix: "docs/b/" }],
        IsTruncated: false,
      },
    ]);

    const result = await client.listObjects("docs/", { delimiter: "/" });

    expect(result.objects.map((object) => object.key)).toEqual([
      "docs/first.txt",
      "docs/later.txt",
    ]);
    expect(result.prefixes).toEqual(["docs/a/", "docs/b/"]);
    expect(requests.map((request) => request.input)).toEqual([
      { Bucket: "test-bucket", Prefix: "docs/", Delimiter: "/" },
      {
        Bucket: "test-bucket",
        Prefix: "docs/",
        Delimiter: "/",
        ContinuationToken: "next-page",
      },
    ]);
  });

  test("accepts delimiter-only and empty final pages", async () => {
    const { client } = mockListResponses([
      {
        CommonPrefixes: [{ Prefix: "docs/a/" }],
        IsTruncated: true,
        NextContinuationToken: "last-page",
      },
      { IsTruncated: false },
    ]);

    await expect(client.listObjects("docs/", { delimiter: "/" })).resolves.toEqual({
      objects: [],
      prefixes: ["docs/a/"],
    });
  });

  test("maxKeys asks for that many keys and stops after one page", async () => {
    const { client, requests } = mockListResponses([
      {
        Contents: [{ Key: "docs/first.txt", Size: 1 }],
        IsTruncated: true,
        NextContinuationToken: "next-page",
      },
    ]);

    const result = await client.listObjects("docs/", { maxKeys: 1 });

    expect(result.objects.map((object) => object.key)).toEqual(["docs/first.txt"]);
    expect(requests.map((request) => request.input)).toEqual([
      { Bucket: "test-bucket", Prefix: "docs/", MaxKeys: 1 },
    ]);
  });

  test("rejects a later-page failure instead of returning a partial listing", async () => {
    const { client } = mockListResponses([
      {
        Contents: [{ Key: "docs/first.txt", Size: 1 }],
        IsTruncated: true,
        NextContinuationToken: "next-page",
      },
      new Error("S3 unavailable"),
    ]);

    await expect(client.listObjects("docs/")).rejects.toThrow("S3 unavailable");
  });

  test("rejects truncated pages without a usable continuation token", async () => {
    const { client } = mockListResponses([{ IsTruncated: true }]);

    await expect(client.listObjects("docs/")).rejects.toThrow("without a continuation token");
  });

  test("rejects repeating continuation tokens", async () => {
    const { client } = mockListResponses([
      { IsTruncated: true, NextContinuationToken: "same-token" },
      { IsTruncated: true, NextContinuationToken: "same-token" },
    ]);

    await expect(client.listObjects("docs/")).rejects.toThrow("repeating continuation token");
  });

  test("glob and tree include an object from a later page", async () => {
    const { ctx } = createTestContext();
    const prefix = getS3Key(ctx.orgId, ctx.driveId, "/");

    const globClient = mockListResponses([
      { Contents: [{ Key: `${prefix}first.txt`, Size: 1 }], IsTruncated: true, NextContinuationToken: "next" },
      { Contents: [{ Key: `${prefix}later.txt`, Size: 2 }], IsTruncated: false },
    ]).client;
    ctx.s3 = globClient;
    await expect(glob(ctx, { pattern: "later.txt" })).resolves.toEqual({
      matches: [{ path: "/later.txt", size: 2, modifiedAt: expect.any(Date) }],
    });

    const treeClient = mockListResponses([
      { Contents: [{ Key: `${prefix}first.txt`, Size: 1 }], IsTruncated: true, NextContinuationToken: "next" },
      { Contents: [{ Key: `${prefix}later.txt`, Size: 2 }], IsTruncated: false },
    ]).client;
    ctx.s3 = treeClient;
    await expect(tree(ctx, {})).resolves.toEqual({
      tree: [
        { name: "first.txt", type: "file", size: 1, modifiedAt: expect.any(Date) },
        { name: "later.txt", type: "file", size: 2, modifiedAt: expect.any(Date) },
      ],
    });
  });

  test("ls includes prefixes returned on a later delimiter page", async () => {
    const { ctx } = createTestContext();
    const prefix = getS3Key(ctx.orgId, ctx.driveId, "/");
    ctx.s3 = mockListResponses([
      { CommonPrefixes: [{ Prefix: `${prefix}first/` }], IsTruncated: true, NextContinuationToken: "next" },
      { CommonPrefixes: [{ Prefix: `${prefix}later/` }], IsTruncated: false },
      // Neither folder has a files row, so each one is checked for a current object.
      { Contents: [{ Key: `${prefix}first/a.txt`, Size: 1 }], IsTruncated: true, NextContinuationToken: "more" },
      { Contents: [{ Key: `${prefix}later/b.txt`, Size: 1 }], IsTruncated: false },
    ]).client;

    await expect(ls(ctx, {})).resolves.toEqual({
      entries: [
        { name: "first", type: "directory", size: 0 },
        { name: "later", type: "directory", size: 0 },
      ],
    });
  });
});
