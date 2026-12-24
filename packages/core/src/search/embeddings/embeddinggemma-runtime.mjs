// This JavaScript source runs as text in a blob worker without compilation.
// Keep it self-contained. Do not add relative imports.
// Import packages only through the absolute paths in the runtime options.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

class EmbeddingProviderError extends Error {
  name = "EmbeddingProviderError";
}

class EmbeddingInitializationError extends Error {
  name = "EmbeddingInitializationError";
  constructor(cause) {
    super(`Embedding model initialization failed: ${cause instanceof Error ? cause.message : cause}`, { cause });
  }
}

const MODEL = "onnx-community/embeddinggemma-2-ONNX";
const MAX_TOKENS = 8192;
const IMAGE_TOKEN_BUDGET = 140;
const VISION_IDLE_MS = 60_000;
const VISION_IMAGE_LIMIT = 50;
// Rasters are decoded whole in this shared worker before the processor shrinks them.
const MAX_IMAGE_PIXELS = 40_000_000;
const PDF_PAGE_WIDTH = 1024;
const MAX_PDF_PAGE_PIXELS = PDF_PAGE_WIDTH * 4096;

// The files a text-only q8 load by model id writes into the cache directory.
const TEXT_MODEL_FILES = [
  "config.json",
  "preprocessor_config.json",
  "processor_config.json",
  "tokenizer_config.json",
  "tokenizer.json",
  "chat_template.jinja",
  "onnx/model_quantized.onnx",
  "onnx/model_quantized.onnx_data",
];

const VISION_MODEL_FILES = [
  ...TEXT_MODEL_FILES,
  "onnx/vision_encoder_quantized.onnx",
  "onnx/vision_encoder_quantized.onnx_data",
];

export function embeddingGemmaSource(cacheDir, vision) {
  const cached = join(cacheDir, MODEL);
  const files = vision ? VISION_MODEL_FILES : TEXT_MODEL_FILES;
  return files.every((file) => existsSync(join(cached, file))) ? cached : MODEL;
}

// ONNX files are protobuf. These walk just enough of it to add one node attribute.
function varint(n) {
  const out = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  out.push(n);
  return Buffer.from(out);
}

function* fields(bytes) {
  let at = 0;
  const read = () => {
    let value = 0;
    let scale = 1;
    let byte;
    do {
      byte = bytes[at++];
      value += (byte & 127) * scale;
      scale *= 128;
    } while (byte & 128);
    return value;
  };
  while (at < bytes.length) {
    const start = at;
    const key = read();
    const wire = key % 8;
    let data = null;
    if (wire === 0) read();
    else if (wire === 2) {
      const length = read();
      data = bytes.subarray(at, at + length);
      at += length;
    } else if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else throw new Error(`Unreadable ONNX file (wire type ${wire})`);
    if (at > bytes.length) throw new Error("Truncated ONNX file");
    yield { field: Math.floor(key / 8), data, raw: bytes.subarray(start, at) };
  }
}

const message = (field, data) => Buffer.concat([varint(field * 8 + 2), varint(data.length), data]);

const ACCURACY_LEVEL = Buffer.from("accuracy_level");
// NodeProto.attribute { name: "accuracy_level", i: 4 (int8), type: INT }
const INT8_ATTRIBUTE = message(5, Buffer.concat([message(1, ACCURACY_LEVEL), Buffer.from([0x18, 4, 0xa0, 0x01, 2])]));

/**
 * Whether `/proc/cpuinfo` lists AVX-512 VNNI. Without it the int8 kernel makes a 2,000-character
 * chunk about 40% slower (AVX2), so those CPUs keep the published graph.
 * shortcut: x86-64 Linux only, add ARM64 and AVX-VNNI after measuring them.
 */
