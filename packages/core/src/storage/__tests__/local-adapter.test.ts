import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalStorageAdapter } from "../local-adapter.js";
import { UnsupportedOperation } from "../../errors.js";

const DRIVE_PREFIX = "org1/drives/drive1/";
const key = (p: string) => DRIVE_PREFIX + p;
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe("LocalStorageAdapter", () => {
  let root: string;
  let adapter: LocalStorageAdapter;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "afs-local-adapter-"));
    adapter = new LocalStorageAdapter({ root });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("advertises full-versioning / no-presign capabilities", () => {
    expect(adapter.versioningEnabled).toBe(true);
    expect(adapter.capabilities).toEqual({
      versioning: true,
      presignedUrls: false,
    });
  });

  test("getObject with a range reads only those bytes, current or by version handle", async () => {
    const v1 = await adapter.putObject(key("r.txt"), "0123456789");
    await adapter.putObject(key("r.txt"), "abcdefghij");

    const mid = await adapter.getObject(key("r.txt"), undefined, { range: { start: 2, end: 5 } });
    expect(dec(mid.body)).toBe("cdef");
    expect(mid.size).toBe(4);
    expect(mid.totalSize).toBe(10);
    // An end past the last byte is clamped.
    expect(dec((await adapter.getObject(key("r.txt"), undefined, { range: { start: 8, end: 99 } })).body)).toBe("ij");
    expect(dec((await adapter.getObject(key("r.txt"), v1.versionId, { range: { start: 0, end: 2 } })).body)).toBe("012");
  });

  test("a range read keeps files-sdk's key rules: a sidecar is not a key, a folder is not a file", async () => {
    await adapter.putObject(key("dir/s.txt"), "secret sidecar owner");
    await expect(adapter.getObject(key("dir/s.txt.meta.json"), undefined, { range: { start: 0, end: 9 } })).rejects.toThrow();
    await expect(adapter.getObject(key("dir"), undefined, { range: { start: 0, end: 9 } })).rejects.toMatchObject({ name: "NoSuchKey" });
    await expect(adapter.getObject(key("nope.txt"), undefined, { range: { start: 0, end: 9 } })).rejects.toMatchObject({ name: "NoSuchKey" });
  });

  test("a range of a large file never buffers the rest of it, legacy .fls-tmp keys included", async () => {
    const big = new Uint8Array(4 * 1024 * 1024 + 10);
    big.set([7, 8, 9], big.length - 3);
    for (const name of ["movie.mp4", "movie.fls-tmp"]) {
      await adapter.putObject(key(name), big);
      const first = await adapter.getObject(key(name), undefined, { range: { start: 0, end: 0 } });
      expect(first.body.buffer.byteLength, name).toBe(1);
      expect(first.size, name).toBe(1);
      const tail = await adapter.getObject(key(name), undefined, { range: { start: big.length - 3, end: big.length + 99 } });
      expect([...tail.body], name).toEqual([7, 8, 9]);
      expect(tail.body.buffer.byteLength, name).toBe(3);
      expect(tail.totalSize, name).toBe(big.length);
      // A start past the end reads nothing, and still names the size.
      const past = await adapter.getObject(key(name), undefined, { range: { start: big.length + 5, end: big.length + 9 } });
      expect(past.body.length, name).toBe(0);
      expect(past.totalSize, name).toBe(big.length);
    }
  });

  test("getObjectStream streams a large file, whole and by range, and reads a small one whole", async () => {
    const big = new Uint8Array(3 * 1024 * 1024 + 10).map((_, i) => i % 251);
    for (const name of ["movie.mp4", "movie.fls-tmp"]) {
      await adapter.putObject(key(name), big, undefined, "video/mp4");
      const whole = await adapter.getObjectStream(key(name));
      expect(whole.body, name).toBeInstanceOf(ReadableStream);
      expect(whole, name).toMatchObject({ size: big.length, contentType: "video/mp4" });
      // A write during the read replaces the file: the open stream keeps its bytes.
      const reader = (whole.body as ReadableStream<Uint8Array>).getReader();
      const parts = [(await reader.read()).value!];
      await adapter.putObject(key(name), "replaced", undefined, "video/mp4");
      for (let next = await reader.read(); !next.done; next = await reader.read()) parts.push(next.value);
      expect(Buffer.concat(parts).equals(big), name).toBe(true);

      await adapter.putObject(key(name), big);
      const range = await adapter.getObjectStream(key(name), { start: 7, end: big.length + 99 });
      expect(range, name).toMatchObject({ size: big.length - 7, totalSize: big.length });
      expect(Buffer.from(await new Response(range.body as ReadableStream).arrayBuffer()).equals(big.subarray(7)), name).toBe(true);

      const small = await adapter.getObjectStream(key(name), { start: 1, end: 3 });
      expect(small.body, name).toEqual(new Uint8Array([1, 2, 3]));
      expect(small.totalSize, name).toBe(big.length);
    }
    await expect(adapter.getObjectStream(key("nope.mp4"))).rejects.toMatchObject({ name: "NoSuchKey" });
  });

  test("put → get round-trip returns identical bytes + a hash version handle", async () => {
    const put = await adapter.putObject(key("a.txt"), "hello world", undefined, "text/plain");
    expect(put.versionId).toMatch(/^[0-9a-f]{64}$/); // sha-256 hex
    expect(put.etag).toBe(put.versionId);

    const got = await adapter.getObject(key("a.txt"));
    expect(dec(got.body)).toBe("hello world");
    expect(got.size).toBe(11);
  });

  test("head returns size; head on a missing key throws name === 'NoSuchKey'", async () => {
    await adapter.putObject(key("h.txt"), "12345");
    const head = await adapter.headObject(key("h.txt"));
    expect(head.size).toBe(5);

    await expect(adapter.headObject(key("missing.txt"))).rejects.toMatchObject({
      name: "NoSuchKey",
    });
  });

  test("head on a folder throws NoSuchKey, also once the folder is empty (S3 parity)", async () => {
    await adapter.putObject(key("dir/sub/f.txt"), "x");
    await expect(adapter.headObject(key("dir"))).rejects.toMatchObject({ name: "NoSuchKey" });
    await expect(adapter.headObject(key("dir/sub"))).rejects.toMatchObject({ name: "NoSuchKey" });

    // The fs backend keeps the emptied directory on disk.
    await adapter.deleteObject(key("dir/sub/f.txt"));
    await expect(adapter.headObject(key("dir/sub"))).rejects.toMatchObject({ name: "NoSuchKey" });
  });

  test("getObject on a missing key throws name === 'NoSuchKey'", async () => {
    await expect(adapter.getObject(key("nope.txt"))).rejects.toMatchObject({
      name: "NoSuchKey",
    });
  });

  test("delete removes the plain key but leaves version blobs intact", async () => {
    const put = await adapter.putObject(key("d.txt"), "to-delete");
    await adapter.deleteObject(key("d.txt"));

    // Plain key gone…
    await expect(adapter.getObject(key("d.txt"))).rejects.toMatchObject({
      name: "NoSuchKey",
    });
    // …but the historical blob is still retrievable by handle.
    const blob = await adapter.getObject(key("d.txt"), put.versionId);
    expect(dec(blob.body)).toBe("to-delete");

    // Deleting a missing key is a no-op (does not throw).
    await adapter.deleteObject(key("d.txt"));
  });

  test("copy materializes destination bytes", async () => {
    await adapter.putObject(key("src.txt"), "copy me");
    const res = await adapter.copyObject(key("src.txt"), key("dst.txt"));
    expect(res.versionId).toMatch(/^[0-9a-f]{64}$/);

    const got = await adapter.getObject(key("dst.txt"));
    expect(dec(got.body)).toBe("copy me");
  });

  test("writing over a folder or through a file rejects with VALIDATION_ERROR", async () => {
    await adapter.putObject(key("notes/a.md"), "keep me");

    await expect(adapter.putObject(key("notes"), "x")).rejects.toMatchObject({
      name: "ValidationError",
      code: "VALIDATION_ERROR",
      message: "Path is a folder: /notes",
    });
    await expect(adapter.putObject(key("notes/a.md/b.md"), "x")).rejects.toMatchObject({
      name: "ValidationError",
      code: "VALIDATION_ERROR",
      message: "A parent of the path is a file: /notes/a.md/b.md",
    });

    // The existing file and folder are untouched, and no extra object appeared.
    expect(dec((await adapter.getObject(key("notes/a.md"))).body)).toBe("keep me");
    const listing = await adapter.listObjects(key("notes/"), { delimiter: "/" });
    expect(listing.objects.map((o) => o.key)).toEqual([key("notes/a.md")]);
  });

  test("copying onto a folder or through a file rejects with VALIDATION_ERROR and leaves the source in place", async () => {
    await adapter.putObject(key("src.txt"), "copy me");
    await adapter.putObject(key("notes/a.md"), "keep me");

    await expect(adapter.copyObject(key("src.txt"), key("notes"))).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: "Path is a folder: /notes",
    });
    await expect(adapter.copyObject(key("src.txt"), key("notes/a.md/b.md"))).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      message: "A parent of the path is a file: /notes/a.md/b.md",
    });

    expect(dec((await adapter.getObject(key("src.txt"))).body)).toBe("copy me");
    expect(dec((await adapter.getObject(key("notes/a.md"))).body)).toBe("keep me");
  });

  test("version round-trip: getObject(key) is latest; getObject(key, oldHash) is the older bytes", async () => {
    const v1 = await adapter.putObject(key("ver.txt"), "version one");
    const v2 = await adapter.putObject(key("ver.txt"), "version two");
    expect(v1.versionId).not.toBe(v2.versionId);

    // Current key resolves to the latest write.
    expect(dec((await adapter.getObject(key("ver.txt"))).body)).toBe("version two");
    // Old content retrievable by its hash handle.
    expect(dec((await adapter.getObject(key("ver.txt"), v1.versionId!)).body)).toBe("version one");
    expect(dec((await adapter.getObject(key("ver.txt"), v2.versionId!)).body)).toBe("version two");
  });

  test("identical content across keys dedups to a single content-addressed blob", async () => {
    await adapter.putObject(key("dup-a.txt"), "same bytes");
    await adapter.putObject(key("dup-b.txt"), "same bytes");

    const blobDir = join(root, "_afs-blobs", "sha256");
    expect(existsSync(blobDir)).toBe(true);
    // The fs adapter writes a `<key>.meta.json` sidecar per object; count only
    // the actual content blobs. Identical content → one content-addressed blob.
    const blobs = readdirSync(blobDir).filter((f) => !f.endsWith(".meta.json"));
    expect(blobs.length).toBe(1);
  });

  test("listObjects(prefix, {delimiter}) returns files in objects, subdirs in prefixes, and NEVER surfaces _afs-blobs", async () => {
    await adapter.putObject(key("top.txt"), "t");
    await adapter.putObject(key("sub/nested.txt"), "n");

    const { objects, prefixes } = await adapter.listObjects(DRIVE_PREFIX, {
      delimiter: "/",
    });

    const objectKeys = objects.map((o) => o.key);
    expect(objectKeys).toContain(key("top.txt"));
    // Nested file is folded into the common prefix, not listed directly.
    expect(objectKeys).not.toContain(key("sub/nested.txt"));
    expect(prefixes).toContain(key("sub/"));

    // The reserved blob prefix is a top-level sibling of the drive prefix and
    // must never appear under a drive-scoped listing.
    const allKeys = [...objectKeys, ...prefixes].join("\n");
    expect(allKeys).not.toContain("_afs-blobs");
  });

  test("listObjects caps objects plus prefixes at maxKeys, and drops an emptied folder", async () => {
    await adapter.putObject(key("a.txt"), "a");
    await adapter.putObject(key("b.txt"), "b");
    await adapter.putObject(key("sub/c.txt"), "c");
    await adapter.putObject(key("gone/d.txt"), "d");
    await adapter.deleteObject(key("gone/d.txt"));

    const capped = await adapter.listObjects(DRIVE_PREFIX, { delimiter: "/", maxKeys: 2 });
    expect(capped.objects.length + capped.prefixes.length).toBe(2);

    // The fs keeps `gone/` on disk, but the listing does not report it.
    const full = await adapter.listObjects(DRIVE_PREFIX, { delimiter: "/" });
    expect(full.prefixes).toEqual([key("sub/")]);
    expect(await adapter.listObjects(key("gone/"), { maxKeys: 1 })).toEqual({ objects: [], prefixes: [] });
  });

  test("getPresignedUrl throws UnsupportedOperation (defensive — op gate should fall back first)", async () => {
    await expect(adapter.getPresignedUrl()).rejects.toBeInstanceOf(UnsupportedOperation);
  });

  test("listObjectVersions returns [] (versioning is content-addressed, not native)", async () => {
    await adapter.putObject(key("lv.txt"), "x");
    expect(await adapter.listObjectVersions(key("lv.txt"))).toEqual([]);
  });
});
