import { describe, test, expect, setSystemTime, spyOn } from "bun:test";
import {
  GetObjectCommand,
  ListObjectsV2Command,
  type ListObjectsV2CommandOutput,
} from "@aws-sdk/client-s3";
import { glob } from "../../ops/glob.js";
import { ls } from "../../ops/ls.js";
import { tree } from "../../ops/tree.js";
import { getS3Key } from "../../ops/versioning.js";
import { presignedUrlExpiry } from "../../ops/share.js";
import { createTestContext } from "../../test-utils.js";
import { AgentS3Client } from "../client.js";
import type { S3StorageConfig } from "../../config.js";
import { StorageUnavailableError } from "../../errors.js";

type ListObjectsV2Response = Omit<ListObjectsV2CommandOutput, "$metadata">;

function createClient(overrides: Partial<S3StorageConfig> = {}) {
  return new AgentS3Client({
    provider: "minio",
    bucket: "test-bucket",
    region: "us-east-1",
    endpoint: "http://localhost:9000",
    accessKeyId: "minioadmin",
    secretAccessKey: "minioadmin",
    ...overrides,
  });
}

const keyless = { accessKeyId: "", secretAccessKey: "" };

/** Temporary credentials in the environment, the default chain's first source; AWS_PROFILE would make it skip them. */
const temporaryCredentialsEnv = {
  AWS_ACCESS_KEY_ID: "ASIAEXAMPLE",
  AWS_SECRET_ACCESS_KEY: "example-secret",
  AWS_SESSION_TOKEN: "example-token",
  AWS_CREDENTIAL_EXPIRATION: undefined,
  AWS_PROFILE: undefined,
};

/** Every source of the default chain empty or unreachable. */
const noCredentialsEnv = {
  AWS_ACCESS_KEY_ID: undefined,
  AWS_SECRET_ACCESS_KEY: undefined,
  AWS_SESSION_TOKEN: undefined,
  AWS_PROFILE: undefined,
  AWS_CONFIG_FILE: "/nonexistent/aws-config",
  AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/aws-credentials",
  AWS_ROLE_ARN: undefined,
  AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
  AWS_ENDPOINT_URL_STS: undefined,
  AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
  AWS_EC2_METADATA_DISABLED: "true",
};

/** Run `fn` against a stand-in for the EKS Pod Identity agent: its n-th credentials request gets `answer(n)`. */
async function withPodIdentityAgent(answer: (n: number) => Response | Promise<Response>, fn: () => Promise<void>) {
  let n = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => answer(++n) });
  try {
    await withEnv({ ...noCredentialsEnv, AWS_CONTAINER_CREDENTIALS_FULL_URI: `http://127.0.0.1:${server.port}/` }, fn);
  } finally {
    await server.stop();
  }
}

