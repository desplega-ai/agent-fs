import { Command } from "commander";
import { execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  getConfig,
  setConfig,
  setConfigValue,
  getConfigPath,
  getHome,
  isLocalStorageConfig,
} from "@/core/config.js";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function onboardCommand() {
  const cmd = new Command("onboard")
    .description("Set up agent-fs (storage, embeddings, database, first user)")
    .option("--local", "Use local MinIO Docker container for S3")
    .option(
      "--filesystem",
      "Use a local filesystem directory for storage (no Docker/MinIO)"
    )
    .option("--storage <provider>", "Storage backend: minio (default) | local")
    .option(
      "--storage-root <dir>",
      "Directory for --filesystem storage (default: ~/.agent-fs/storage)"
    )
    .option("--remote <url>", "Not supported yet: prints how to connect to that server")
    .option("-y, --yes", "Accept all defaults without prompts")
    .option("--s3-endpoint <url>", "S3 endpoint URL")
    .option("--s3-bucket <name>", "S3 bucket name")
    .option("--s3-access-key <key>", "S3 access key ID")
    .option("--s3-secret-key <key>", "S3 secret access key")
    .option("--s3-region <region>", "S3 region")
    .option("--embeddings <provider>", "Embedding provider: openai, gemini, openrouter, cheaperinference, trustedrouter, local, none")
    .option("--openai-key <key>", "OpenAI API key for embeddings")
    .option("--gemini-key <key>", "Gemini API key for embeddings")
    .option("--openrouter-key <key>", "OpenRouter API key for embeddings")
    .option("--cheaperinference-key <key>", "Cheaper Inference API key for embeddings")
    .option("--trustedrouter-key <key>", "TrustedRouter API key for embeddings")
    .option("--no-daemon", "No effect: onboard does not start the daemon")
    .action(async (opts) => {
      // Step 0: API mode
      if (opts.remote) {
        console.error(
          "Remote mode is not yet supported in the onboard wizard.\n" +
            "To connect to a remote server, configure manually:\n" +
            '  agent-fs config set apiUrl "' + opts.remote + '"\n' +
            '  agent-fs config set apiKey "<your-api-key>"'
        );
        process.exit(1);
      }

      // Check for existing config
      const configPath = getConfigPath();
      if (existsSync(configPath)) {
        const config = getConfig();
        if (config.auth.apiKey && !opts.yes) {
          console.log("Existing configuration found at " + configPath);
          console.log("Re-running onboard will update settings. Use -y to accept defaults.\n");
        }
      }

      console.log("Setting up agent-fs...\n");

      // A local filesystem backend ("--filesystem" / "--storage local") is a
      // distinct path from "--local" (which means a local MinIO *container*).
      const isFilesystem = !!opts.filesystem || opts.storage === "local";

      // Default to local mode unless explicit S3 flags or --remote provided
      const hasCustomS3 = opts.s3Endpoint || opts.s3Bucket || opts.s3AccessKey || opts.s3SecretKey;
      const isLocal = !isFilesystem && !hasCustomS3;

      // Step 1: Storage backend
      if (isFilesystem) {
        setupLocalFilesystem(opts.storageRoot);
      } else if (opts.s3Endpoint) {
        // Custom S3 from flags
        setConfigValue("s3.endpoint", opts.s3Endpoint);
        if (opts.s3Bucket) setConfigValue("s3.bucket", opts.s3Bucket);
        if (opts.s3AccessKey) setConfigValue("s3.accessKeyId", opts.s3AccessKey);
        if (opts.s3SecretKey) setConfigValue("s3.secretAccessKey", opts.s3SecretKey);
        if (opts.s3Region) setConfigValue("s3.region", opts.s3Region);
        setConfigValue("s3.provider", "s3");
        console.log("S3 configured from flags.");
      } else if (isLocal) {
        await setupLocalMinIO(!!opts.yes);
      } else {
        await setupCustomS3();
      }

      // Step 2: Embedding provider
      const embeddingProvider = opts.embeddings ?? (opts.yes ? "none" : undefined);
      if (embeddingProvider) {
        configureEmbeddings(embeddingProvider, opts);
      } else if (!opts.yes) {
        console.log("\nEmbedding provider not specified. Skipping (semantic search disabled).");
        console.log("Configure later: agent-fs config set embedding.provider openai");
      }

      // Step 3: Initialize database + user
      console.log("\nInitializing database...");
      const { openDatabase, createUser, ensureLocalUser, getUserByApiKey, listUserOrgs } = await import("@/core");
      const db = await openDatabase();
      console.log("Database ready.");

      if (isLocal || isFilesystem || opts.yes) {
        const { apiKey } = await ensureLocalUser(db);
        const user = (await getUserByApiKey(db, apiKey))!;
        const orgs = await listUserOrgs(db, user.id);

        console.log(`\nUser registered: ${user.email}`);
        console.log(`API Key: ${apiKey}`);
        console.log(`Org ID: ${orgs[0]?.id}`);
      } else {
        const email = await promptEmail();
        try {
          const result = await createUser(db, { email });
          const orgs = await listUserOrgs(db, result.user.id);
          setConfigValue("auth.apiKey", result.apiKey);

          console.log(`\nUser registered: ${email}`);
          console.log(`API Key: ${result.apiKey}`);
          console.log(`Org ID: ${orgs[0]?.id}`);
        } catch (err: any) {
          if (err.message?.includes("UNIQUE")) {
            console.log(`User ${email} already exists.`);
          } else {
            throw err;
          }
        }
      }

      console.log("\nSetup complete! Run `agent-fs daemon start` to begin.");
      console.log("Or use MCP directly: agent-fs mcp");
    });

  return cmd;
}

