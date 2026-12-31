import { chmodSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

/** Raw upload (`PUT /raw`) default. Bigger files go through presigned multipart uploads (ops/upload.ts). */
export const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/** Body limit for every other route (JSON ops, auth); it does not follow AGENT_FS_MAX_UPLOAD_BYTES. */
export const DEFAULT_MAX_REQUEST_BYTES = 50 * 1024 * 1024;

/** Shared by HTTP configuration and embedded raw writes; no config-file I/O. */
export function getMaxUploadBytes(): number {
  const raw = process.env.AGENT_FS_MAX_UPLOAD_BYTES?.trim();
  const bytes = raw && /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : DEFAULT_MAX_UPLOAD_BYTES;
}

/** Env-only UTF-8 text limit. Invalid or unset values leave embedding uncapped. */
export function getEmbeddingMaxBytes(): number | undefined {
  const raw = process.env.AGENT_FS_EMBEDDING_MAX_BYTES?.trim();
  const bytes = raw && /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

/** Env-only per-drive storage limit in bytes. Invalid or unset values leave drives uncapped. */
export function getMaxDriveBytes(): number | undefined {
  const raw = process.env.AGENT_FS_MAX_DRIVE_BYTES?.trim();
  const bytes = raw && /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export function getEmbeddingExcludeDrives(): string[] {
  return [...new Set((process.env.AGENT_FS_EMBEDDING_EXCLUDE_DRIVES ?? "")
    .split(",").map((id) => id.trim()).filter(Boolean))].sort();
}

/** Env-only. Empty means open registration. Entries are trimmed and lowercased. */
export function getRegisterAllowedDomains(): string[] {
  return [...new Set((process.env.AGENT_FS_REGISTER_ALLOWED_DOMAINS ?? "")
    .split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean))];
}

function resolveHome(): string {
  const home = process.env.AGENT_FS_HOME ?? join(process.env.HOME ?? "/tmp", ".agent-fs");
  // Expand ~ since env vars loaded by bun/.env don't do shell expansion
  if (home.startsWith("~/")) {
    return join(process.env.HOME ?? "/tmp", home.slice(2));
  }
  return home;
}

/**
 * S3 / MinIO storage backend config (the historical default). `provider` is an
 * open string — known labels are "minio" | "s3" | "r2" | "tigris", but any
 * S3-compatible provider name (or an env-supplied value) is accepted.
 */
export interface S3StorageConfig {
  provider: string;
  bucket: string;
  region: string;
  endpoint: string;
  publicEndpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
  versioningEnabled?: boolean;
}

/** Local-filesystem storage backend config (no S3/Docker). */
export interface LocalStorageConfig {
  provider: "local";
  /** Directory the local-FS backend manages (keys map to nested paths under it). */
  root: string;
}

/**
 * Storage backend configuration — a tagged union discriminated by `provider`.
 * Existing S3 configs default to / migrate to the {@link S3StorageConfig}
 * variant, keeping the S3 path byte-for-byte behavior-compatible.
 */
export type AgentFSStorageConfig = S3StorageConfig | LocalStorageConfig;

/**
 * Narrow the storage union to its local-FS variant.
 *
 * A user-defined type guard is required (rather than a bare
 * `cfg.provider === "local"` check) because {@link S3StorageConfig.provider} is
 * an open `string` that structurally subsumes the `"local"` literal, so plain
 * control-flow narrowing can't discriminate the union on its own.
 */
export function isLocalStorageConfig(
  cfg: AgentFSStorageConfig
): cfg is LocalStorageConfig {
  return cfg.provider === "local";
}

export interface AgentFSConfig {
  /**
   * Storage backend. Field name kept as `s3` (legacy) to minimize churn across
   * the many `config.s3` consumers even though it now also carries the non-S3
   * `local` variant; discriminated by `config.s3.provider`. (Renaming to
   * `config.storage` is a larger refactor, recorded as a derail in the
   * multi-adapter plan — intentionally not done here.)
   */
  s3: AgentFSStorageConfig;
  embedding: {
    provider: "local" | "openai" | "gemini" | "openrouter" | "cheaperinference" | "trustedrouter" | "aiapi-network";
    model: string;
    apiKey: string;
  };
  server: {
    /** Effective env-only raw upload/body limit, in bytes. */
    maxUploadBytes?: number;
    port: number;
    host: string;
    cors?: {
      origins: string[];
    };
    rateLimit?: {
      requestsPerMinute: number;
    };
    /** Per-key limit for presence routes (default 1200). */
    presenceRateLimit?: {
      requestsPerMinute: number;
    };
    /** Per-IP limit for the public /share/:token routes (default 120). */
    shareRateLimit?: {
      requestsPerMinute: number;
    };
    /** Per-IP limit for the public /site/:token routes (default 600: one page load fetches many files). */
    siteRateLimit?: {
      requestsPerMinute: number;
    };
    /** Per-IP limit for the public POST /auth/register route (default 120). */
    registerRateLimit?: {
      requestsPerMinute: number;
    };
    /**
     * Public address of this API server, e.g. https://agent-fs-acme.fly.dev.
     * Used to build absolute share links; when unset it is derived from the
     * request's Host / X-Forwarded-* headers.
     */
    publicUrl?: string;
  };
  auth: {
    apiKey: string;
  };
  minio: {
    containerId: string;
    managed: boolean;
  };
  appUrl?: string;
  apiUrl?: string;
  apiKey?: string;
  apiHeaders?: Record<string, string>;
  defaultOrg?: string;
  defaultDrive?: string;
  telemetry?: {
    /** Anonymous install ID, minted by the server on first boot. */
    installId?: string;
  };
}

const DEFAULT_CONFIG: AgentFSConfig = {
  s3: {
    provider: "minio",
    bucket: "agentfs",
    region: "us-east-1",
    endpoint: "http://localhost:9000",
    accessKeyId: "",
    secretAccessKey: "",
  },
  embedding: {
    provider: "local",
    model: "",
    apiKey: "",
  },
  server: {
    port: 7433,
    host: "127.0.0.1",
    cors: {
      origins: ["*"],
    },
    rateLimit: {
      requestsPerMinute: 3000,
    },
  },
  auth: {
    apiKey: "",
  },
  minio: {
    containerId: "",
    managed: true,
  },
};

export function getHome(): string {
  return resolveHome();
}

export function getConfigPath(): string {
  return join(getHome(), "config.json");
}

export function getDbPath(): string {
  return join(getHome(), "agent-fs.db");
}

/**
 * Env-only: `postgres://…` puts the data in Postgres, unset keeps it in the
 * SQLite file. The plain `DATABASE_URL` is not read, because on a machine that
 * runs other software it is often that software's database.
 */
export function getDatabaseUrl(): string | undefined {
  const url = process.env.AGENT_FS_DATABASE_URL?.trim();
  if (!url) return undefined;
  // The value holds a password, so it is not part of the message.
  if (!/^postgres(ql)?:\/\//.test(url)) throw new Error("AGENT_FS_DATABASE_URL must start with postgres:// or postgresql://");
  return url;
}

function ensureHomeDir(): void {
  const home = getHome();
  if (!existsSync(home)) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
  }
}

/**
 * config.json holds API keys and storage secrets, so it is owner-only (0600)
 * inside an owner-only home dir (0700). The write `mode` applies only on
 * create, so chmod also tightens files and dirs from older installs.
 */
function tightenConfigPerms(configPath: string): void {
  for (const [path, mode] of [[configPath, 0o600], [getHome(), 0o700]] as const) {
    try {
      chmodSync(path, mode);
    } catch {
      // Missing yet, or not the owner (e.g. a shared AGENT_FS_HOME): skip the chmod.
    }
  }
}

/** Config paths already tightened by a read in this process. */
const tightenedOnRead = new Set<string>();

/**
 * The only config.json writer. Writes the object as given (no defaults merged).
 * Tightens before writing so new secrets never land in a 0644 file, and after
 * so a freshly created file is 0600 whatever the umask.
 */
export function writeConfigFile(config: object): void {
  const configPath = getConfigPath();
  tightenConfigPerms(configPath);
  writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  tightenConfigPerms(configPath);
}

/**
 * Two-level deep merge: for top-level keys whose value is a plain object,
 * spread defaults under the overrides so partial nested objects keep defaults.
 */
function deepMergeConfig(
  defaults: AgentFSConfig,
  overrides: Partial<AgentFSConfig>
): AgentFSConfig {
  const result = structuredClone(defaults);
  for (const key of Object.keys(overrides) as (keyof AgentFSConfig)[]) {
    const ov = overrides[key];
    // Storage is a tagged union. The only genuine *shape* switch is to/from the
    // local variant ({ provider, root }); all S3-compatible providers
    // (minio/s3/r2/tigris/…) share the one S3 shape. A shallow 2-level merge
    // across a shape switch would leave stale S3 fields (bucket/endpoint/…)
    // bleeding under a local override, so replace wholesale ONLY on a local⇄S3
    // switch; otherwise shallow-merge so a partial S3 override (e.g. just
    // `{ provider: "s3", bucket }`) keeps its sibling S3 defaults.
    if (key === "s3" && ov && typeof ov === "object" && !Array.isArray(ov)) {
      const ovS3 = ov as Partial<AgentFSStorageConfig>;
      const overrideIsLocal = ovS3.provider === "local";
      const defaultsAreLocal = defaults.s3.provider === "local";
      if (overrideIsLocal !== defaultsAreLocal) {
        result.s3 = { ...(ovS3 as AgentFSStorageConfig) };
      } else {
        result.s3 = {
          ...(result.s3 as object),
          ...(ovS3 as object),
        } as AgentFSStorageConfig;
      }
      continue;
    }
    if (ov && typeof ov === "object" && !Array.isArray(ov)) {
      result[key] = { ...(result[key] as any), ...(ov as any) } as any;
    } else if (ov !== undefined) {
      result[key] = ov as any;
    }
  }
  return result;
}

/**
 * Apply environment-variable overrides to config.
 * Tigris AWS_* names take precedence over S3_* names.
 */
function applyEnvOverrides(config: AgentFSConfig): AgentFSConfig {
  const env = process.env;

  // Storage backend selection. AGENT_FS_STORAGE_PROVIDER switches the backend;
  // for the local-FS variant AGENT_FS_LOCAL_ROOT points at the managed dir.
  // An explicit env provider WINS over the persisted config (so a deployment
  // can switch a machine that was onboarded `--filesystem` over to S3/MinIO via
  // env); we only fall back to a persisted `local` provider when the env var
  // doesn't force a backend. When local is selected we REPLACE config.s3 with
  // the local-shaped variant (so no stale S3 fields linger) and SKIP the
  // S3_*/AWS_* block below — those env vars are meaningless for a filesystem
  // backend.
  const envProvider = env.AGENT_FS_STORAGE_PROVIDER;
  const useLocal =
    envProvider === "local" || (!envProvider && config.s3.provider === "local");
  if (useLocal) {
    const existingRoot = isLocalStorageConfig(config.s3) ? config.s3.root : undefined;
    const root =
      env.AGENT_FS_LOCAL_ROOT || existingRoot || join(getHome(), "storage");
    config.s3 = { provider: "local", root };
  } else {
    // Not the local backend → S3 variant. If the persisted config is the
    // local-shaped variant (the env var is switching backends), seed the S3
    // defaults so the override block has the full field set to populate instead
    // of leaving bucket/region/endpoint undefined.
    if (isLocalStorageConfig(config.s3)) {
      config.s3 = { ...DEFAULT_CONFIG.s3 };
    }
    // `provider` is an open string so it is not a usable discriminant; cast to a
    // mutable S3-typed reference (same object) for the in-place field overrides.
    const s3 = config.s3 as S3StorageConfig;
    if (envProvider) s3.provider = envProvider;

    // S3 overrides (AWS_* takes precedence over S3_*)
    if (env.AWS_ENDPOINT_URL_S3 || env.S3_ENDPOINT)
      s3.endpoint = (env.AWS_ENDPOINT_URL_S3 || env.S3_ENDPOINT)!;
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SESSION_TOKEN) {
      // Temporary credentials go to the AWS SDK's default chain, which reads
      // all three AWS_* variables: a fixed pair would drop the token.
      s3.accessKeyId = "";
      s3.secretAccessKey = "";
    } else {
      if (env.AWS_ACCESS_KEY_ID || env.S3_ACCESS_KEY_ID)
        s3.accessKeyId = (env.AWS_ACCESS_KEY_ID || env.S3_ACCESS_KEY_ID)!;
      if (env.AWS_SECRET_ACCESS_KEY || env.S3_SECRET_ACCESS_KEY)
        s3.secretAccessKey = (env.AWS_SECRET_ACCESS_KEY || env.S3_SECRET_ACCESS_KEY)!;
    }
    if (env.BUCKET_NAME || env.S3_BUCKET)
      s3.bucket = (env.BUCKET_NAME || env.S3_BUCKET)!;
    if (env.AWS_REGION || env.S3_REGION)
      s3.region = (env.AWS_REGION || env.S3_REGION)!;
    if (env.S3_PROVIDER) s3.provider = env.S3_PROVIDER;
    if (env.S3_PUBLIC_ENDPOINT) s3.publicEndpoint = env.S3_PUBLIC_ENDPOINT;
  }

  // Server overrides (SERVER_* takes precedence over generic PORT/HOST)
  if (env.SERVER_PORT || env.PORT)
    config.server.port = parseInt((env.SERVER_PORT || env.PORT)!, 10);
  if (env.SERVER_HOST || env.HOST)
    config.server.host = (env.SERVER_HOST || env.HOST)!;

  // Embedding overrides
  if (env.EMBEDDING_PROVIDER) {
    if (env.EMBEDDING_PROVIDER !== config.embedding.provider) {
      config.embedding.model = "";
      config.embedding.apiKey = "";
    }
    config.embedding.provider = env.EMBEDDING_PROVIDER as AgentFSConfig["embedding"]["provider"];
  }
  if (env.EMBEDDING_MODEL) config.embedding.model = env.EMBEDDING_MODEL;
  if (env.EMBEDDING_API_KEY) config.embedding.apiKey = env.EMBEDDING_API_KEY;

  config.server.maxUploadBytes = getMaxUploadBytes();

  // Rate limit override
  if (env.AGENT_FS_RATE_LIMIT) {
    if (!config.server.rateLimit) config.server.rateLimit = { requestsPerMinute: 3000 };
    config.server.rateLimit.requestsPerMinute = parseInt(env.AGENT_FS_RATE_LIMIT, 10);
  }

  if (env.AGENT_FS_PRESENCE_RATE_LIMIT) {
    const rpm = parseInt(env.AGENT_FS_PRESENCE_RATE_LIMIT, 10);
    if (Number.isFinite(rpm) && rpm >= 0) config.server.presenceRateLimit = { requestsPerMinute: rpm };
  }

  // Share-link overrides
  if (env.AGENT_FS_SHARE_RATE_LIMIT) {
    const rpm = parseInt(env.AGENT_FS_SHARE_RATE_LIMIT, 10);
    if (Number.isFinite(rpm) && rpm >= 0) config.server.shareRateLimit = { requestsPerMinute: rpm };
  }
  if (env.AGENT_FS_SITE_RATE_LIMIT) {
    const rpm = parseInt(env.AGENT_FS_SITE_RATE_LIMIT, 10);
    if (Number.isFinite(rpm) && rpm >= 0) config.server.siteRateLimit = { requestsPerMinute: rpm };
  }
  if (env.AGENT_FS_REGISTER_RATE_LIMIT) {
    const rpm = parseInt(env.AGENT_FS_REGISTER_RATE_LIMIT, 10);
    if (Number.isFinite(rpm) && rpm >= 0) config.server.registerRateLimit = { requestsPerMinute: rpm };
  }
  // Passed through as is, invalid or not: the server validates it at startup.
  // An empty or whitespace-only variable leaves the config file's value.
  if (env.AGENT_FS_PUBLIC_URL?.trim()) config.server.publicUrl = env.AGENT_FS_PUBLIC_URL;

  // App URL override
  if (env.AGENT_FS_APP_URL) config.appUrl = env.AGENT_FS_APP_URL;

  return config;
}

function readConfigFile(): Partial<AgentFSConfig> {
  ensureHomeDir();
  const configPath = getConfigPath();

  if (!existsSync(configPath)) {
    writeConfigFile(DEFAULT_CONFIG);
    return structuredClone(DEFAULT_CONFIG);
  }

  // Installs that never write again (e.g. daemon-only) still get tightened.
  if (!tightenedOnRead.has(configPath)) {
    tightenConfigPerms(configPath);
    tightenedOnRead.add(configPath);
  }
  const raw = readFileSync(configPath, "utf-8");
  try {
    return JSON.parse(raw) as Partial<AgentFSConfig>;
  } catch {
    throw new Error(`${configPath} must be valid JSON`);
  }
}

/** The config file merged with defaults, without env overrides. */
export function getStoredConfig(): AgentFSConfig {
  return deepMergeConfig(DEFAULT_CONFIG, readConfigFile());
}

export function getConfig(): AgentFSConfig {
  return applyEnvOverrides(getStoredConfig());
}

export function setConfig<K extends keyof AgentFSConfig>(
  key: K,
  value: AgentFSConfig[K]
): void {
  const config = deepMergeConfig(DEFAULT_CONFIG, readConfigFile());
  config[key] = value;
  writeConfigFile(config);
}

export function setConfigValue(path: string, value: unknown): boolean {
  const parsed = readConfigFile();
  const config = deepMergeConfig(DEFAULT_CONFIG, parsed);
  const providerChanged = path === "embedding.provider" && value !== config.embedding.provider;
  const removedProviderFields = providerChanged && !!(config.embedding.model || config.embedding.apiKey);
  if (providerChanged) {
    config.embedding.model = "";
    config.embedding.apiKey = "";
  }
  const keys = path.split(".");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let obj: any = config;
  for (let i = 0; i < keys.length - 1; i++) {
    obj = obj[keys[i]] as Record<string, unknown>;
  }
  obj[keys[keys.length - 1]] = value;
  writeConfigFile(config);
  return removedProviderFields;
}
