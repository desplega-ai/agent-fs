import { expect, test } from "bun:test";
import { createTestContext } from "../../test-utils.js";
import { liveFileMetadata } from "../file-metadata.js";
import { ls } from "../ls.js";
import { rm } from "../rm.js";
import { tree } from "../tree.js";
import { write } from "../write.js";

const NAMES = ['a "quoted" name.md', "back\\slash.md", "line\nbreak.md", "tab\there.md", "émoji 🐘.md", "e\u0301.md", "[1,2].md", "null", "%_*.md"];

test("ls and tree read the metadata of names that JSON must escape", async () => {
  const { ctx } = createTestContext();
  for (const name of NAMES) await write(ctx, { path: `/odd/${name}`, content: name });
  const { entries } = await ls(ctx, { path: "/odd" });
  const { tree: nodes } = await tree(ctx, { path: "/odd" });
  for (const listed of [entries, nodes]) {
    expect(listed.map((entry) => entry.name).sort()).toEqual([...NAMES].sort());
    expect(listed.every((entry) => entry.author === ctx.userId)).toBe(true);
  }
});

test("folders of every size run one SQL text, through an index, and skip deleted files", async () => {
  const { ctx } = createTestContext();
  const paths = Array.from({ length: 1201 }, (_, i) => `/many/${i}.md`);
  const { $client } = ctx.db;
  const insert = $client.prepare(
    "INSERT INTO files (path, drive_id, size, author, created_at, modified_at) VALUES (?, ?, ?, ?, 1, 2)"
  );
  $client.transaction(() => paths.forEach((path, size) => insert.run(path, ctx.driveId, size, ctx.userId)))();
  await write(ctx, { path: "/many/gone.md", content: "x" });
  await rm(ctx, { path: "/many/gone.md" });

  const texts = new Set<string>();
  const query = $client.query.bind($client);
  $client.query = ((sql: string) => (texts.add(sql), query(sql))) as typeof $client.query;
  for (const count of [0, 1, 7, 500, 501, 1201]) {
    const files = liveFileMetadata(ctx.db, ctx.driveId, [...paths.slice(0, count), "/many/gone.md", "/absent.md"]);
    expect([...files.keys()].sort()).toEqual(paths.slice(0, count).sort());
    expect([...files.values()].every((file) => file.modifiedAt.getTime() === 2000)).toBe(true);
  }
  expect(liveFileMetadata(ctx.db, "another-drive", paths).size).toBe(0);
  expect(texts.size).toBe(1);

  const plan = query(`EXPLAIN QUERY PLAN ${[...texts][0]}`).all(ctx.driveId, "[]", 0) as { detail: string }[];
  expect(plan.map((step) => step.detail).join("\n")).toMatch(/SEARCH files USING INDEX \S+ \((drive_id=\? AND path|path=\? AND drive_id)=\?\)/);
});