function configureEmbeddings(
  provider: string,
  opts: { openaiKey?: string; geminiKey?: string; openrouterKey?: string; cheaperinferenceKey?: string; trustedrouterKey?: string }
) {
  switch (provider) {
    case "openai":
      setConfigValue("embedding.provider", "openai");
      setConfigValue("embedding.model", "text-embedding-3-small");
      if (opts.openaiKey) {
        setConfigValue("embedding.apiKey", opts.openaiKey);
      }
      console.log("Embeddings: OpenAI (text-embedding-3-small)");
      break;
    case "gemini":
      setConfigValue("embedding.provider", "gemini");
      setConfigValue("embedding.model", "text-embedding-004");
      if (opts.geminiKey) {
        setConfigValue("embedding.apiKey", opts.geminiKey);
      }
      console.log("Embeddings: Google Gemini (text-embedding-004)");
      break;
    case "openrouter":
      setConfigValue("embedding.provider", "openrouter");
      setConfigValue("embedding.model", "openai/text-embedding-3-small");
      if (opts.openrouterKey) {
        setConfigValue("embedding.apiKey", opts.openrouterKey);
      }
      console.log("Embeddings: OpenRouter (openai/text-embedding-3-small)");
      break;
    case "cheaperinference":
      setConfigValue("embedding.provider", "cheaperinference");
      setConfigValue("embedding.model", "text-embedding-3-small");
      if (opts.cheaperinferenceKey) {
        setConfigValue("embedding.apiKey", opts.cheaperinferenceKey);
      }
      console.log("Embeddings: Cheaper Inference (text-embedding-3-small)");
      break;
    case "trustedrouter":
      setConfigValue("embedding.provider", "trustedrouter");
      setConfigValue("embedding.model", "openai/text-embedding-3-small");
      if (opts.trustedrouterKey) {
        setConfigValue("embedding.apiKey", opts.trustedrouterKey);
      }
      console.log("Embeddings: TrustedRouter (openai/text-embedding-3-small)");
      break;
    case "local":
      setConfigValue("embedding.provider", "local");
      console.log("Embeddings: local llama.cpp");
      break;
    case "none":
      setConfigValue("embedding.provider", "local");
      setConfigValue("embedding.model", "");
      setConfigValue("embedding.apiKey", "");
      console.log("Embeddings: disabled (semantic search unavailable)");
      break;
    default:
      console.error(`Unknown embedding provider: ${provider}`);
      console.error("Valid options: openai, gemini, openrouter, cheaperinference, trustedrouter, local, none");
      process.exit(1);
  }
}

/** Keep in sync with the minio service image in docker-compose.yml. */
export const MINIO_IMAGE = "bitnamilegacy/minio:2025.7.23-debian-12-r5";

const STOCK_MINIO_PASSWORD = "minioadmin";

