import { Command } from "commander";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  getConfig,
  setConfigValue,
  getDbPath,
  getConfigPath,
  isLocalStorageConfig,
} from "@/core/config.js";
import type { StorageAdapter } from "@/core";

import { API_HEADERS_CONFIG, parseApiHeaders } from "@/core/api-headers.js";

export function configCommands() {
  const cmd = new Command("config").description("Configuration management");

  cmd
    .command("get")
    .argument("<key>", "Config key (dot notation, e.g., s3.bucket)")
    .description("Get a config value")
    .action((key: string) => {
      const config = getConfig();
      const keys = key.split(".");
      if (keys[0] === API_HEADERS_CONFIG && config.apiHeaders !== undefined) {
        console.log("[redacted]");
        return;
      }
      let value: any = config;
      for (const k of keys) {
        value = value?.[k];
      }
      if (value === undefined) {
        console.error(`Key not found: ${key}`);
        process.exit(1);
      }
      console.log(typeof value === "object" ? JSON.stringify(value, null, 2) : String(value));
    });

  cmd
    .command("set")
    .argument("<key>", "Config key")
    .argument("<value>", "Config value")
    .description("Set a config value")
    .action((key: string, value: string) => {
      if (key.split(".")[0] === API_HEADERS_CONFIG) {
        if (key !== API_HEADERS_CONFIG) {
          console.error(`Error: Set ${API_HEADERS_CONFIG} as one JSON object`);
          process.exit(1);
        }
        let headers: Headers;
        try {
          headers = parseApiHeaders(value, API_HEADERS_CONFIG);
        } catch (err) {
          console.error(`Error: ${(err as Error).message}`);
          process.exit(1);
        }
        setConfigValue(API_HEADERS_CONFIG, Object.fromEntries(headers));
        console.log(`Set ${API_HEADERS_CONFIG}`);
        return;
      }
      // Try to parse as JSON for objects/numbers/booleans
      let parsed: any = value;
      try {
        parsed = JSON.parse(value);
      } catch {}
      const removedProviderFields = setConfigValue(key, parsed);
      if (removedProviderFields) {
        console.log("Removed embedding.model and embedding.apiKey for the previous provider.");
      }
      console.log(`Set ${key} = ${JSON.stringify(parsed)}`);
    });

  cmd
    .command("list")
    .description("Show all config")
    .action(() => {
      const { apiHeaders, ...config } = getConfig();
      console.log(JSON.stringify({
        ...config,
        ...(apiHeaders === undefined ? {} : { apiHeaders: "[redacted]" }),
      }, null, 2));
    });

  cmd
    .command("validate")
    .description("Check that config, database, S3, and embeddings are healthy")
    .action(async () => {
      const { createStorageAdapter, createEmbeddingProviderFromEnv, loadTransformers, NOMIC_MODEL, EMBEDDINGGEMMA_MODEL } =
        await import("@/core");
      const results: { name: string; ok: boolean; message: string }[] = [];
      const config = getConfig();

      // 1. Config file exists
      const configExists = existsSync(getConfigPath());
      results.push({
        name: "Config file",
        ok: configExists,
        message: configExists ? getConfigPath() : "Not found — run `agent-fs onboard`",
      });

      // 2 + 3. Storage config + connectivity (provider-aware)
      if (isLocalStorageConfig(config.s3)) {
        // Local-FS backend: "validate" = root is set and creatable + writable.
        const root = config.s3.root;
        results.push({
          name: "Storage config",
          ok: !!root,
          message: root ? `local → ${root}` : "Missing: root",
        });
        if (root) {
          let ok = true;
          let message = `Writable (${root})`;
          try {
            mkdirSync(root, { recursive: true });
            const probe = join(root, `.agent-fs-probe-${process.pid}`);
            writeFileSync(probe, "ok");
            rmSync(probe);
          } catch (err: any) {
            ok = false;
            message = err.message || `Not writable: ${root}`;
          }
          results.push({ name: "Storage connectivity", ok, message });
        }
      } else {
        // S3 / MinIO backend: required fields + a live list probe. Capture a
        // narrowed local (the guard's narrowing is lost inside the .filter
        // callback since config.s3 is a property access).
        const s3cfg = config.s3;
        const s3Fields = ["endpoint", "bucket"] as const;
        const missingS3 = s3Fields.filter((f) => !s3cfg[f]);
        let problem: string | undefined;
        let s3: StorageAdapter | undefined;
        if (missingS3.length > 0) {
          problem = `Missing: ${missingS3.join(", ")}`;
        } else {
          try {
            s3 = createStorageAdapter(s3cfg); // refuses half a key pair
          } catch (err: any) {
            problem = err.message;
          }
        }
        // No key pair means the AWS SDK's default credential chain.
        const keyless = !s3cfg.accessKeyId && !s3cfg.secretAccessKey;
        results.push({
          name: "S3 config",
          ok: !problem,
          message: problem ?? `${s3cfg.provider} → ${s3cfg.endpoint}/${s3cfg.bucket}${keyless ? " (AWS default credentials)" : ""}`,
        });

        if (s3) {
          try {
            await s3.listObjects("");
            results.push({ name: "S3 connectivity", ok: true, message: "Connected" });
          } catch (err: any) {
            // The cause says why, e.g. which credential source failed; this runs on the operator's own machine.
            const message = [err.message, err.cause?.message].filter(Boolean).join(": ");
            results.push({
              name: "S3 connectivity",
              ok: false,
              message: message || "Connection failed",
            });
          }
        }
      }

      // 4. Database
      const dbExists = existsSync(getDbPath());
      results.push({
        name: "Database",
        ok: dbExists,
        message: dbExists ? getDbPath() : "Not found — run `agent-fs onboard`",
      });

      // 5. Auth
      results.push({
        name: "Auth",
        ok: !!config.auth.apiKey,
        message: config.auth.apiKey ? "API key configured" : "No API key — run `agent-fs onboard`",
      });

      // 6. Embedding provider
      const embProvider = config.embedding.provider;
      const hasEmbKey = !!config.embedding.apiKey || (embProvider === "openrouter"
        ? !!process.env.OPENROUTER_API_KEY
        : embProvider === "cheaperinference"
          ? !!process.env.CHEAPER_INFERENCE_API_KEY
          : embProvider === "trustedrouter"
            ? !!process.env.TRUSTEDROUTER_API_KEY
            : embProvider === "aiapi-network"
              ? !!process.env.AIAPI_NETWORK_API_KEY
              : !!process.env.OPENAI_API_KEY || !!process.env.GEMINI_API_KEY);
      if (embProvider === "openai" || embProvider === "gemini" || embProvider === "openrouter" || embProvider === "cheaperinference" || embProvider === "trustedrouter" || embProvider === "aiapi-network") {
        if (hasEmbKey) {
          try {
            const provider = await createEmbeddingProviderFromEnv(config.embedding);
            results.push({
              name: "Embeddings",
              ok: !!provider,
              message: provider ? `${embProvider} ready` : `${embProvider} configured but failed to init`,
            });
          } catch (err: any) {
            results.push({ name: "Embeddings", ok: false, message: err.message });
          }
        } else {
          results.push({
            name: "Embeddings",
            ok: false,
            message: `${embProvider} selected but no API key`,
          });
        }
      } else {
        const model = config.embedding.model;
        const transformers = await loadTransformers();
        const loads = "module" in transformers;
        const hint = !loads && (!model || model === EMBEDDINGGEMMA_MODEL) && transformers.hint ? `. ${transformers.hint}` : "";
        const status = loads ? "transformers 4.3.1 loads locally" : `transformers 4.3.1 unavailable: ${transformers.reason}${hint}`;
        const defaultModel = model ? "" : ` Default for a fresh index: ${EMBEDDINGGEMMA_MODEL} when transformers loads, else ${NOMIC_MODEL}. An existing index keeps its model.`;
        const known = !model || model === NOMIC_MODEL || model === EMBEDDINGGEMMA_MODEL;
        results.push({
          name: "Embeddings",
          ok: !model || model === NOMIC_MODEL || (model === EMBEDDINGGEMMA_MODEL && loads),
          message: known
            ? `configured local model: ${model || "default"}.${defaultModel} ${status}`
            : `unknown local model: ${model}. Use ${NOMIC_MODEL} or ${EMBEDDINGGEMMA_MODEL}`,
        });
      }

      // Print results
      console.log("\nagent-fs health check\n");
      let allOk = true;
      for (const r of results) {
        const icon = r.ok ? "\u2713" : "\u2717";
        console.log(`  ${icon} ${r.name}: ${r.message}`);
        if (!r.ok) allOk = false;
      }
      console.log();

      if (allOk) {
        console.log("All checks passed.");
      } else {
        console.log("Some checks failed. Fix the issues above and re-run.");
        process.exit(1);
      }
    });

  return cmd;
}
