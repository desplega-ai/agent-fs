import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  getConfig,
  setConfig,
  setConfigValue,
  getHome,
  getEmbeddingMaxBytes,
  getEmbeddingExcludeDrives,
  getRegisterAllowedDomains,
} from "./config.js";
import type { S3StorageConfig } from "./config.js";
import { createTestConfigDir } from "./test-utils.js";

/**
 * All env vars that applyEnvOverrides reads.
 * We save and clear these before each test to prevent .env leakage.
 */
const OVERRIDE_ENV_VARS = [
  "AWS_ENDPOINT_URL_S3",
  "S3_ENDPOINT",
  "S3_PUBLIC_ENDPOINT",
  "AWS_ACCESS_KEY_ID",
  "S3_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "S3_SECRET_ACCESS_KEY",
  "BUCKET_NAME",
  "S3_BUCKET",
  "AWS_REGION",
  "S3_REGION",
  "S3_PROVIDER",
  "AGENT_FS_STORAGE_PROVIDER",
  "AGENT_FS_LOCAL_ROOT",
  "AGENT_FS_MAX_UPLOAD_BYTES",
  "AGENT_FS_EMBEDDING_MAX_BYTES",
  "AGENT_FS_EMBEDDING_EXCLUDE_DRIVES",
  "AGENT_FS_REGISTER_ALLOWED_DOMAINS",
  "AGENT_FS_RATE_LIMIT",
  "SERVER_PORT",
  "SERVER_HOST",
  "EMBEDDING_PROVIDER",
  "EMBEDDING_MODEL",
  "EMBEDDING_API_KEY",
  "AUTH_API_KEY", // used in one test to verify it's NOT read
];

/**
 * Save current values and neutralize them in process.env.
 * We set to "" rather than delete because Bun auto-loads .env
 * and `delete process.env[key]` may not stick for .env-sourced vars.
 * The applyEnvOverrides function uses truthiness checks, so "" is safe.
 */
function clearOverrideEnvVars(): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const key of OVERRIDE_ENV_VARS) {
    saved[key] = process.env[key];
    process.env[key] = "";
  }
  return saved;
}

/** Restore previously saved env vars */
function restoreEnvVars(saved: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(saved)) {
    if (value !== undefined) {
      process.env[key] = value;
    } else {
      process.env[key] = "";
    }
  }
}

