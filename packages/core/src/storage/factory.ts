import type { AgentFSConfig } from "../config.js";
import { isLocalStorageConfig } from "../config.js";
import { AgentS3Client } from "../s3/client.js";
import { LocalStorageAdapter } from "./local-adapter.js";
import type { MultipartUploadAdapter, StorageAdapter, StorageCapabilities } from "./adapter.js";
import { traceMethods, type OtelSpan } from "../otel.js";

/**
 * TEST-ONLY capability overlay. When `AGENT_FS_CAPABILITY_OVERRIDE` is set to a
 * JSON object (e.g. `{"versioning":false}`), the adapter's advertised
 * `capabilities` are shallow-merged with it. This lets the e2e suite drive the
 * `UNSUPPORTED_OPERATION` path against a real backend that would otherwise have
 * the capability. Not for production use — gated entirely on the env var being
 * present.
 *
 * Folded here from `packages/server/src/index.ts` (step-2 placed it at the
 * construction site; step-4 moves it into the factory so it applies regardless
 * of which adapter is selected).
 */
function applyCapabilityOverride(adapter: StorageAdapter): void {
  const raw = process.env.AGENT_FS_CAPABILITY_OVERRIDE;
  if (!raw) return;
  try {
    const override = JSON.parse(raw) as Partial<StorageCapabilities>;
    const merged = { ...adapter.capabilities, ...override };
    Object.defineProperty(adapter, "capabilities", {
      value: merged,
      configurable: true,
    });
    console.warn("[test-only] AGENT_FS_CAPABILITY_OVERRIDE applied:", merged);
  } catch (err) {
    console.warn("Failed to parse AGENT_FS_CAPABILITY_OVERRIDE:", err);
  }
}

/** `source` for a body a client reads at its own pace: the span ends with its last byte, its failure or its cancel. */
function traceBody(source: ReadableStream<Uint8Array>, span: OtelSpan): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  span.holdOpen(promise);
  // Telemetry can stop while a download runs, and then nobody waits for the promise.
  promise.catch(() => {});
  let bytes = 0;
  let cancelled = false;
  const describe = () => span.setAttributes({ "agentfs.storage.bytes": bytes, "agentfs.storage.cancelled": cancelled || undefined });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (cancelled) return;
        if (!done) {
          bytes += value.length;
          return controller.enqueue(value);
        }
        describe();
        resolve();
        controller.close();
      } catch (error) {
        describe();
        reject(error);
        throw error;
      }
    },
    cancel(reason) {
      cancelled = true;
      describe();
      resolve();
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}

/**
 * Select the process-wide storage backend from the tagged-union storage config.
 *
 *   - `provider: "local"` → {@link LocalStorageAdapter} (filesystem, app-level
 *     versioning, no presigned URLs);
 *   - everything else → {@link AgentS3Client} (S3/MinIO, behavior unchanged).
 *
 * This is the single construction site for the storage adapter (called from the
 * daemon entrypoint and `config validate`). It also applies the test-only
 * capability override (see {@link applyCapabilityOverride}).
 */
export function createStorageAdapter(cfg: AgentFSConfig["s3"]): StorageAdapter {
  let adapter: StorageAdapter;
  if (isLocalStorageConfig(cfg)) {
    adapter = new LocalStorageAdapter({ root: cfg.root });
  } else {
    adapter = new AgentS3Client(cfg);
  }
  applyCapabilityOverride(adapter);
  // Sizes and counts only: an object key holds the file's path.
  const none = () => ({});
  // A backend without multipart uploads has none of those methods, and nothing calls them.
  return traceMethods(adapter as StorageAdapter & MultipartUploadAdapter, "storage", "agentfs.storage.call.duration", {
    putObject: ([, body]) => ({ "agentfs.storage.bytes": Buffer.byteLength(body) }),
    getObject: (_, result) => ({ "agentfs.storage.bytes": result.body.length }),
    getObjectStream: (_, result, span) => {
      if (result.body instanceof Uint8Array) return { "agentfs.storage.bytes": result.body.length };
      result.body = traceBody(result.body, span);
      return {};
    },
    listObjects: (_, result) => ({ "agentfs.storage.objects": result.objects.length }),
    headObject: none,
    deleteObject: none,
    copyObject: none,
    listObjectVersions: none,
    createMultipartUpload: none,
    listUploadedParts: none,
    completeMultipartUpload: none,
    abortMultipartUpload: none,
    hashObject: none,
  }, { "agentfs.storage.provider": cfg.provider });
}