async function setupLocalMinIO(autoYes: boolean) {
  // Docker pre-flight check
  try {
    execSync("which docker", { stdio: "ignore" });
    execSync("docker info", { stdio: "ignore" });
  } catch {
    console.error(
      "Docker is required for local mode (MinIO).\n" +
        "Install Docker: https://docs.docker.com/get-docker/\n" +
        "Or use 'agent-fs onboard --s3-endpoint <url>' to configure your own S3 bucket."
    );
    process.exit(1);
  }

  // Check for existing container
  const existing = execSync(
    "docker ps -a --filter name=agent-fs-minio --format '{{.Names}}'",
    { encoding: "utf-8" }
  ).trim();

  const found = existing === "agent-fs-minio";
  // Before v0.18.28, onboard gave the container MinIO's stock password and
  // published its ports on every interface. Docker sets both at creation, so
  // such a container is replaced. Its files stay in the data volume.
  const recreate = found && readContainerCredentials().password === STOCK_MINIO_PASSWORD;

  if (found) {
    console.log("Found existing MinIO container (agent-fs-minio).");
  }
  if (recreate) {
    console.log("An earlier release created it. Onboard recreates it with its own password and keeps your files.");
  }

  // Confirm before Docker operations (unless -y)
  if (!autoYes) {
    const action = recreate ? "recreate the" : found ? "start the existing" : "create a new";
    process.stdout.write(`This will ${action} MinIO Docker container. Continue? [Y/n] `);
    const reader = Bun.stdin.stream().getReader();
    const { value } = await reader.read();
    reader.releaseLock();
    const answer = new TextDecoder().decode(value).trim().toLowerCase();
    if (answer === "n" || answer === "no") {
      console.log("Skipped MinIO setup. Configure S3 manually:");
      console.log("  agent-fs config set s3.endpoint <url>");
      return;
    }
  }

  console.log("Setting up MinIO (local S3)...");

  let credentials: MinioCredentials;
  try {
    if (found && !recreate) {
      // A container from an earlier onboard on a root-owned volume died at start.
      const image = execSync("docker inspect --format='{{.Config.Image}}' agent-fs-minio", {
        encoding: "utf-8",
      }).trim();
      if (image === MINIO_IMAGE) chownMinioVolume();
      execSync("docker start agent-fs-minio", { stdio: "inherit" });
      console.log("MinIO container started.");
      credentials = readContainerCredentials();
    } else {
      // Publish on loopback only (the daemon reaches MinIO via localhost) and
      // give each install its own root password. The credentials go to docker
      // through the environment so they never appear in a process listing.
      // minio/minio can no longer be pulled anonymously; use the image that
      // docker-compose.yml pins. Its own entrypoint starts the server on
      // 9000/9001 and creates MINIO_DEFAULT_BUCKETS on first start.
      credentials = { user: "minioadmin", password: randomBytes(24).toString("hex") };
      if (recreate) {
        assertMinioUsesDataVolume();
        execSync("docker stop agent-fs-minio", { stdio: "inherit" });
      }
      // This also pulls the image, so a failed pull leaves the old container in place.
      chownMinioVolume();
      if (recreate) execSync("docker rm agent-fs-minio", { stdio: "inherit" });
      execSync(
        "docker run -d --name agent-fs-minio " +
          "-p 127.0.0.1:9000:9000 -p 127.0.0.1:9001:9001 " +
          "-v agent-fs-minio-data:/bitnami/minio/data " +
          "-e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD -e MINIO_DEFAULT_BUCKETS=agentfs " +
          MINIO_IMAGE,
        {
          stdio: "inherit",
          env: {
            ...process.env,
            MINIO_ROOT_USER: credentials.user,
            MINIO_ROOT_PASSWORD: credentials.password,
          },
        }
      );
      console.log("MinIO container created.");
    }

    console.log("Waiting for MinIO to be ready...");
    await waitForMinio();

    // Ensure the bucket exists (containers from older installs run
    // minio/minio, which does not read MINIO_DEFAULT_BUCKETS)
    try {
      execSync(
        "docker exec agent-fs-minio sh -c " +
          "'mc alias set local http://localhost:9000 \"$MINIO_ROOT_USER\" \"$MINIO_ROOT_PASSWORD\"' && " +
          "docker exec agent-fs-minio mc mb --ignore-existing local/agentfs",
        { stdio: "inherit" }
      );
    } catch {
      // Bucket creation best-effort
    }

    const containerId = execSync(
      "docker inspect --format='{{.Id}}' agent-fs-minio",
      { encoding: "utf-8" }
    ).trim();

    setConfigValue("minio.containerId", containerId);
    setConfigValue("minio.managed", true);
  } catch (err: any) {
    console.error(`Failed to set up MinIO: ${err.message}`);
    process.exit(1);
  }

  setConfigValue("s3.provider", "minio");
  setConfigValue("s3.endpoint", "http://localhost:9000");
  setConfigValue("s3.bucket", "agentfs");
  setConfigValue("s3.region", "us-east-1");
  setConfigValue("s3.accessKeyId", credentials.user);
  setConfigValue("s3.secretAccessKey", credentials.password);

  console.log("MinIO configured.");
  if (recreate) {
    console.log("If the daemon is running, restart it: agent-fs daemon stop && agent-fs daemon start");
  }
}

const MINIO_READY_TIMEOUT_MS = 30_000;

/**
 * MINIO_IMAGE runs MinIO as uid 1001, which cannot write to a data volume left
 * root-owned by an earlier minio/minio install. Hand the volume over first.
 */
function chownMinioVolume() {
  execSync(
    "docker run --rm --user 0 --entrypoint chown " +
      "-v agent-fs-minio-data:/bitnami/minio/data " +
      `${MINIO_IMAGE} -R 1001 /bitnami/minio/data`,
    { stdio: "inherit" }
  );
}

