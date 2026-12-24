import { afterEach, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EmbeddingGemmaRuntime, hasVnni, int8Graph, int8ModelName } from "../embeddings/embeddinggemma-runtime.mjs";
import { TRANSFORMERS_VERSION, INSTALL_HINT } from "../embeddings/embeddinggemma.js";

// A small ONNX model: MatMul_q8(A, B, scales) then Relu, built as protobuf by hand.
const varint = (n: number): number[] => (n > 127 ? [(n % 128) | 128, ...varint(Math.floor(n / 128))] : [n]);
const int = (field: number, n: number) => Buffer.from([...varint(field * 8), ...varint(n)]);
const msg = (field: number, ...parts: (Buffer | string)[]) => {
  const data = Buffer.concat(parts.map((part) => Buffer.from(part)));
  return Buffer.concat([Buffer.from([...varint(field * 8 + 2), ...varint(data.length)]), data]);
};
const attribute = (name: string, value: number) => msg(5, msg(1, name), int(3, value), int(20, 2));
const FLOAT = 1;
const UINT8 = 2;
const tensor = (name: string, type: number, dims: number[], data: ArrayBufferView) =>
  msg(5, ...dims.map((dim) => int(1, dim)), int(2, type), msg(8, name), msg(9, Buffer.from(data.buffer)));
const value = (field: number, name: string, dims: number[]) =>
  msg(field, msg(1, name), msg(2, msg(1, int(1, FLOAT), msg(2, ...dims.map((dim) => msg(1, int(1, dim)))))));

const K = 64;
const N = 8;
const BLOCK = 32;
const weights = Uint8Array.from({ length: N * K }, (_, i) => (i * 37) % 251);
const scales = Float32Array.from({ length: N * (K / BLOCK) }, () => 0.01);
const matMul = Buffer.concat([
  msg(1, "A"), msg(1, "B"), msg(1, "scales"), msg(2, "Y"), msg(4, "MatMulNBits"), msg(7, "com.microsoft"),
  attribute("K", K), attribute("N", N), attribute("bits", 8), attribute("block_size", BLOCK),
]);
const model = Buffer.concat([
  int(1, 8),
  msg(7,
    msg(1, matMul),
    msg(1, msg(1, "Y"), msg(2, "Z"), msg(4, "Relu")),
    msg(2, "g"),
    tensor("B", UINT8, [N, K / BLOCK, BLOCK], weights),
    tensor("scales", FLOAT, [N * (K / BLOCK)], scales),
    value(11, "A", [1, K]),
    value(12, "Z", [1, N])),
  msg(8, int(2, 21)),
  msg(8, msg(1, "com.microsoft"), int(2, 1)),
]);

/** `op` of every node, with "+int8" when the node carries the attribute. */
function nodes(bytes: Buffer): string[] {
  const text = bytes.toString("latin1");
  return ["MatMulNBits", "Relu"].map((op) => {
    const from = text.indexOf(op);
    const to = op === "Relu" ? text.indexOf("\x12\x01g", from) : text.indexOf("Relu");
    return `${op}${text.slice(from, to).includes("accuracy_level") ? "+int8" : ""}`;
  });
}