describe("Config system", () => {
  let testHome: string;
  let cleanup: () => void;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = clearOverrideEnvVars();
    ({ dir: testHome, cleanup } = createTestConfigDir());
  });

  afterEach(() => {
    cleanup();
    restoreEnvVars(savedEnv);
  });

  test.each(["", "0", "-1", "1.5", "1e3", "+1", "12bytes", "Infinity", "9007199254740992"])("invalid embedding byte cap %s means no cap", (value) => {
    process.env.AGENT_FS_EMBEDDING_MAX_BYTES = value;
    expect(getEmbeddingMaxBytes()).toBeUndefined();
  });

  test("embedding drive exclusions trim IDs and ignore empty entries", () => {
    delete process.env.AGENT_FS_EMBEDDING_EXCLUDE_DRIVES;
    expect(getEmbeddingExcludeDrives()).toEqual([]);
    process.env.AGENT_FS_EMBEDDING_EXCLUDE_DRIVES = " , , ";
    expect(getEmbeddingExcludeDrives()).toEqual([]);
    process.env.AGENT_FS_EMBEDDING_EXCLUDE_DRIVES = " drive-b, drive-a ,, drive-b, ";
    expect(getEmbeddingExcludeDrives()).toEqual(["drive-a", "drive-b"]);
  });

  test("register allowed domains trim, lowercase and ignore empty entries", () => {
    delete process.env.AGENT_FS_REGISTER_ALLOWED_DOMAINS;
    expect(getRegisterAllowedDomains()).toEqual([]);
    process.env.AGENT_FS_REGISTER_ALLOWED_DOMAINS = " , , ";
    expect(getRegisterAllowedDomains()).toEqual([]);
    process.env.AGENT_FS_REGISTER_ALLOWED_DOMAINS = " Acme.com ,, acme.io, ACME.COM ";
    expect(getRegisterAllowedDomains()).toEqual(["acme.com", "acme.io"]);
  });

  test("embedding byte cap accepts positive integer bytes", () => {
    expect(getEmbeddingMaxBytes()).toBeUndefined();
    for (const value of ["1", "1048576", " 42 ", "0042"]) {
      process.env.AGENT_FS_EMBEDDING_MAX_BYTES = value;
      expect(getEmbeddingMaxBytes()).toBe(Number(value));
    }
  });

  test("getHome returns AGENT_FS_HOME when set", () => {
    const home = getHome();
    expect(home).toBe(testHome);
  });

  test("getConfig creates directory and config.json with defaults", () => {
    const config = getConfig();

    expect((config.s3 as S3StorageConfig).bucket).toBe("agentfs");
    expect((config.s3 as S3StorageConfig).endpoint).toBe("http://localhost:9000");
    expect(config.server.port).toBe(7433);
    expect(config.server.host).toBe("127.0.0.1");
    expect(config.embedding.provider).toBe("local");
    expect(config.minio.managed).toBe(true);

    const configPath = join(testHome, "config.json");
    expect(existsSync(configPath)).toBe(true);
  });

  test("setConfig persists section-level changes", () => {
    getConfig(); // initialize

    setConfig("server", { port: 8080, host: "0.0.0.0" });

    const configPath = join(testHome, "config.json");
    const raw = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(raw.server.port).toBe(8080);
    expect(raw.server.host).toBe("0.0.0.0");
    expect(raw.s3.bucket).toBe("agentfs");
  });

  test("setConfigValue sets dot-path nested values", () => {
    getConfig();
    setConfigValue("s3.bucket", "custom-bucket");

    const configPath = join(testHome, "config.json");
    const raw = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(raw.s3.bucket).toBe("custom-bucket");
    expect(raw.s3.endpoint).toBe("http://localhost:9000");
  });
});

describe("Deep merge config", () => {
  let testHome: string;
  let cleanup: () => void;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = clearOverrideEnvVars();
    ({ dir: testHome, cleanup } = createTestConfigDir());
  });

  afterEach(() => {
    cleanup();
    restoreEnvVars(savedEnv);
  });

  test("deep merge preserves nested defaults when config.json has partial objects", () => {
    // Write a config.json with only server.port set (no host, cors, rateLimit)
    const configPath = join(testHome, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ server: { port: 9999 } }, null, 2)
    );

    const config = getConfig();

    // Overridden value
    expect(config.server.port).toBe(9999);
    // Preserved nested defaults
    expect(config.server.host).toBe("127.0.0.1");
    expect(config.server.cors).toEqual({ origins: ["*"] });
    expect(config.server.rateLimit).toEqual({ requestsPerMinute: 3000 });
    // Other sections untouched
    expect((config.s3 as S3StorageConfig).bucket).toBe("agentfs");
    expect(config.s3.provider).toBe("minio");
    expect(config.embedding.provider).toBe("local");
  });

  test("deep merge preserves s3 defaults when config.json only sets bucket", () => {
    const configPath = join(testHome, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ s3: { bucket: "my-bucket" } }, null, 2)
    );

    const config = getConfig();

    expect((config.s3 as S3StorageConfig).bucket).toBe("my-bucket");
    expect(config.s3.provider).toBe("minio");
    expect((config.s3 as S3StorageConfig).region).toBe("us-east-1");
    expect((config.s3 as S3StorageConfig).endpoint).toBe("http://localhost:9000");
  });

  test("non-minio S3 provider keeps default S3 fields (only local switches the shape)", () => {
    // A partial S3-compatible config with a non-default provider must still
    // inherit the sibling S3 defaults — all S3 providers share one shape, so it
    // must NOT be replaced wholesale the way a `local` switch is.
    const configPath = join(testHome, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ s3: { provider: "s3", bucket: "prod-bucket" } }, null, 2)
    );

    const config = getConfig();

    expect(config.s3.provider).toBe("s3");
    expect((config.s3 as S3StorageConfig).bucket).toBe("prod-bucket");
    expect((config.s3 as S3StorageConfig).region).toBe("us-east-1");
    expect((config.s3 as S3StorageConfig).endpoint).toBe("http://localhost:9000");
  });
});