/** Throws when the container keeps its files outside the volume that a new container mounts. */
function assertMinioUsesDataVolume() {
  const binds: string[] | null = JSON.parse(
    execSync("docker inspect --format='{{json .HostConfig.Binds}}' agent-fs-minio", {
      encoding: "utf-8",
    })
  );
  if (!binds?.some((bind) => bind.startsWith("agent-fs-minio-data:"))) {
    throw new Error(
      "The agent-fs-minio container uses MinIO's stock password, and its files are not in the " +
        "agent-fs-minio-data volume, so onboard cannot recreate it.\n" +
        "Copy its files, remove the container, then run onboard again."
    );
  }
}

/**
 * Waits until MinIO's health endpoint answers on the published port (the
 * address the daemon uses; mc cannot run inside the bitnami image). Throws with
 * the container's log tail if it stops or never answers, so onboard cannot
 * report success over a dead container.
 */
async function waitForMinio() {
  const deadline = Date.now() + MINIO_READY_TIMEOUT_MS;
  while (true) {
    const running = execSync("docker inspect --format='{{.State.Running}}' agent-fs-minio", {
      encoding: "utf-8",
    }).trim();
    if (running !== "true") {
      throw new Error(`MinIO container agent-fs-minio is not running.\n${minioLogTail()}`);
    }
    const ready = await fetch("http://127.0.0.1:9000/minio/health/live", {
      signal: AbortSignal.timeout(1000),
    }).then(
      (res) => res.ok,
      () => false
    );
    if (ready) return;
    if (Date.now() > deadline) {
      throw new Error(
        `MinIO did not become ready within ${MINIO_READY_TIMEOUT_MS / 1000}s.\n${minioLogTail()}`
      );
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

function minioLogTail(): string {
  try {
    const logs = execSync("docker logs --tail 20 agent-fs-minio 2>&1", { encoding: "utf-8" });
    return `Last container logs (docker logs agent-fs-minio):\n${logs.trimEnd()}`;
  } catch {
    return "Inspect it with: docker logs agent-fs-minio";
  }
}

interface MinioCredentials {
  user: string;
  password: string;
}

/**
 * Root credentials of an existing agent-fs-minio container, read from its
 * environment. Containers created before per-install passwords fall back to
 * MinIO's stock pair.
 */
function readContainerCredentials(): MinioCredentials {
  const env = execSync(
    "docker inspect --format='{{range .Config.Env}}{{println .}}{{end}}' agent-fs-minio",
    { encoding: "utf-8" }
  );
  const value = (name: string) =>
    env
      .split("\n")
      .find((line) => line.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  return {
    user: value("MINIO_ROOT_USER") || "minioadmin",
    password: value("MINIO_ROOT_PASSWORD") || STOCK_MINIO_PASSWORD,
  };
}

/**
 * Local-filesystem storage: no Docker, no S3. Replaces the whole `s3` config
 * section with the `{ provider: "local", root }` variant (via setConfig, not a
 * dot-path set, so stale S3 fields don't linger) and ensures the dir exists.
 */
function setupLocalFilesystem(rootOpt?: string) {
  let root: string;
  if (rootOpt && rootOpt.length > 0) {
    if (rootOpt.startsWith("~/")) {
      root = join(homedir(), rootOpt.slice(2));
    } else {
      root = isAbsolute(rootOpt) ? rootOpt : resolve(rootOpt);
    }
  } else {
    root = join(getHome(), "storage");
  }

  mkdirSync(root, { recursive: true });
  setConfig("s3", { provider: "local", root });

  console.log("Filesystem storage configured (no Docker required).");
  console.log(`  Provider: local`);
  console.log(`  Root: ${root}`);
}

async function setupCustomS3() {
  const config = getConfig();
  // The storage union is S3 here (this path is only reached for non-local
  // backends); narrow so the S3-only fields are accessible.
  if (isLocalStorageConfig(config.s3)) {
    console.log(`Using local filesystem storage at ${config.s3.root}`);
    return;
  }
  console.log("Using S3 configuration from ~/.agent-fs/config.json");
  console.log(`  Provider: ${config.s3.provider}`);
  console.log(`  Endpoint: ${config.s3.endpoint}`);
  console.log(`  Bucket: ${config.s3.bucket}`);
  console.log("\nEdit with: agent-fs config set s3.endpoint <url>");
}

async function promptEmail(): Promise<string> {
  process.stdout.write("Email for first user: ");
  const reader = Bun.stdin.stream().getReader();
  const { value } = await reader.read();
  reader.releaseLock();
  return new TextDecoder().decode(value).trim() || "local@agent-fs.local";
}
