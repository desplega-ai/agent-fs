import { and, eq, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DB } from "../db/index.js";
import { perConnection } from "../identity/rbac.js";

// Keeps the list that SQLite builds per run small.
const BATCH_SIZE = 500;

// The paths are one parameter, so folders of every size share one compiled
// statement. One placeholder per path would push the other statements out of
// the connection's cache during a crawl.
const liveFiles = perConnection((db) =>
  db
    .select({
      path: schema.files.path,
      size: schema.files.size,
      author: schema.files.author,
      modifiedAt: schema.files.modifiedAt,
    })
    .from(schema.files)
    .where(
      and(
        eq(schema.files.driveId, sql.placeholder("driveId")),
        db.oneOf(schema.files.path, sql.placeholder("paths")),
        eq(schema.files.isDeleted, false)
      )
    )
    .prepare()
);

/** Size, author and modification time of the live files among `paths`, by path. */
export async function liveFileMetadata(db: DB, driveId: string, paths: string[]) {
  const files = new Map<string, { size: number; author: string; modifiedAt: Date }>();
  for (let offset = 0; offset < paths.length; offset += BATCH_SIZE) {
    const batch = db.list(paths.slice(offset, offset + BATCH_SIZE));
    for (const file of await liveFiles(db).all({ driveId, paths: batch })) files.set(file.path, file);
  }
  return files;
}
