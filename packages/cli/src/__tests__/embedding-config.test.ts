import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestConfigDir } from "@/core/test-utils.js";
import { configCommands } from "../commands/config-cmd.js";
import { onboardCommand } from "../commands/onboard.js";

let testHome: string;
let cleanup: () => void;
let log: ReturnType<typeof spyOn>;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  ({ dir: testHome, cleanup } = createTestConfigDir());
  savedEnv = {};
  for (const key of ["EMBEDDING_PROVIDER", "EMBEDDING_MODEL", "EMBEDDING_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "CHEAPER_INFERENCE_API_KEY", "TRUSTEDROUTER_API_KEY", "AIAPI_NETWORK_API_KEY"]) {
    savedEnv[key] = process.env[key];
    process.env[key] = "";
  }
  writeFileSync(join(testHome, "config.json"), JSON.stringify({
    embedding: { provider: "openai", model: "text-embedding-3-small", apiKey: "openai-key" },
  }));
  log = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  log.mockRestore();
  cleanup();
  for (const [key, value] of Object.entries(savedEnv)) process.env[key] = value ?? "";
});

test("config set removes the previous provider fields and prints one notice", async () => {
  process.env.EMBEDDING_PROVIDER = "gemini";
  await configCommands().parseAsync(["set", "embedding.provider", "openai"], { from: "user" });
  expect(JSON.parse(readFileSync(join(testHome, "config.json"), "utf-8")).embedding.apiKey).toBe("openai-key");
  expect(log.mock.calls).toHaveLength(1);
  log.mockClear();

  await configCommands().parseAsync(["set", "embedding.provider", "gemini"], { from: "user" });
  expect(JSON.parse(readFileSync(join(testHome, "config.json"), "utf-8")).embedding).toEqual({ provider: "gemini", model: "", apiKey: "" });
  expect(log.mock.calls).toEqual([
    ["Removed embedding.model and embedding.apiKey for the previous provider."],
    ['Set embedding.provider = "gemini"'],
  ]);
});

test.each([
  ["local", ""],
  ["none", ""],
  ["gemini", "text-embedding-004"],
  ["openai", "text-embedding-3-small"],
  ["openrouter", "openai/text-embedding-3-small"],
  ["cheaperinference", "text-embedding-3-small"],
  ["trustedrouter", "openai/text-embedding-3-small"],
  ["aiapi-network", "text-embedding-3-large"],
])("onboard %s leaves a consistent model and key", async (provider, model) => {
  await onboardCommand().parseAsync([
    "--filesystem", "--yes", "--no-daemon", "--embeddings", provider,
  ], { from: "user" });
  const embedding = JSON.parse(readFileSync(join(testHome, "config.json"), "utf-8")).embedding;
  expect(embedding.provider).toBe(provider === "none" ? "local" : provider);
  expect(embedding.model).toBe(model);
  expect(embedding.apiKey || "").toBe(provider === "openai" ? "openai-key" : "");
});

test("config set prints no removal notice when the previous provider fields are empty", async () => {
  writeFileSync(join(testHome, "config.json"), JSON.stringify({
    embedding: { provider: "openai", model: "", apiKey: "" },
  }));
  await configCommands().parseAsync(["set", "embedding.provider", "local"], { from: "user" });
  expect(log.mock.calls).toEqual([['Set embedding.provider = "local"']]);
});

test("onboard local preserves an explicit local model", async () => {
  writeFileSync(join(testHome, "config.json"), JSON.stringify({
    embedding: { provider: "local", model: "embeddinggemma-2", apiKey: "" },
  }));
  await onboardCommand().parseAsync([
    "--filesystem", "--yes", "--no-daemon", "--embeddings", "local",
  ], { from: "user" });
  expect(JSON.parse(readFileSync(join(testHome, "config.json"), "utf-8")).embedding).toEqual({
    provider: "local", model: "embeddinggemma-2", apiKey: "",
  });
});