const containerCredentials = (accessKeyId: string, lifetimeMs: number) =>
  Response.json({
    AccessKeyId: accessKeyId,
    SecretAccessKey: "secret",
    Token: "token",
    Expiration: new Date(Date.now() + lifetimeMs).toISOString(),
  });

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
    await withEnv(temporaryCredentialsEnv, async () => {
      const s3 = createClient(keyless);
      const { client, presignClient } = s3 as unknown as SdkClients;
      const credentials = await client.config.credentials();
      expect(credentials).toMatchObject({
        accessKeyId: "ASIAEXAMPLE",
        secretAccessKey: "example-secret",
        sessionToken: "example-token",
      });
      // One provider for both clients: the presign client gets the same cached credentials.
      expect(await presignClient.config.credentials()).toBe(credentials);
      const url = new URL(await s3.getPresignedUrl("some/key.txt", 60));
      expect(url.searchParams.get("X-Amz-Security-Token")).toBe("example-token");
    });
  });

  test("rejects half a key pair", () => {
    expect(() => createClient({ secretAccessKey: "" })).toThrow("S3 accessKeyId is set but secretAccessKey is not");
    expect(() => createClient({ accessKeyId: "" })).toThrow("S3 secretAccessKey is set but accessKeyId is not");
  });

  test("caps presigned URLs at the expiry of the temporary credentials that sign them", async () => {
    const credentialsExpire = new Date(Date.now() + 10 * 60_000);
    await withEnv({ ...temporaryCredentialsEnv, AWS_CREDENTIAL_EXPIRATION: credentialsExpire.toISOString() }, async () => {
      const s3 = createClient(keyless);
      for (const url of [
        await s3.getPresignedUrl("some/key.txt", 86400),
        await s3.getPresignedUploadPartUrl("some/key.txt", "upload-id", 1, 900),
      ]) {
        const expiry = presignedUrlExpiry(url)!;
        expect(expiry.expiresIn).toBeGreaterThan(590);
        expect(expiry.expiresIn).toBeLessThanOrEqual(600);
        expect(expiry.expiresAt.getTime()).toBeLessThanOrEqual(credentialsExpire.getTime());
      }
      const afterExpiry = new Date(credentialsExpire.getTime() + 60_000);
      const expired = await s3.getPresignedUrl("some/key.txt", 60, undefined, undefined, afterExpiry).catch((err) => err);
      expect(expired).toBeInstanceOf(StorageUnavailableError);
      expect(expired.message).toContain("no presigned URL can be signed with them");
    });
  });

  test("renews credentials about to expire before signing, so the URL gets the new ones' lifetime", async () => {
    const soon = new Date(Date.now() + 2 * 60_000).toISOString();
    await withEnv({ ...temporaryCredentialsEnv, AWS_CREDENTIAL_EXPIRATION: soon }, async () => {
      const s3 = createClient(keyless);
      await s3.getPresignedUrl("some/key.txt", 60);
      // The source now has new credentials; the SDK's cache still holds the ones expiring in 2 minutes.
      process.env.AWS_ACCESS_KEY_ID = "ASIARENEWED";
      process.env.AWS_CREDENTIAL_EXPIRATION = new Date(Date.now() + 3_600_000).toISOString();
      const url = new URL(await s3.getPresignedUrl("some/key.txt", 900));
      expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
      expect(url.searchParams.get("X-Amz-Credential")).toStartWith("ASIARENEWED/");
    });
  });

  test("renews Pod Identity credentials about to expire before signing", async () => {
    const answer = (n: number) => (n === 1 ? containerCredentials("ASIAOLD", 2 * 60_000) : containerCredentials("ASIANEW", 3_600_000));
    await withPodIdentityAgent(answer, async () => {
      const url = new URL(await createClient(keyless).getPresignedUrl("some/key.txt", 900));
      expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
      expect(url.searchParams.get("X-Amz-Credential")).toStartWith("ASIANEW/");
    });
  });

  test("a renewal slower than the wait signs with the credentials at hand", async () => {
    // The renewal is answered after 500 ms: past the 50 ms wait, within the SDK's 1 s timeout for the agent.
    const answer = (n: number) =>
      n === 1 ? containerCredentials("ASIAOLD", 2 * 60_000) : Bun.sleep(500).then(() => containerCredentials("ASIANEW", 3_600_000));
    await withPodIdentityAgent(answer, async () => {
      const s3 = createClient(keyless);
      (s3 as unknown as { renewalWaitMs: number }).renewalWaitMs = 50;
      const url = await s3.getPresignedUrl("some/key.txt", 900);
      expect(new URL(url).searchParams.get("X-Amz-Credential")).toStartWith("ASIAOLD/");
      expect(presignedUrlExpiry(url)!.expiresIn).toBeLessThanOrEqual(120);
    });
  });

  test("a failed renewal signs with the credentials at hand, and is not forced again for a minute", async () => {
    const soon = new Date(Date.now() + 2 * 60_000).toISOString();
    await withEnv({ ...temporaryCredentialsEnv, AWS_CREDENTIAL_EXPIRATION: soon }, async () => {
      const s3 = createClient(keyless);
      await s3.getPresignedUrl("some/key.txt", 60);
      const provider = spyOn(
        s3 as unknown as { credentialProvider: (options?: { forceRefresh?: boolean }) => Promise<unknown> },
        "credentialProvider",
      );
      const forced = () => provider.mock.calls.filter(([options]) => options?.forceRefresh).length;
      const signWithCached = async (maxSeconds: number) => {
        const url = await s3.getPresignedUrl("some/key.txt", 900);
        expect(new URL(url).searchParams.get("X-Amz-Credential")).toStartWith("ASIAEXAMPLE/");
        expect(presignedUrlExpiry(url)!.expiresIn).toBeLessThanOrEqual(maxSeconds);
      };
      // The source loses its credentials: a renewal fails, the SDK still holds the ones expiring in 2 minutes.
      await withEnv(noCredentialsEnv, async () => {
        await signWithCached(120);
        await signWithCached(120);
        expect(forced()).toBe(1);
        setSystemTime(new Date(Date.now() + 61_000));
        try {
          await signWithCached(59);
          expect(forced()).toBe(2);
        } finally {
          setSystemTime();
        }
      });
    });
  });

  test("expired credentials leave storage unavailable instead of reaching S3", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    await withEnv({ ...temporaryCredentialsEnv, AWS_CREDENTIAL_EXPIRATION: past }, async () => {
      const s3 = createClient(keyless);
      for (const attempt of [() => s3.headObject("some/key.txt"), () => s3.getPresignedUrl("some/key.txt", 60)]) {
        const error = await attempt().catch((err) => err);
        expect(error).toBeInstanceOf(StorageUnavailableError);
        expect(error.message).toBe(`The storage credentials expired at ${past} and could not be renewed`);
      }
    });
  });

  test("storage is unavailable, for requests and presigning alike, when the default chain gets no credentials", async () => {
    // STS refusing the role, as when an IRSA trust policy does not match the service account.
    const sts = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          "<ErrorResponse><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>Not authorized to perform sts:AssumeRoleWithWebIdentity</Message></Error></ErrorResponse>",
          { status: 403, headers: { "content-type": "text/xml" } },
        ),
    });
    const webIdentity = { AWS_ROLE_ARN: "arn:aws:iam::123456789012:role/agent-fs", AWS_ENDPOINT_URL_STS: `http://127.0.0.1:${sts.port}` };
    try {
      for (const env of [
        {}, // no credentials anywhere
        { ...webIdentity, AWS_WEB_IDENTITY_TOKEN_FILE: import.meta.path }, // STS refuses the role; any file serves as the token
        { ...webIdentity, AWS_WEB_IDENTITY_TOKEN_FILE: "/nonexistent/token" }, // the token file is missing
      ]) {
        await withEnv({ ...noCredentialsEnv, ...env }, async () => {
          const s3 = createClient(keyless);
          for (const attempt of [() => s3.headObject("some/key.txt"), () => s3.getPresignedUrl("some/key.txt", 60)]) {
            const error = await attempt().catch((err) => err);
            expect(error).toBeInstanceOf(StorageUnavailableError);
            expect(error.message).toBe("Storage credentials could not be loaded");
            expect(error.cause).toBeInstanceOf(Error);
          }
        });
      }
    } finally {
      sts.stop(true);
    }
  });

  test("a fixed key pair keeps the lifetime a presigned URL was asked for", async () => {
    const s3 = createClient();
    expect(presignedUrlExpiry(await s3.getPresignedUrl("some/key.txt", 86400))?.expiresIn).toBe(86400);
    expect(presignedUrlExpiry(await s3.getPresignedUploadPartUrl("some/key.txt", "upload-id", 1, 900))?.expiresIn).toBe(900);
  });

  test("a presigned part URL carries no checksum, so the store accepts whatever part is sent", async () => {
    const url = new URL(await createClient().getPresignedUploadPartUrl("some/key.txt", "upload-id", 1, 900));
    expect([...url.searchParams.keys()].filter((name) => name.includes("checksum"))).toEqual([]);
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

  test("large puts reuse the open connection", async () => {
    const clientPorts: number[] = [];
    const s3 = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, server) {
        clientPorts.push(server.requestIP(req)!.port);
        await req.arrayBuffer();
        return new Response(null, { headers: { ETag: '"x"' } });
      },
    });
    try {
      const client = createClient({ endpoint: `http://127.0.0.1:${s3.port}` });
      // The SDK's default threshold for `Expect: 100-continue`.
      const body = new Uint8Array(2 * 1024 * 1024);
      for (let i = 0; i < 3; i++) await client.putObject("o/drives/d/big.bin", body);
      expect(clientPorts).toHaveLength(3);
      expect(new Set(clientPorts).size).toBe(1);
    } finally {
      s3.stop(true);
    }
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
    const { ctx } = await createTestContext();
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
    const { ctx } = await createTestContext();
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