describe("Env var overrides", () => {
  let testHome: string;
  let cleanup: () => void;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = clearOverrideEnvVars();
    ({ dir: testHome, cleanup } = createTestConfigDir());
  });

  afterEach(() => {
    cleanup();
    restoreEnvVars(savedEnv);
  });

  test.each([
    { provider: "local", model: "", apiKey: "", expectedModel: "", expectedKey: "" },
    { provider: "local", model: "nomic-embed-text-v1.5", apiKey: "", expectedModel: "nomic-embed-text-v1.5", expectedKey: "" },
    { provider: "gemini", model: "", apiKey: "", expectedModel: "", expectedKey: "" },
    { provider: "gemini", model: "gemini-model", apiKey: "gemini-key", expectedModel: "gemini-model", expectedKey: "gemini-key" },
    { provider: "openrouter", model: "", apiKey: "", expectedModel: "", expectedKey: "" },
    { provider: "openrouter", model: "openai/text-embedding-3-small", apiKey: "router-key", expectedModel: "openai/text-embedding-3-small", expectedKey: "router-key" },
    { provider: "cheaperinference", model: "", apiKey: "", expectedModel: "", expectedKey: "" },
    { provider: "cheaperinference", model: "text-embedding-3-small", apiKey: "ci-key", expectedModel: "text-embedding-3-small", expectedKey: "ci-key" },
    { provider: "trustedrouter", model: "", apiKey: "", expectedModel: "", expectedKey: "" },
    { provider: "trustedrouter", model: "openai/text-embedding-3-small", apiKey: "tr-key", expectedModel: "openai/text-embedding-3-small", expectedKey: "tr-key" },
    { provider: "aiapi-network", model: "", apiKey: "", expectedModel: "", expectedKey: "" },
    { provider: "aiapi-network", model: "text-embedding-3-large", apiKey: "aiapi-key", expectedModel: "text-embedding-3-large", expectedKey: "aiapi-key" },
    { provider: "openai", model: "", apiKey: "", expectedModel: "text-embedding-3-small", expectedKey: "openai-key" },
    { provider: "", model: "", apiKey: "", expectedModel: "text-embedding-3-small", expectedKey: "openai-key" },
  ])("embedding override $provider model=$model key=$apiKey", ({ provider, model, apiKey, expectedModel, expectedKey }) => {
    writeFileSync(join(testHome, "config.json"), JSON.stringify({
      embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "openai-key" },
    }));
    process.env.EMBEDDING_PROVIDER = provider;
    process.env.EMBEDDING_MODEL = model;
    process.env.EMBEDDING_API_KEY = apiKey;

    expect(getConfig().embedding).toEqual({
      provider: provider || "openai", model: expectedModel, apiKey: expectedKey,
    });
  });

  test.each(["local", "openai", "gemini", "openrouter", "cheaperinference", "trustedrouter", "aiapi-network"] as const)("embedding provider %s compares against the default local provider", (provider) => {
    process.env.EMBEDDING_PROVIDER = provider;
    for (const file of [{}, { embedding: { model: "file-model", apiKey: "file-key" } }]) {
      writeFileSync(join(testHome, "config.json"), JSON.stringify(file));
      expect(getConfig().embedding).toEqual({
        provider,
        model: provider === "local" ? file.embedding?.model ?? "" : "",
        apiKey: provider === "local" ? file.embedding?.apiKey ?? "" : "",
      });
    }
  });

  test("embedding overrides do not mutate defaults for files without an embedding section", () => {
    writeFileSync(join(testHome, "config.json"), "{}");
    process.env.EMBEDDING_PROVIDER = "gemini";
    process.env.EMBEDDING_MODEL = "env-model";
    process.env.EMBEDDING_API_KEY = "env-key";
    getConfig();
    process.env.EMBEDDING_PROVIDER = "";
    process.env.EMBEDDING_MODEL = "";
    process.env.EMBEDDING_API_KEY = "";
    expect(getConfig().embedding).toEqual({ provider: "local", model: "", apiKey: "" });
  });

  test("setConfigValue clears fields only when the effective provider changes and preserves file values under env overrides", () => {
    const configPath = join(testHome, "config.json");
    writeFileSync(configPath, JSON.stringify({
      embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "openai-key" },
      server: { port: 7000 },
    }));
    process.env.EMBEDDING_PROVIDER = "local";
    process.env.EMBEDDING_MODEL = "nomic-embed-text-v1.5";
    process.env.EMBEDDING_API_KEY = "env-key";
    process.env.SERVER_PORT = "9999";

    expect(setConfigValue("embedding.provider", "openai")).toBe(false);
    expect(JSON.parse(readFileSync(configPath, "utf-8")).embedding).toEqual({
      provider: "openai", model: "text-embedding-3-small", apiKey: "openai-key",
    });
    expect(setConfigValue("embedding.provider", "local")).toBe(true);
    let raw = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(raw.embedding).toEqual({ provider: "local", model: "", apiKey: "" });
    expect(raw.server.port).toBe(7000);

    setConfigValue("server.host", "localhost");
    raw = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(raw.embedding).toEqual({ provider: "local", model: "", apiKey: "" });
    expect(raw.server.port).toBe(7000);
  });

  test("setConfigValue preserves fields for the default local provider", () => {
    const configPath = join(testHome, "config.json");
    writeFileSync(configPath, JSON.stringify({
      embedding: { model: "embeddinggemma-2", apiKey: "file-key" },
    }));

    expect(setConfigValue("embedding.provider", "local")).toBe(false);
    expect(JSON.parse(readFileSync(configPath, "utf-8")).embedding).toEqual({
      provider: "local", model: "embeddinggemma-2", apiKey: "file-key",
    });
    expect(setConfigValue("embedding.provider", "openai")).toBe(true);
    expect(JSON.parse(readFileSync(configPath, "utf-8")).embedding).toEqual({
      provider: "openai", model: "", apiKey: "",
    });
  });

  test.each([
    { model: "", apiKey: "", removed: false },
    { model: "file-model", apiKey: "", removed: true },
    { model: "", apiKey: "file-key", removed: true },
  ])("setConfigValue reports removed fields for model=$model key=$apiKey", ({ model, apiKey, removed }) => {
    writeFileSync(join(testHome, "config.json"), JSON.stringify({
      embedding: { provider: "openai", model, apiKey },
    }));
    expect(setConfigValue("embedding.provider", "local")).toBe(removed);
  });

  test("setConfig preserves the file provider, model and key under env overrides", () => {
    const configPath = join(testHome, "config.json");
    writeFileSync(configPath, JSON.stringify({
      embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "openai-key" },
      server: { port: 7000 },
    }));
    process.env.EMBEDDING_PROVIDER = "local";
    process.env.EMBEDDING_MODEL = "embeddinggemma-2";
    process.env.EMBEDDING_API_KEY = "env-key";
    process.env.SERVER_PORT = "9999";
    getConfig();

    setConfig("s3", { provider: "local", root: join(testHome, "storage") });
    const raw = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(raw.embedding).toEqual({
      provider: "openai", model: "text-embedding-3-small", apiKey: "openai-key",
    });
    expect(raw.server.port).toBe(7000);
  });

  test("setConfigValue does not persist a rate limit from an earlier getConfig call", () => {
    const configPath = join(testHome, "config.json");
    writeFileSync(configPath, JSON.stringify({ server: { port: 7000 } }));
    process.env.AGENT_FS_RATE_LIMIT = "17";
    expect(getConfig().server.rateLimit?.requestsPerMinute).toBe(17);

    setConfigValue("server.host", "localhost");
    const raw = JSON.parse(readFileSync(configPath, "utf-8"));
    expect(raw.server.rateLimit.requestsPerMinute).toBe(3000);
    process.env.AGENT_FS_RATE_LIMIT = "";
    expect(getConfig().server.rateLimit?.requestsPerMinute).toBe(3000);
  });

  test("S3_* env vars override config.json values", () => {
    process.env.S3_ENDPOINT = "https://s3.example.com";
    process.env.S3_ACCESS_KEY_ID = "my-access-key";
    process.env.S3_SECRET_ACCESS_KEY = "my-secret-key";
    process.env.S3_BUCKET = "env-bucket";
    process.env.S3_REGION = "eu-west-1";
    process.env.S3_PROVIDER = "tigris";

    const config = getConfig();

    expect((config.s3 as S3StorageConfig).endpoint).toBe("https://s3.example.com");
    expect((config.s3 as S3StorageConfig).accessKeyId).toBe("my-access-key");
    expect((config.s3 as S3StorageConfig).secretAccessKey).toBe("my-secret-key");
    expect((config.s3 as S3StorageConfig).bucket).toBe("env-bucket");
    expect((config.s3 as S3StorageConfig).region).toBe("eu-west-1");
    expect(config.s3.provider).toBe("tigris");
  });

  test("Tigris AWS_* vars take precedence over S3_* vars", () => {
    // Set both AWS_* and S3_* — AWS_* should win
    process.env.AWS_ENDPOINT_URL_S3 = "https://tigris.example.com";
    process.env.S3_ENDPOINT = "https://s3-fallback.example.com";

    process.env.AWS_ACCESS_KEY_ID = "tigris-access-key";
    process.env.S3_ACCESS_KEY_ID = "s3-access-key";

    process.env.AWS_SECRET_ACCESS_KEY = "tigris-secret-key";
    process.env.S3_SECRET_ACCESS_KEY = "s3-secret-key";

    process.env.BUCKET_NAME = "tigris-bucket";
    process.env.S3_BUCKET = "s3-bucket";

    process.env.AWS_REGION = "auto";
    process.env.S3_REGION = "us-west-2";

    const config = getConfig();

    expect((config.s3 as S3StorageConfig).endpoint).toBe("https://tigris.example.com");
    expect((config.s3 as S3StorageConfig).accessKeyId).toBe("tigris-access-key");
    expect((config.s3 as S3StorageConfig).secretAccessKey).toBe("tigris-secret-key");
    expect((config.s3 as S3StorageConfig).bucket).toBe("tigris-bucket");
    expect((config.s3 as S3StorageConfig).region).toBe("auto");
  });

  test("SERVER_PORT is parsed as integer", () => {
    process.env.SERVER_PORT = "8080";

    const config = getConfig();

    expect(config.server.port).toBe(8080);
    expect(typeof config.server.port).toBe("number");
  });

  test("server and embedding env vars override config", () => {
    process.env.SERVER_PORT = "3000";
    process.env.SERVER_HOST = "0.0.0.0";
    process.env.EMBEDDING_PROVIDER = "openai";
    process.env.EMBEDDING_MODEL = "text-embedding-3-small";
    process.env.EMBEDDING_API_KEY = "sk-test-key";

    const config = getConfig();

    expect(config.server.port).toBe(3000);
    expect(config.server.host).toBe("0.0.0.0");
    expect(config.embedding.provider).toBe("openai");
    expect(config.embedding.model).toBe("text-embedding-3-small");
    expect(config.embedding.apiKey).toBe("sk-test-key");
  });

  test("env vars override defaults when no config.json exists", () => {
    process.env.S3_BUCKET = "env-only-bucket";
    process.env.SERVER_PORT = "5555";
    process.env.EMBEDDING_PROVIDER = "gemini";

    const config = getConfig();

    expect((config.s3 as S3StorageConfig).bucket).toBe("env-only-bucket");
    expect(config.server.port).toBe(5555);
    expect(config.embedding.provider).toBe("gemini");
    // Other defaults still intact
    expect((config.s3 as S3StorageConfig).endpoint).toBe("http://localhost:9000");
    expect(config.server.host).toBe("127.0.0.1");
  });

  test("env vars override config.json values (config.json exists with custom values)", () => {
    // Write a config.json with some values
    const configPath = join(testHome, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          s3: { bucket: "json-bucket", endpoint: "http://json-endpoint:9000" },
          server: { port: 7000 },
        },
        null,
        2
      )
    );

    // Env overrides should win over config.json
    process.env.S3_BUCKET = "env-wins-bucket";
    process.env.SERVER_PORT = "8888";

    const config = getConfig();

    expect((config.s3 as S3StorageConfig).bucket).toBe("env-wins-bucket");
    expect((config.s3 as S3StorageConfig).endpoint).toBe("http://json-endpoint:9000"); // not overridden by env
    expect(config.server.port).toBe(8888);
  });

  test("S3_PUBLIC_ENDPOINT sets s3.publicEndpoint", () => {
    process.env.S3_PUBLIC_ENDPOINT = "https://public.s3.example.com";

    const config = getConfig();

    expect((config.s3 as S3StorageConfig).publicEndpoint).toBe("https://public.s3.example.com");
    // s3.endpoint should remain at default (not overridden)
    expect((config.s3 as S3StorageConfig).endpoint).toBe("http://localhost:9000");
  });

  test("s3.publicEndpoint is undefined when S3_PUBLIC_ENDPOINT is unset", () => {
    const config = getConfig();

    expect((config.s3 as S3StorageConfig).publicEndpoint).toBeUndefined();
  });

  test("auth.apiKey is NOT overridable via env vars", () => {
    // Set a config with an auth apiKey
    const configPath = join(testHome, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ auth: { apiKey: "original-key" } }, null, 2)
    );

    // There's no AUTH_API_KEY env var support — verify the key stays as-is
    process.env.AUTH_API_KEY = "hacked-key";

    const config = getConfig();

    expect(config.auth.apiKey).toBe("original-key");
  });
});