const dirs: string[] = [];
function modelDir(published: Buffer | null = model): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-fs-int8-"));
  dirs.push(dir);
  mkdirSync(join(dir, "onnx"));
  if (published) writeFileSync(join(dir, "onnx/model_quantized.onnx"), published);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("int8 model graph", () => {
  test("only MatMulNBits nodes get the attribute, once", () => {
    const patched = int8Graph(model);
    expect(nodes(model)).toEqual(["MatMulNBits", "Relu"]);
    expect(nodes(patched)).toEqual(["MatMulNBits+int8", "Relu"]);
    expect(int8Graph(patched)).toEqual(patched);
  });

  test("ONNX Runtime loads the patched graph and computes nearly the same result", async () => {
    const ort = await import(Bun.resolveSync("onnxruntime-node", dirname(Bun.resolveSync("@huggingface/transformers", import.meta.dir))));
    const input = new ort.Tensor("float32", Float32Array.from({ length: K }, (_, i) => Math.sin(i)), [1, K]);
    const run = async (bytes: Buffer) => {
      const session = await ort.InferenceSession.create(bytes);
      const output = Array.from((await session.run({ A: input })).Z.data as Float32Array);
      await session.release();
      return output;
    };
    const exact = await run(model);
    const quantized = await run(int8Graph(model));
    expect(exact.some((v) => v > 1)).toBe(true);
    quantized.forEach((v, i) => expect(Math.abs(v - exact[i])).toBeLessThan(0.02 * Math.max(...exact)));
  });

  test("writes a copy next to the published graph, and again when the download changes", () => {
    const dir = modelDir();
    expect(int8ModelName(dir)).toBe("model_int8");
    const copy = () => readFileSync(join(dir, "onnx/model_int8_quantized.onnx"));
    expect(copy()).toEqual(int8Graph(model));
    expect(readFileSync(join(dir, "onnx/model_quantized.onnx"))).toEqual(model);
    const changed = Buffer.concat([model, msg(14, msg(1, "k"), msg(2, "v"))]);
    writeFileSync(join(dir, "onnx/model_quantized.onnx"), changed);
    expect(int8ModelName(dir)).toBe("model_int8");
    expect(copy()).toEqual(int8Graph(changed));
    expect(readdirSync(join(dir, "onnx")).sort()).toEqual(["model_int8_quantized.onnx", "model_quantized.onnx"]);
  });

  test("falls back to the published graph when there is nothing to copy from", () => {
    expect(int8ModelName(modelDir(null))).toBe("model");
    expect(int8ModelName(modelDir(model.subarray(0, 40)))).toBe("model");
  });

  test("only a CPU with AVX-512 VNNI uses the copy", async () => {
    const dir = modelDir(null);
    writeFileSync(join(dir, "with"), "flags : fpu avx2 avx512f avx512_vnni\n");
    writeFileSync(join(dir, "without"), "flags : fpu avx2 avx512f avx_vnni\n");
    expect(["with", "without", "absent"].map((file) => hasVnni(join(dir, file)))).toEqual([true, false, false]);

    const loads: [string, string | undefined][] = [];
    const AutoModel = {
      async from_pretrained(source: string, options: { model_file_name?: string }) {
        loads.push([source, options.model_file_name]);
        return {};
      },
    };
    const runtime = new EmbeddingGemmaRuntime({ paths: {}, cacheDir: dir, version: TRANSFORMERS_VERSION, hint: INSTALL_HINT });
    runtime.int8 = false;
    await runtime.loadModel(AutoModel, "model-id", {});
    expect(loads).toEqual([["model-id", undefined]]);
    expect(readdirSync(dir).sort()).toEqual(["onnx", "with", "without"]);
  });

  test("a first run downloads with the published graph, then loads the copy", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "agent-fs-int8-"));
    dirs.push(cacheDir);
    const cached = join(cacheDir, "onnx-community/embeddinggemma-2-ONNX");
    const loads: [string, string | undefined][] = [];
    const dispose = mock(async () => {});
    const AutoModel = {
      async from_pretrained(source: string, options: { model_file_name?: string }) {
        loads.push([source, options.model_file_name]);
        mkdirSync(join(cached, "onnx"), { recursive: true });
        writeFileSync(join(cached, "onnx/model_quantized.onnx"), model);
        return { dispose };
      },
    };
    const runtime = new EmbeddingGemmaRuntime({ paths: {}, cacheDir, version: TRANSFORMERS_VERSION, hint: INSTALL_HINT });
    runtime.int8 = true;
    await runtime.loadModel(AutoModel, "onnx-community/embeddinggemma-2-ONNX", {});
    expect(loads).toEqual([["onnx-community/embeddinggemma-2-ONNX", undefined], [cached, "model_int8"]]);
    expect(dispose).toHaveBeenCalledTimes(1);
    loads.length = 0;
    await runtime.loadModel(AutoModel, cached, {});
    expect(loads).toEqual([[cached, "model_int8"]]);
  });
});
