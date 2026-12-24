import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCommandFor } from "../upload.js";

const dir = mkdtempSync(join(tmpdir(), "agent-fs-upload-"));
const file = join(dir, "a.md");
const spaced = join(dir, "it's b.md");
writeFileSync(file, "a");
writeFileSync(spaced, "b");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const GENERAL = "agent-fs write <path> --file <local-file>";

test.each([
  ["local first", [file, "docs/a.md"], `agent-fs write docs/a.md --file ${file}`],
  ["local last", ["docs/a.md", file], `agent-fs write docs/a.md --file ${file}`],
  ["a remote folder gets the file name", [file, "docs/"], `agent-fs write docs/a.md --file ${file}`],
  ["a flag between them", ["--file", file, "docs/a.md"], `agent-fs write docs/a.md --file ${file}`],
  ["quotes for the shell", [spaced, "/team notes/b"], `agent-fs write '/team notes/b' --file '${dir}/it'\\''s b.md'`],
  ["both are local files", [file, spaced], GENERAL],
  ["neither is a local file", ["x", "y"], GENERAL],
  ["a local folder", [dir, "docs"], GENERAL],
  ["one path", [file], GENERAL],
  ["no path", [], GENERAL],
])("%s", (_name, args, expected) => {
  expect(writeCommandFor(args)).toBe(expected);
});

test("keeps the org and the drive", () => {
  expect(writeCommandFor([file, "a.md"], { org: "My Org", drive: "d" })).toBe(
    `agent-fs --org 'My Org' --drive d write a.md --file ${file}`
  );
});