describe("Local-FS storage variant", () => {
  let testHome: string;
  let cleanup: () => void;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = clearOverrideEnvVars();
    ({ dir: testHome, cleanup } = createTestConfigDir());
  });

  afterEach(() => {
    cleanup();
    restoreEnvVars(savedEnv);
  });

  test("local config.json round-trips through getConfig with no stale S3 fields", () => {
    const configPath = join(testHome, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ s3: { provider: "local", root: "/data/fsroot" } }, null, 2)
    );

    const config = getConfig();

    expect(config.s3.provider).toBe("local");
    expect((config.s3 as { root: string }).root).toBe("/data/fsroot");
    // Provider switch must REPLACE s3 wholesale — no bleed-through of the
    // S3-shaped DEFAULT_CONFIG.s3 fields.
    expect("bucket" in config.s3).toBe(false);
    expect("endpoint" in config.s3).toBe(false);
    expect("accessKeyId" in config.s3).toBe(false);
  });

  test("S3 config.json still merges defaults (regression — no provider switch)", () => {
    const configPath = join(testHome, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ s3: { bucket: "my-bucket" } }, null, 2)
    );

    const config = getConfig();

    expect(config.s3.provider).toBe("minio");
    expect((config.s3 as { bucket: string }).bucket).toBe("my-bucket");
    expect((config.s3 as { endpoint: string }).endpoint).toBe("http://localhost:9000");
    expect((config.s3 as { region: string }).region).toBe("us-east-1");
  });

  test("AGENT_FS_STORAGE_PROVIDER=local selects local and honors AGENT_FS_LOCAL_ROOT, skipping S3_*", () => {
    process.env.AGENT_FS_STORAGE_PROVIDER = "local";
    process.env.AGENT_FS_LOCAL_ROOT = "/srv/agentfs";
    // S3 env vars must be ignored for the local backend.
    process.env.S3_BUCKET = "should-be-ignored";
    process.env.S3_ENDPOINT = "http://ignored:9000";

    const config = getConfig();

    expect(config.s3.provider).toBe("local");
    expect((config.s3 as { root: string }).root).toBe("/srv/agentfs");
    expect("bucket" in config.s3).toBe(false);
    expect("endpoint" in config.s3).toBe(false);
  });

  test("AGENT_FS_STORAGE_PROVIDER=local without AGENT_FS_LOCAL_ROOT defaults root to <home>/storage", () => {
    process.env.AGENT_FS_STORAGE_PROVIDER = "local";

    const config = getConfig();

    expect(config.s3.provider).toBe("local");
    expect((config.s3 as { root: string }).root).toBe(join(testHome, "storage"));
  });

  test("local config.json ignores S3_* env overrides", () => {
    const configPath = join(testHome, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ s3: { provider: "local", root: "/data/fsroot" } }, null, 2)
    );
    process.env.S3_ENDPOINT = "http://ignored:9000";
    process.env.S3_BUCKET = "ignored-bucket";

    const config = getConfig();

    expect(config.s3.provider).toBe("local");
    expect((config.s3 as { root: string }).root).toBe("/data/fsroot");
    expect("endpoint" in config.s3).toBe(false);
  });

  test("AGENT_FS_STORAGE_PROVIDER overrides a persisted local config and applies S3 env vars", () => {
    // A machine onboarded with `--filesystem` (persisted provider: "local") must
    // still be switchable to S3 via env (deployment scenario). The env provider
    // wins, and seeded S3 defaults fill the fields env doesn't set.
    const configPath = join(testHome, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ s3: { provider: "local", root: "/data/fsroot" } }, null, 2)
    );
    process.env.AGENT_FS_STORAGE_PROVIDER = "s3";
    process.env.S3_ENDPOINT = "https://s3.example.com";
    process.env.S3_BUCKET = "switched-bucket";
    process.env.S3_ACCESS_KEY_ID = "ak";
    process.env.S3_SECRET_ACCESS_KEY = "sk";

    const config = getConfig();

    expect(config.s3.provider).toBe("s3");
    expect("root" in config.s3).toBe(false);
    expect((config.s3 as S3StorageConfig).bucket).toBe("switched-bucket");
    expect((config.s3 as S3StorageConfig).endpoint).toBe("https://s3.example.com");
    expect((config.s3 as S3StorageConfig).accessKeyId).toBe("ak");
    expect((config.s3 as S3StorageConfig).secretAccessKey).toBe("sk");
    // Seeded S3 defaults remain for fields env didn't override.
    expect((config.s3 as S3StorageConfig).region).toBe("us-east-1");
  });
});

