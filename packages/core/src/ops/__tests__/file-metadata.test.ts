import { expect, test } from "bun:test";
import { schema } from "../../db/index.js";
import { createTestContext, onPostgres, rawDb, recordQueries } from "../../test-utils.js";
import { liveFileMetadata } from "../file-metadata.js";
import { ls } from "../ls.js";
import { rm } from "../rm.js";
import { tree } from "../tree.js";
import { write } from "../write.js";

const NAMES = ['a "quoted" name.md', "back\\slash.md", "line\nbreak.md", "tab\there.md", "émoji 🐘.md", "e\u0301.md", "[1,2].md", "null", "%_*.md"];

test("ls and tree read the metadata of names that JSON must escape", async () => {
  const { ctx } = await createTestContext();
  for (const name of NAMES) await write(ctx, { path: `/odd/${name}`, content: name });
  const { entries } = await ls(ctx, { path: "/odd" });
  const { tree: nodes } = await tree(ctx, { path: "/odd" });
  for (const listed of [entries, nodes]) {
    expect(listed.map((entry) => entry.name).sort()).toEqual([...NAMES].sort());
    expect(listed.every((entry) => entry.author === ctx.userId)).toBe(true);
  }
});

test("folders of every size run one SQL text, through an index, and skip deleted files", async () => {
  const { ctx } = await createTestContext();
  const paths = Array.from({ length: 1201 }, (_, i) => `/many/${i}.md`);
  const times = { createdAt: new Date(1000), modifiedAt: new Date(2000) };
  await ctx.db.insert(schema.files)
    .values(paths.map((path, size) => ({ path, driveId: ctx.driveId, size, author: ctx.userId, ...times }))).run();
  await write(ctx, { path: "/many/gone.md", content: "x" });
  await rm(ctx, { path: "/many/gone.md" });

  const queries = recordQueries(ctx.db);
  for (const count of [0, 1, 7, 500, 501, 1201]) {
    const files = await liveFileMetadata(ctx.db, ctx.driveId, [...paths.slice(0, count), "/many/gone.md", "/absent.md"]);
    expect([...files.keys()].sort()).toEqual(paths.slice(0, count).sort());
    expect([...files.values()].every((file) => file.modifiedAt.getTime() === 2000)).toBe(true);
  }
  expect((await liveFileMetadata(ctx.db, "another-drive", paths)).size).toBe(0);
  const texts = new Set(queries.map(({ sql }) => sql));
  expect(texts.size).toBe(1);

  if (onPostgres) return;
  const plan = await rawDb(ctx.db).query(`EXPLAIN QUERY PLAN ${[...texts][0]}`).all(ctx.driveId, "[]", 0) as { detail: string }[];
  expect(plan.map((step) => step.detail).join("\n")).toMatch(/SEARCH files USING INDEX \S+ \((drive_id=\? AND path|path=\? AND drive_id)=\?\)/);
});