export function hasVnni(cpuinfo = "/proc/cpuinfo") {
  try {
    return /\bavx512_vnni\b/.test(readFileSync(cpuinfo, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Sets `accuracy_level=4` on every MatMulNBits node of an ONNX model. ONNX Runtime has no CPU
 * kernel for 8-bit weights with float32 inputs, so without it each call unpacks all the weights.
 * With it the inputs are quantized to int8, and vectors differ by less than 0.001 in cosine.
 */
export function int8Graph(model) {
  const node = (bytes) => {
    let op;
    for (const { field, data } of fields(bytes)) {
      if (field === 4) op = data.toString();
      if (field === 5 && [...fields(data)].some((part) => part.field === 1 && part.data.equals(ACCURACY_LEVEL))) return bytes;
    }
    return op === "MatMulNBits" ? Buffer.concat([bytes, INT8_ATTRIBUTE]) : bytes;
  };
  const graph = (bytes) => Buffer.concat([...fields(bytes)].map((f) => (f.field === 1 ? message(1, node(f.data)) : f.raw)));
  return Buffer.concat([...fields(model)].map((f) => (f.field === 7 ? message(7, graph(f.data)) : f.raw)));
}

/**
 * Writes the int8 graph next to the downloaded one, which stays as published. Both read the same
 * weights file. Returns the `model_file_name` to load.
 */
export function int8ModelName(modelDir) {
  try {
    const path = join(modelDir, "onnx/model_int8_quantized.onnx");
    const graph = int8Graph(readFileSync(join(modelDir, "onnx/model_quantized.onnx")));
    // Built from the downloaded graph every time, so a new download cannot leave an old copy in use.
    if (!existsSync(path) || !graph.equals(readFileSync(path))) {
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(temporary, graph);
      renameSync(temporary, path);
    }
    return "model_int8";
  } catch (err) {
    console.error(`[agent-fs] Embedding stays slow, the int8 model graph was not written: ${err.message}`);
    return "model";
  }
}

/** Reads the declared size of a PNG, JPEG, WebP or GIF without decoding it. Returns null for anything else. */
export function imageSize(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const ascii = (at, n) => String.fromCharCode(...data.subarray(at, at + n));
  try {
    if (view.getUint32(0) === 0x89504e47) return { width: view.getUint32(16), height: view.getUint32(20) };
    if (ascii(0, 3) === "GIF") return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
      const chunk = ascii(12, 4);
      if (chunk === "VP8X") return { width: 1 + (view.getUint32(24, true) & 0xffffff), height: 1 + (view.getUint32(26, true) >>> 8) };
      if (chunk === "VP8L") {
        const bits = view.getUint32(21, true);
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
      }
      if (chunk === "VP8 ") return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      return null;
    }
    if (view.getUint16(0) !== 0xffd8) return null;
    for (let at = 2; data[at] === 0xff;) {
      const marker = data[at + 1];
      if (marker === 0xff) at++;
      else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
      } else if (marker === 0xda || marker === 0xd9) return null;
      else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) at += 2;
      else at += 2 + view.getUint16(at + 2);
    }
  } catch {
    // A truncated header reads past the end.
  }
  return null;
}

export class EmbeddingGemmaRuntime {
  name = "embeddinggemma";
  dimensions = 768;
  model = null;
  processor = null;
  initPromise = null;
  visionModel = null;
  visionProcessor = null;
  rawImage = null;
  int8 = hasVnni();
  visionImages = 0;
  visionIdleTimer = null;
  transformers;
  constructor(options, loadModule = (path) => import(path)) {
    this.options = options;
    this.loadModule = loadModule;
    this.transformers = null;
    this.scheduleIdle = (run) => run();
  }

  async loadTransformers() {
    try {
      if (!this.options.paths.transformers) throw new Error("Cannot resolve @huggingface/transformers");
      const mod = await this.loadModule(this.options.paths.transformers);
      if (mod.env.version !== this.options.version) {
        return { reason: `missing (found ${mod.env.version})`, hint: this.options.hint };
      }

      return { module: mod };
    } catch (err) {
      return { reason: `missing (@huggingface/transformers: ${err instanceof Error ? err.message : err})`, hint: this.options.hint };
    }
  }

  async probe() {
    const result = await (this.transformers ??= this.loadTransformers());
    if (!("module" in result)) this.transformers = null;
    return "module" in result ? { module: true } : result;
  }

  async init() {
    if (this.model) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._doInit().catch((err) => {
      this.initPromise = null;
      throw err;
    });
    return this.initPromise;
  }

  async loader(vision) {
    const result = await (this.transformers ??= this.loadTransformers());
    if (!("module" in result)) {
      this.transformers = null;
      const hint = result.hint ? `. ${result.hint}` : "";
      throw new Error(`embeddinggemma-2 needs @huggingface/transformers ${this.options.version} (${result.reason})${hint}`);
    }

    const cache_dir = this.options.cacheDir;
    // Transformers 4.3.1 checks complete caches by path without a network request.
    const source = embeddingGemmaSource(cache_dir, vision);
    const config = await result.module.AutoConfig.from_pretrained(source, { cache_dir });
    config.audio_config = null;
    return { ...result.module, source, cache_dir, config };
  }

  async loadModel(AutoModel, source, options) {
    if (!this.int8) return AutoModel.from_pretrained(source, options);
    const cached = join(this.options.cacheDir, MODEL);
    // The first run has nothing to copy from: load the published graph once to download it.
    if (source === MODEL) await (await AutoModel.from_pretrained(source, options)).dispose();
    return AutoModel.from_pretrained(cached, { ...options, model_file_name: int8ModelName(cached) });
  }

  async _doInit() {
    console.error("[agent-fs] Resolving local embedding model...");
    const { AutoProcessor, AutoModel, source, cache_dir, config } = await this.loader(false);
    // Disable the vision session for text embeddings.
    config.vision_config = null;
    this.processor = await AutoProcessor.from_pretrained(source, { cache_dir });
    this.model = await this.loadModel(AutoModel, source, { config, dtype: "q8", device: "cpu", cache_dir });
    console.error("[agent-fs] Model ready: embeddinggemma-2");
  }

  async embedText(text, cancelled) {
    await this.init();
    if (cancelled && Atomics.load(cancelled, 0)) return;
    const inputs = await this.processor([text], null, null, null, { truncation: false });
    const tokens = inputs.input_ids.dims[1];
    if (tokens > MAX_TOKENS) {
      throw new EmbeddingProviderError(`EmbeddingGemma 2 input exceeds ${MAX_TOKENS} tokens (${tokens} tokens).`);
    }

    if (cancelled && Atomics.load(cancelled, 0)) return;
    const { sentence_embedding } = await this.model(inputs);
    return Array.from(sentence_embedding.data);
  }

  embedQuery(text, cancelled) {
    return this.embedText(`task: search result | query: ${text}`, cancelled);
  }

  async embedDocuments(texts, { title }) {
    const results = [];
    for (const text of texts) results.push(await this.embedText(`title: ${title} | text: ${text}`));
    return results;
  }

  async initVision() {
    if (this.visionModel) return;
    try {
      await this._doInitVision();
    } catch (err) {
      throw new EmbeddingInitializationError(err);
    }
  }

  async _doInitVision() {
    const { AutoProcessor, AutoModel, RawImage, source, cache_dir, config } = await this.loader(true);
    const processor = await AutoProcessor.from_pretrained(source, { cache_dir });
    processor.image_processor.max_soft_tokens = IMAGE_TOKEN_BUDGET;
    const model = await this.loadModel(AutoModel, source, { config, dtype: "q8", device: "cpu", cache_dir });
    this.visionProcessor = processor;
    this.visionModel = model;
    this.rawImage = RawImage;
  }

  clearVisionTimer() {
    if (this.visionIdleTimer) clearTimeout(this.visionIdleTimer);
    this.visionIdleTimer = null;
  }

  async disposeVision() {
    this.clearVisionTimer();
    try {
      if (this.visionModel) await this.visionModel.dispose();
    } finally {
      this.visionModel = null;
      this.visionProcessor = null;
      this.rawImage = null;
      this.visionImages = 0;
    }
  }

  async embedParts(parts) {
    this.clearVisionTimer();
    try {
      const vectors = [];
      for (const { data } of parts) {
        const size = imageSize(data);
        if (!size) throw new EmbeddingProviderError("Image is not a readable PNG, JPEG, WebP or GIF.");
        if (size.width * size.height > MAX_IMAGE_PIXELS) {
          throw new EmbeddingProviderError(`Image exceeds ${MAX_IMAGE_PIXELS} pixels (${size.width}x${size.height}).`);
        }
        await this.initVision();
        const image = await this.rawImage.fromBlob(new Blob([data.slice()]));
        const inputs = await this.visionProcessor(null, image);
        const { sentence_embedding } = await this.visionModel(inputs);
        vectors.push(Array.from(sentence_embedding.data));
        this.visionImages++;
        if (this.visionImages >= VISION_IMAGE_LIMIT) await this.disposeVision();
      }

      return vectors;
    } finally {
      if (this.visionModel) {
        const timer = setTimeout(() => {
          return this.scheduleIdle(async () => {
            if (this.visionIdleTimer === timer) await this.disposeVision();
          }).catch((err) => {
            console.error("[agent-fs] Vision model cleanup failed:", err);
          });
        }, VISION_IDLE_MS);
        this.visionIdleTimer = timer;
        timer.unref();
      }
    }
  }

  async loadCanvas() {
    try {
      if (!this.options.paths.canvas) throw new Error("Cannot resolve @napi-rs/canvas");
      return await this.loadModule(this.options.paths.canvas);
    } catch (err) {
      const error = new Error(`@napi-rs/canvas import failed: ${err instanceof Error ? err.message : err}`);
      error.name = "CanvasImportError";
      throw error;
    }
  }

  async renderPdfPages(bytes, n) {
    if (!this.options.paths.unpdf) throw new Error("Cannot resolve unpdf");
    const { getDocumentProxy, renderPageAsImage } = await this.loadModule(this.options.paths.unpdf).catch((err) => {
      throw new Error(`unpdf import failed: ${err instanceof Error ? err.message : err}`);
    });
    const options = { isEvalSupported: false, verbosity: 0 };
    const pdf = await getDocumentProxy(bytes.slice(), options);
    try {
      const pages = [];
      for (let page = 1; page <= Math.min(n, pdf.numPages); page++) {
        try {
          const viewport = (await pdf.getPage(page)).getViewport({ scale: 1 });
          // Tall pages render narrower so the page stays within the pixel bound.
          const width = Math.floor(Math.min(PDF_PAGE_WIDTH, Math.sqrt(MAX_PDF_PAGE_PIXELS * viewport.width / viewport.height)));
          const buffer = await renderPageAsImage(pdf, page, {
            canvasImport: () => this.loadCanvas(),
            width,
          });
          pages.push({ page, data: new Uint8Array(buffer) });
        } catch (err) {
          const message = String(err instanceof Error ? err.message : err).replace(/[\r\n]+/g, " ");
          console.error(`[agent-fs] PDF page ${page} rendering failed: ${message}`);
        }
      }

      return pages;
    } finally {
      await pdf.loadingTask.destroy();
    }
  }

  async dispose() {
    try {
      await this.disposeVision();
    } finally {
      await this.initPromise?.catch(() => {});
      try {
        if (this.model) await this.model.dispose();
      } finally {
        this.model = null;
        this.processor = null;
        this.initPromise = null;
      }
    }
  }
}

export function startWorker(scope, runtime) {
  const queue = [];
  let running = false;
  let scheduled = false;
  const schedule = () => {
    if (running || scheduled) return;
    scheduled = true;
    setTimeout(pump, 0);
  };
  const enqueue = (job) => {
    if (job.type === "query") {
      const index = queue.findIndex((item) => item.type !== "query");
      queue.splice(index < 0 ? queue.length : index, 0, job);
    } else {
      queue.push(job);
    }

    schedule();
  };
  async function pump() {
    scheduled = false;
    if (running || !queue.length) return;
    running = true;
    const job = queue.shift();
    try {
      if (job.cancelled && Atomics.load(job.cancelled, 0)) return;
      let result;
      switch (job.type) {
        case "probe": result = await runtime.probe(); break;
        case "query": result = await runtime.embedQuery(job.text, job.cancelled); break;
        case "document": result = (await runtime.embedDocuments([job.text], { title: job.title }))[0]; break;
        case "image": result = (await runtime.embedParts([job.part]))[0]; break;
        case "pdf": result = await runtime.renderPdfPages(job.bytes, job.n); break;
        case "canvas": await runtime.loadCanvas(); result = true; break;
        case "idle": await job.run(); break;
        case "dispose": await runtime.dispose(); break;
        default: throw new Error(`Unknown embedding worker job: ${job.type}`);
      }

      if (job.id != null) scope.postMessage({ id: job.id, result });
      job.resolve?.();
    } catch (err) {
      if (job.id != null) {
        scope.postMessage({ id: job.id, error: {
          name: err.name, message: err.message || String(err),
          cause: err.cause instanceof Error ? err.cause.message : String(err.cause),
        } });
      }

      job.reject?.(err);
    } finally {
      running = false;
      // Give incoming queries a turn before the next indexing job.
      schedule();
    }
  }
  const scheduleIdle = (run) => new Promise((resolve, reject) => enqueue({ type: "idle", run, resolve, reject }));
  if (runtime) runtime.scheduleIdle = scheduleIdle;
  scope.onmessage = ({ data }) => {
    if (data.type === "open") {
      runtime = new EmbeddingGemmaRuntime(data.options);
      runtime.scheduleIdle = scheduleIdle;
    } else {
      enqueue(data);
    }
  };
}