test("onboard OpenRouter stores its key without printing it", async () => {
  await onboardCommand().parseAsync([
    "--filesystem", "--yes", "--no-daemon", "--embeddings", "openrouter", "--openrouter-key", "router-test-secret",
  ], { from: "user" });
  expect(JSON.parse(readFileSync(join(testHome, "config.json"), "utf-8")).embedding).toEqual({
    provider: "openrouter", model: "openai/text-embedding-3-small", apiKey: "router-test-secret",
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("router-test-secret");
});

test.each([false, true])("config validate recognizes OpenRouter with explicit env selection %s", async (explicit) => {
  await onboardCommand().parseAsync([
    "--filesystem", "--yes", "--no-daemon", "--embeddings", "openrouter",
  ], { from: "user" });
  if (explicit) process.env.EMBEDDING_PROVIDER = "openrouter";
  process.env.OPENROUTER_API_KEY = "router-test-secret";
  log.mockClear();
  await configCommands().parseAsync(["validate"], { from: "user" });
  expect(log.mock.calls.flat().join("\n")).toContain("Embeddings: openrouter ready");
  expect(log.mock.calls).toContainEqual(["All checks passed."]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("router-test-secret");
});

test("onboard Cheaper Inference stores its key without printing it", async () => {
  await onboardCommand().parseAsync([
    "--filesystem", "--yes", "--no-daemon", "--embeddings", "cheaperinference", "--cheaperinference-key", "ci-test-secret",
  ], { from: "user" });
  expect(JSON.parse(readFileSync(join(testHome, "config.json"), "utf-8")).embedding).toEqual({
    provider: "cheaperinference", model: "text-embedding-3-small", apiKey: "ci-test-secret",
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("ci-test-secret");
});

test.each([false, true])("config validate recognizes Cheaper Inference with explicit env selection %s", async (explicit) => {
  await onboardCommand().parseAsync([
    "--filesystem", "--yes", "--no-daemon", "--embeddings", "cheaperinference",
  ], { from: "user" });
  if (explicit) process.env.EMBEDDING_PROVIDER = "cheaperinference";
  process.env.CHEAPER_INFERENCE_API_KEY = "ci-test-secret";
  log.mockClear();
  await configCommands().parseAsync(["validate"], { from: "user" });
  expect(log.mock.calls.flat().join("\n")).toContain("Embeddings: cheaperinference ready");
  expect(log.mock.calls).toContainEqual(["All checks passed."]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("ci-test-secret");
});

test("onboard TrustedRouter stores its key without printing it", async () => {
  await onboardCommand().parseAsync([
    "--filesystem", "--yes", "--no-daemon", "--embeddings", "trustedrouter", "--trustedrouter-key", "tr-test-secret",
  ], { from: "user" });
  expect(JSON.parse(readFileSync(join(testHome, "config.json"), "utf-8")).embedding).toEqual({
    provider: "trustedrouter", model: "openai/text-embedding-3-small", apiKey: "tr-test-secret",
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("tr-test-secret");
});

test.each([false, true])("config validate recognizes TrustedRouter with explicit env selection %s", async (explicit) => {
  await onboardCommand().parseAsync([
    "--filesystem", "--yes", "--no-daemon", "--embeddings", "trustedrouter",
  ], { from: "user" });
  if (explicit) process.env.EMBEDDING_PROVIDER = "trustedrouter";
  process.env.TRUSTEDROUTER_API_KEY = "tr-test-secret";
  log.mockClear();
  await configCommands().parseAsync(["validate"], { from: "user" });
  expect(log.mock.calls.flat().join("\n")).toContain("Embeddings: trustedrouter ready");
  expect(log.mock.calls).toContainEqual(["All checks passed."]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("tr-test-secret");
});

test("onboard AI API stores its key without printing it", async () => {
  await onboardCommand().parseAsync([
    "--filesystem", "--yes", "--no-daemon", "--embeddings", "aiapi-network", "--aiapi-network-key", "aiapi-test-secret",
  ], { from: "user" });
  expect(JSON.parse(readFileSync(join(testHome, "config.json"), "utf-8")).embedding).toEqual({
    provider: "aiapi-network", model: "text-embedding-3-large", apiKey: "aiapi-test-secret",
  });
  expect(JSON.stringify(log.mock.calls)).not.toContain("aiapi-test-secret");
});

test.each([false, true])("config validate recognizes AI API with explicit env selection %s", async (explicit) => {
  await onboardCommand().parseAsync([
    "--filesystem", "--yes", "--no-daemon", "--embeddings", "aiapi-network",
  ], { from: "user" });
  if (explicit) process.env.EMBEDDING_PROVIDER = "aiapi-network";
  process.env.AIAPI_NETWORK_API_KEY = "aiapi-test-secret";
  log.mockClear();
  await configCommands().parseAsync(["validate"], { from: "user" });
  expect(log.mock.calls.flat().join("\n")).toContain("Embeddings: aiapi-network ready");
  expect(log.mock.calls).toContainEqual(["All checks passed."]);
  expect(JSON.stringify(log.mock.calls)).not.toContain("aiapi-test-secret");
});
