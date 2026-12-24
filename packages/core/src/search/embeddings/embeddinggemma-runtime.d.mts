import type { EmbeddingProvider } from "./provider.js";
import type { TransformersResult } from "./embeddinggemma.js";
import type { WorkerRequest, WorkerReply } from "./embeddinggemma-worker.js";

export interface RuntimeOptions {
  paths: { transformers?: string; unpdf?: string; canvas?: string };
  cacheDir: string;
  version: string;
  hint: string;
}

export interface WorkerScope {
  onmessage: ((event: { data: WorkerRequest }) => void) | null;
  postMessage(message: WorkerReply): void;
}

export function imageSize(data: Uint8Array): { width: number; height: number } | null;
export function hasVnni(cpuinfo?: string): boolean;
export function int8Graph(model: Buffer): Buffer<ArrayBuffer>;
export function int8ModelName(modelDir: string): "model_int8" | "model";
export function embeddingGemmaSource(cacheDir: string, vision: boolean): string;
export class EmbeddingGemmaRuntime {
  readonly name: string;
  readonly dimensions: number;
  /** Load the int8 copy of the text graph. */
  int8: boolean;
  constructor(options: RuntimeOptions, loadModule?: (path: string) => Promise<unknown>);
  scheduleIdle(run: () => Promise<void>): Promise<void>;
  probe(): Promise<TransformersResult>;
  loadCanvas(): Promise<unknown>;
  embedQuery(text: string): Promise<number[]>;
  embedQuery(text: string, cancelled: Int32Array): Promise<number[] | undefined>;
  embedDocuments: EmbeddingProvider["embedDocuments"];
  embedParts: NonNullable<EmbeddingProvider["embedParts"]>;
  loadModel(
    AutoModel: { from_pretrained(source: string, options: any): Promise<any> },
    source: string,
    options: Record<string, unknown>,
  ): Promise<any>;
  renderPdfPages(bytes: Uint8Array, n: number): Promise<{ page: number; data: Uint8Array }[]>;
  dispose(): Promise<void>;
}
export function startWorker(scope: WorkerScope, runtime?: EmbeddingGemmaRuntime): void;
// The default string export exists only under an import with { type: "text" }.
declare const source: string;
export default source;
