import type { EmbeddingProvider } from "./provider.js";
import { getHome } from "../../config.js";
import { join } from "node:path";
import { mkdirSync, existsSync } from "node:fs";

// nomic-embed-text-v1.5: 768 dimensions, MIT license, publicly available
const MODEL_URI = "hf:nomic-ai/nomic-embed-text-v1.5-GGUF:Q8_0";

export class LocalEmbeddingProvider implements EmbeddingProvider {
  readonly name = "local";
  readonly dimensions = 768;
  /** The model embeds one text at a time, so a small batch costs nothing. */
  readonly batchSize = 1;

  private llama: any = null;
  private model: any = null;
  private embeddingContext: any = null;
  private initPromise: Promise<void> | null = null;

  private async init(): Promise<void> {
    if (this.embeddingContext) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = this._doInit().catch((err) => {
      this.initPromise = null;
      throw err;
    });
    return this.initPromise;
  }

  private async _doInit(): Promise<void> {
    const { getLlama, resolveModelFile } = await import("node-llama-cpp");
    this.llama = await getLlama();

    const modelsDir = join(getHome(), "models");
    if (!existsSync(modelsDir)) {
      mkdirSync(modelsDir, { recursive: true });
    }

    // resolveModelFile handles download + caching automatically
    console.error("[agent-fs] Resolving local embedding model...");
    const modelPath = await resolveModelFile(MODEL_URI, modelsDir);
    console.error("[agent-fs] Model ready:", modelPath);

    this.model = await this.llama.loadModel({ modelPath });
    // The model pools over the whole input, so a chunk must fit in one batch.
    // node-llama-cpp defaults the batch to 512 tokens, and longer chunks came
    // back with wrong vectors.
    const size = this.model.trainContextSize;
    this.embeddingContext = await this.model.createEmbeddingContext({
      contextSize: size,
      batchSize: size,
    });
  }

  async embedQuery(text: string, signal?: AbortSignal): Promise<number[]> {
    await this.init();
    signal?.throwIfAborted();
    const result = await this.embeddingContext.getEmbeddingFor(text);
    return Array.from(result.vector);
  }

  async embedDocuments(texts: string[], _opts: { title: string }): Promise<number[][]> {
    await this.init();
    const results: number[][] = [];
    for (const text of texts) {
      const result = await this.embeddingContext.getEmbeddingFor(text);
      results.push(Array.from(result.vector));
    }
    return results;
  }

  async dispose(): Promise<void> {
    if (this.embeddingContext) {
      await this.embeddingContext.dispose();
      this.embeddingContext = null;
    }
    if (this.model) {
      await this.model.dispose();
      this.model = null;
    }
    this.initPromise = null;
  }
}
