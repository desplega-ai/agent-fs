import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestConfigDir } from "@/core/test-utils.js";
import { configCommands } from "../commands/config-cmd.js";

// `config validate` goes through config loading, as every command does, against
// two loopback fixtures: an S3 that records each request, and a container
// credentials endpoint serving temporary credentials the way EKS Pod Identity
// and ECS do.

const LIST_RESULT =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
  "<Name>bucket</Name><Prefix></Prefix><KeyCount>0</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>" +
  "</ListBucketResult>";

/** Every variable that can change where the config or the AWS SDK finds S3 settings or credentials. */
const ENV_NAMES = [
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_CREDENTIAL_EXPIRATION", "AWS_PROFILE",
  "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_EC2_METADATA_DISABLED", "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AWS_ROLE_ARN", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_AUTHORIZATION_TOKEN", "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", "AWS_ENDPOINT_URL_S3", "AWS_REGION",
  "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_ENDPOINT", "S3_BUCKET", "S3_REGION", "S3_PROVIDER",
  "S3_PUBLIC_ENDPOINT", "BUCKET_NAME", "AGENT_FS_STORAGE_PROVIDER", "OPENAI_API_KEY", "GEMINI_API_KEY",
];

const savedEnv = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
let s3Requests: { authorization: string; sessionToken: string | null }[];
let credentialRequests: number;

const s3 = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    s3Requests.push({
      authorization: request.headers.get("authorization") ?? "",
      sessionToken: request.headers.get("x-amz-security-token"),
    });
    return new Response(LIST_RESULT, { headers: { "content-type": "application/xml" } });
  },
});
const credentials = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    credentialRequests++;
    return Response.json({
      AccessKeyId: "ASIAPODIDENTITY",
      SecretAccessKey: "pod-identity-secret",
      Token: "pod-identity-session-token",
      Expiration: new Date(Date.now() + 3_600_000).toISOString(),
    });
  },
});

let testHome: string;
let cleanup: () => void;
let log: ReturnType<typeof spyOn>;
let exit: ReturnType<typeof spyOn>;

afterAll(() => {
  s3.stop(true);
  credentials.stop(true);
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(() => {
  ({ dir: testHome, cleanup } = createTestConfigDir());
  for (const name of ENV_NAMES) delete process.env[name];
  // Only the fixtures may answer: no shared config files, no instance metadata.
  Object.assign(process.env, {
    AWS_CONFIG_FILE: join(testHome, "no-aws-config"),
    AWS_SHARED_CREDENTIALS_FILE: join(testHome, "no-aws-credentials"),
    AWS_EC2_METADATA_DISABLED: "true",
    AWS_CONTAINER_CREDENTIALS_FULL_URI: `http://127.0.0.1:${credentials.port}/v1/credentials`,
  });
  s3Requests = [];
  credentialRequests = 0;
  log = spyOn(console, "log").mockImplementation(() => {});
  // validate exits 1 when an unrelated check (database, auth) fails; only its S3 lines matter here.
  exit = spyOn(process, "exit").mockImplementation((() => undefined) as never);
});

afterEach(() => {
  log.mockRestore();
  exit.mockRestore();
  cleanup();
});

function writeS3Config(keys: { accessKeyId: string; secretAccessKey: string }) {
  writeFileSync(join(testHome, "config.json"), JSON.stringify({
    s3: { provider: "s3", endpoint: `http://127.0.0.1:${s3.port}`, bucket: "bucket", region: "us-east-1", ...keys },
    embedding: { provider: "openai", model: "", apiKey: "" },
  }));
}

/** The S3 lines `config validate` printed. */
async function validateS3(): Promise<string[]> {
  log.mockClear();
  await configCommands().parseAsync(["validate"], { from: "user" });
  return log.mock.calls.flat().map(String).filter((line: string) => line.includes(" S3 "));
}

/** validate reports the default chain and connects, and every S3 request carries these credentials. */
async function expectConnectedWith(accessKeyId: string, sessionToken: string) {
  const [config, connectivity] = await validateS3();
  expect(config).toContain("✓ S3 config:");
  expect(config).toContain("(AWS default credentials)");
  expect(connectivity).toContain("✓ S3 connectivity: Connected");
  expect(s3Requests.length).toBeGreaterThan(0);
  for (const request of s3Requests) {
    expect(request.authorization).toContain(`Credential=${accessKeyId}/`);
    expect(request.sessionToken).toBe(sessionToken);
  }
}

test("with no key pair, validate reaches S3 with the container endpoint's temporary credentials", async () => {
  writeS3Config({ accessKeyId: "", secretAccessKey: "" });
  await expectConnectedWith("ASIAPODIDENTITY", "pod-identity-session-token");
  expect(credentialRequests).toBeGreaterThan(0);
});

test("keys saved by an earlier setup stop being used once both are cleared with config set", async () => {
  writeS3Config({ accessKeyId: "minioadmin", secretAccessKey: "minioadmin" });
  await configCommands().parseAsync(["set", "s3.accessKeyId", ""], { from: "user" });
  await configCommands().parseAsync(["set", "s3.secretAccessKey", ""], { from: "user" });
  await expectConnectedWith("ASIAPODIDENTITY", "pod-identity-session-token");
});

test("temporary credentials in AWS_* variables reach S3 with their session token, over saved keys", async () => {
  writeS3Config({ accessKeyId: "minioadmin", secretAccessKey: "minioadmin" });
  delete process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI;
  Object.assign(process.env, {
    AWS_ACCESS_KEY_ID: "ASIAFROMENV",
    AWS_SECRET_ACCESS_KEY: "env-secret",
    AWS_SESSION_TOKEN: "env-session-token",
  });
  await expectConnectedWith("ASIAFROMENV", "env-session-token");
});

test("half a key pair fails the S3 config check before any request", async () => {
  writeS3Config({ accessKeyId: "AKIAHALFPAIR", secretAccessKey: "" });
  expect(await validateS3()).toEqual([
    expect.stringContaining("✗ S3 config: S3 accessKeyId is set but secretAccessKey is not"),
  ]);
  expect(s3Requests).toHaveLength(0);
  expect(credentialRequests).toBe(0);
});