describe("Upload size environment configuration", () => {
  let cleanup: () => void;
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.AGENT_FS_MAX_UPLOAD_BYTES;
    ({ cleanup } = createTestConfigDir());
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.AGENT_FS_MAX_UPLOAD_BYTES;
    else process.env.AGENT_FS_MAX_UPLOAD_BYTES = saved;
    cleanup();
  });
  test("unset uses exactly 100 MiB on new and existing config", () => {
    delete process.env.AGENT_FS_MAX_UPLOAD_BYTES;
    expect(getConfig().server.maxUploadBytes).toBe(104857600);
    expect(getConfig().server.maxUploadBytes).toBe(104857600);
  });
  test.each(["104857600", "1", " 209715200 "])("accepts positive integer bytes: %s", (value) => {
    process.env.AGENT_FS_MAX_UPLOAD_BYTES = value;
    expect(getConfig().server.maxUploadBytes).toBe(Number(value));
  });
  test.each(["", "nope", "100MB", "1.5", "0", "-1", "1e8", "Infinity", "9007199254740992"])("invalid value falls back: %s", (value) => {
    process.env.AGENT_FS_MAX_UPLOAD_BYTES = value;
    expect(getConfig().server.maxUploadBytes).toBe(104857600);
  });
  test("setConfigValue does not persist the upload limit env override", () => {
    process.env.AGENT_FS_MAX_UPLOAD_BYTES = "209715200";
    setConfigValue("server.port", 7433);
    delete process.env.AGENT_FS_MAX_UPLOAD_BYTES;
    expect(getConfig().server.maxUploadBytes).toBe(104857600);
  });
});
