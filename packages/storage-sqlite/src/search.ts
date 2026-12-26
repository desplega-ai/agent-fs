import type { Database } from "bun:sqlite";
import { sql } from "drizzle-orm";
import { likePrefix } from "@/storage";
import type {
  ChunkVector,
  DocumentSource,
  KeywordHit,
  KeywordQuery,
  SearchDocument,
  SearchKey,
  SearchReport,
  SearchStore,
  StorageDatabase,
  VectorHit,
  VectorQuery,
} from "@/storage";
import { ftsQuery, legacyRowIsCurrent } from "./fts.js";
import { hasLegacyFts, LEGACY_FTS_TABLE } from "./fts-migration.js";
import { runFts } from "./fts-worker.js";
import { knnQuery, runKnn } from "./vector-worker.js";

/**
 * FTS5 and sqlite-vec.
 *
 * `files_fts` is an external-content FTS5 table over `files_fts_docs`, kept in
 * sync by triggers (see FTS_SCHEMA_SQL). Writers only touch the docs table,
 * where (drive_id, path) is a unique index. Writing through the FTS table by
 * `WHERE path = ?` would be a full scan: FTS5 can only use MATCH and rowid.
 */
export class SqliteSearch implements SearchStore {
  constructor(private readonly db: StorageDatabase, private readonly sqlite: Database) {}

  async putDocument({ driveId, path, content }: SearchDocument): Promise<void> {
    await this.db.transaction(async (tx) => {
      await this.deleteDocument({ driveId, path });
      await tx.run(sql`INSERT INTO files_fts_docs(drive_id, path, content) VALUES (${driveId}, ${path}, ${content})`);
    }, { join: true });
  }

  async deleteDocument({ driveId, path }: SearchKey): Promise<void> {
    await this.db.run(sql`DELETE FROM files_fts_docs WHERE drive_id = ${driveId} AND path = ${path}`);
  }

  async documentContent({ driveId, path }: SearchKey): Promise<string | null> {
    const row = await this.db.get<{ content: string } | undefined>(
      sql`SELECT content FROM files_fts_docs WHERE drive_id = ${driveId} AND path = ${path}`
    );
    return row?.content ?? null;
  }

  async documentsUnder({ driveId, path }: SearchKey, prefix: string): Promise<DocumentSource> {
    const under = "drive_id = ? AND (path = ? OR path LIKE ? ESCAPE '\\')";
    const query = {
      dbPath: this.sqlite.filename,
      sql: `SELECT path, content FROM files_fts_docs WHERE ${under}`,
      binds: [driveId, path, likePrefix(prefix)],
    };
    const legacyIndex = hasLegacyFts(this.sqlite);
    // A worker cannot open an in-memory database, and the legacy table can go
    // away while it runs.
    if (query.dbPath !== ":memory:" && !legacyIndex) return { query };

    const read = async (sql: string) =>
      (await this.db.client.execute(sql, query.binds, "rows")).rows.map(([path, content]) => ({
        path: path as string,
        content: content as string,
      }));
    const files = await read(query.sql);
    // During the one-time index migration, rows not yet copied still live in
    // the legacy table, minus the ones the new layout has superseded.
    if (legacyIndex) {
      files.push(...(await read(
        `SELECT path, content FROM ${LEGACY_FTS_TABLE} WHERE ${under}${legacyRowIsCurrent(LEGACY_FTS_TABLE)}`
      )));
    }
    return { files };
  }

  keywordSearch(query: KeywordQuery, signal?: AbortSignal, report?: SearchReport): Promise<KeywordHit[]> {
    return runFts(this.sqlite, query, () => this.exclusive(() => ftsQuery(this.sqlite, query)), signal, report);
  }

  async deleteVectors(chunkIds: number[]): Promise<void> {
    // One by one: sqlite-vec scans the whole table for `chunk_id IN (...)`.
    for (const id of chunkIds) await this.db.run(sql`DELETE FROM chunk_vectors WHERE chunk_id = ${id}`);
  }

  async insertVectors(vectors: ChunkVector[]): Promise<void> {
    for (const { chunkId, vector } of vectors) {
      const bytes = new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
      await this.db.run(sql`INSERT INTO chunk_vectors(chunk_id, embedding) VALUES (${chunkId}, ${bytes})`);
    }
  }

  nearestChunks(query: VectorQuery, signal?: AbortSignal, report?: SearchReport): Promise<VectorHit[]> {
    return runKnn(this.sqlite, query, () => this.exclusive(() => knnQuery(this.sqlite, query)), signal, report);
  }

  /** Runs a query on the shared connection itself, outside any other request's open transaction. */
  private exclusive<T>(query: () => T): Promise<T> {
    return this.db.client.withConnection(async () => query());
  }
}
