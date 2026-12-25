import { sql, type SQL } from "drizzle-orm";
import {
  arrayLiteral,
  KEYWORD_MAX_RESULTS,
  plainSnippet,
  waitForSearch,
  type ChunkVector,
  type DocumentSource,
  type KeywordHit,
  type KeywordQuery,
  type SearchDocument,
  type SearchKey,
  type SearchStore,
  type StorageDatabase,
  type VectorHit,
  type VectorQuery,
} from "@/storage";
import { replaceNul } from "./client.js";
import { documentParts } from "./fts-index.js";
import { parseKeywordSearch } from "./fts-query.js";

/** Words that count towards the rank. A query can match on more. */
const MAX_RANKED_LEAVES = 32;
/** What ts_rank gives for one occurrence: weight D (0.1) over pi^2/6. The nth one adds 1/n^2 of it. */
const ONE_OCCURRENCE = 0.0607927;
/** The bm25 constants of FTS5. */
const K1 = 1.2;
const B = 0.75;
/** The average length comes from about this many table pages. */
const SAMPLED_PAGES = 400;
/** Rows per INSERT: a vector is 8 KB of text. */
const INSERT_BATCH = 100;
/** One vector found through the graph costs about as much time as reading this many in a row. */
const GRAPH_STEP_COST = 16;

/**
 * GIN over tsvectors, and pgvector.
 *
 * Both indexes hold every drive. Keyword search narrows to the drive inside the
 * index (see `driveLexeme`); vector search walks the graph until it has enough
 * chunks of the drive, or reads all of a drive that is a small part of it.
 */
export class PostgresSearch implements SearchStore {
  constructor(private readonly db: StorageDatabase) {}

  async putDocument({ driveId, path, content }: SearchDocument): Promise<void> {
    const parts = documentParts(driveId, replaceNul(content)).map(
      ({ charStart, charLength, tsv }, i) => sql`(${i}::int, ${charStart}::bigint, ${charLength}::bigint, ${tsv}::tsvector)`
    );
    await this.db.transaction(async (tx) => {
      await this.deleteDocument({ driveId, path });
      const { id } = await tx.get<{ id: number }>(sql`
        WITH doc AS (
          INSERT INTO files_fts_docs (drive_id, path, content) VALUES (${driveId}, ${path}, ${content}) RETURNING id
        ), first_part AS (
          INSERT INTO files_fts_parts (doc_id, part, char_start, char_length, tsv)
          SELECT doc.id, p.* FROM doc, (VALUES ${parts[0]}) AS p
        )
        SELECT id FROM doc`);
      for (let i = 1; i < parts.length; i += INSERT_BATCH) {
        await tx.run(sql`
          INSERT INTO files_fts_parts (doc_id, part, char_start, char_length, tsv)
          SELECT ${id}::bigint, p.* FROM (VALUES ${sql.join(parts.slice(i, i + INSERT_BATCH), sql`, `)}) AS p`);
      }
    });
  }

  async deleteDocument({ driveId, path }: SearchKey): Promise<void> {
    // The parts go with it: ON DELETE CASCADE.
    await this.db.run(sql`DELETE FROM files_fts_docs WHERE drive_id = ${driveId} AND path = ${path}`);
  }

  async documentContent({ driveId, path }: SearchKey): Promise<string | null> {
    const row = await this.db.get<{ content: string } | undefined>(
      sql`SELECT content FROM files_fts_docs WHERE drive_id = ${driveId} AND path = ${path}`
    );
    return row?.content ?? null;
  }

  /** shortcut: loads every text under `prefix` into this process; read in pages when drives outgrow its memory. */
  async documentsUnder({ driveId, path }: SearchKey, prefix: string): Promise<DocumentSource> {
    const files = await this.db.all<{ path: string; content: string }>(sql`
      SELECT path, content FROM files_fts_docs
      WHERE drive_id = ${driveId} AND (path = ${path} OR ${this.db.hasPrefix(sql`path`, prefix)})
      ORDER BY path`);
    return { files };
  }

  async keywordSearch(query: KeywordQuery, signal?: AbortSignal): Promise<KeywordHit[]> {
    signal?.throwIfAborted();
    const search = parseKeywordSearch(replaceNul(query.pattern), query.driveId);
    if (!search) return [];

    const ranked = search.leaves.filter((leaf) => !leaf.excluded).slice(0, MAX_RANKED_LEAVES);
    const column = (prefix: string, i: number) => sql.raw(`${prefix}${i}`);
    const each = (map: (i: number) => SQL, separator = sql`, `) => sql.join(ranked.map((_, i) => map(i)), separator);
    // Postgres has no bm25, but the number of occurrences that bm25 needs can be read back from ts_rank.
    const occurrences = (i: number) => {
      const rank = column("r", i);
      switch (ranked[i].kind) {
        case "word":
          // pi^2/6 - (1 + 1/4 + ... + 1/n^2) is close to 1 / (n + 0.5).
          return sql`CASE WHEN ${rank} > 0 THEN 1 / greatest(pi() ^ 2 / 6 - ${rank} / ${sql.raw(`${ONE_OCCURRENCE}`)}, 0.004) - 0.5 ELSE 0 END`;
        case "prefix":
          // The sum over every word with the prefix.
          return sql`${rank} / ${sql.raw(`${ONE_OCCURRENCE}`)}`;
        case "phrase":
          // Each occurrence takes a tenth off 1 - rank.
          return sql`CASE WHEN ${rank} > 0 THEN greatest(ln(1 - least(${rank}, 0.999)) / ln(0.9), 1) ELSE 0 END`;
      }
    };
    const rankOf = ({ query, kind }: (typeof ranked)[number]) =>
      // ts_rank counts the words of a phrase wherever they stand: check first.
      kind === "phrase" ? sql`CASE WHEN tsv @@ ${query}::tsquery THEN ts_rank(tsv, ${query}::tsquery) ELSE 0 END` : sql`ts_rank(tsv, ${query}::tsquery)`;
    // Every use of `tsv` reads it from disk again. The copy is read once, and changes nothing: D is the weight it has.
    const tsv = ranked.length > 2 ? sql`setweight(tsv, 'D') AS tsv` : sql`tsv`;
    const norm = sql.raw(`${K1} * (${1 - B} + ${B} * length / average)`);
    const under = query.pathPrefix
      ? sql`AND doc_id IN (SELECT id FROM files_fts_docs WHERE drive_id = ${query.driveId} AND starts_with(path, ${query.pathPrefix}))`
      : sql``;

    const rows = this.db.all<{ path: string; score: number; text: string }>(sql`
      WITH split AS (
        SELECT doc_id
        FROM files_fts_parts
        JOIN unnest(${arrayLiteral(search.leaves.map((leaf) => leaf.query))}::text[]) WITH ORDINALITY AS leaf(query, n)
          ON tsv @@ leaf.query::tsquery
        WHERE tsv @@ ${search.anyLeaf}::tsquery
        GROUP BY doc_id
        HAVING array_to_tsvector(array_agg(DISTINCT (leaf.n - 1)::text)) @@ ${search.tree}::tsquery
      ), matches AS (
        SELECT doc_id, part, char_length, ${tsv}
        FROM files_fts_parts WHERE tsv @@ ${search.whole}::tsquery ${under}
        UNION ALL
        SELECT doc_id, part, char_length, ${tsv}
        FROM files_fts_parts WHERE tsv @@ ${search.anyLeaf}::tsquery AND doc_id IN (SELECT doc_id FROM split) ${under}
        OFFSET 0
      ), ranks AS (
        -- OFFSET 0 keeps Postgres from writing ts_rank into every place below that uses its result.
        SELECT doc_id, part, char_length, ${each((i) => sql`${rankOf(ranked[i])} AS ${column("r", i)}`)} FROM matches OFFSET 0
      ), parts AS (
        SELECT doc_id, part, char_length, ${each((i) => sql`${occurrences(i)} AS ${column("n", i)}`)} FROM ranks OFFSET 0
      ), docs AS MATERIALIZED (
        SELECT doc_id, (array_agg(part ORDER BY ${each((i) => column("n", i), sql` + `)} DESC, part))[1] AS part,
          max(char_length) AS length, ${each((i) => sql`max(${column("n", i)}) AS ${column("n", i)}`)}
        FROM parts GROUP BY doc_id
      ), weights AS (
        -- A word that few of the matches hold says more than one that all hold.
        SELECT ${each((i) => sql`ln(1 + count(*) / greatest(count(*) FILTER (WHERE ${column("n", i)} > 0), 1)::float8) AS ${column("w", i)}`)}
        FROM docs
      ), corpus AS (
        SELECT greatest(avg(char_length), 1)::float8 AS average FROM files_fts_parts
          TABLESAMPLE SYSTEM (least(100, 819200.0 * ${sql.raw(`${SAMPLED_PAGES}`)} / greatest(pg_relation_size('files_fts_parts'), 1))) REPEATABLE (0)
      ), best AS (
        SELECT doc_id, part, ${each((i) => sql`${column("w", i)} * ${column("n", i)} / (${column("n", i)} + ${norm})`, sql` + `)} AS score
        FROM docs, weights, corpus
        ORDER BY score DESC, doc_id
        LIMIT ${KEYWORD_MAX_RESULTS}
      )
      SELECT d.path, best.score, substr(d.content, p.char_start::int + 1, p.char_length::int) AS text
      FROM best
      JOIN files_fts_docs d ON d.id = best.doc_id
      JOIN files_fts_parts p ON p.doc_id = best.doc_id AND p.part = best.part
      ORDER BY best.score DESC, best.doc_id`);

    return (await waitForSearch(Promise.resolve(rows), signal)).map(({ path, score, text }) => ({
      path,
      snippet: plainSnippet(text, query.pattern),
      // Never zero: callers read "lower is better, always negative".
      rank: -Math.max(score, Number.MIN_VALUE),
    }));
  }

  async deleteVectors(chunkIds: number[]): Promise<void> {
    if (chunkIds.length === 0) return;
    await this.db.run(sql`DELETE FROM chunk_vectors WHERE chunk_id = ANY(${arrayLiteral(chunkIds)}::bigint[])`);
  }

  async insertVectors(vectors: ChunkVector[]): Promise<void> {
    for (let i = 0; i < vectors.length; i += INSERT_BATCH) {
      const batch = vectors.slice(i, i + INSERT_BATCH);
      await this.db.run(sql`
        INSERT INTO chunk_vectors (chunk_id, drive_id, embedding)
        SELECT * FROM unnest(
          ${arrayLiteral(batch.map((v) => v.chunkId))}::bigint[],
          ${arrayLiteral(batch.map((v) => v.driveId))}::text[],
          ${arrayLiteral(batch.map((v) => vectorText(v.vector)))}::vector[])`);
    }
  }

  async nearestChunks(query: VectorQuery, signal?: AbortSignal): Promise<VectorHit[]> {
    signal?.throwIfAborted();
    return waitForSearch(this.nearest(query, signal), signal);
  }

  private async nearest({ query, driveId, excludedPaths, k }: VectorQuery, signal?: AbortSignal): Promise<VectorHit[]> {
    // The graph holds every drive, so it passes k / (the drive's share) vectors to find k of this one.
    // Reading the whole drive instead is exact, and is faster until the drive has this many vectors:
    const [[vectors, most]] = await this.db.values<[number, number]>(sql`
      WITH exact AS MATERIALIZED (
        SELECT sqrt(${GRAPH_STEP_COST * k}::float8 * greatest(reltuples, 10000))::int AS most FROM pg_class WHERE oid = 'chunk_vectors'::regclass
      )
      SELECT count(*), (SELECT most FROM exact)
      FROM (SELECT 1 FROM chunk_vectors WHERE drive_id = ${driveId} LIMIT (SELECT most + 1 FROM exact)) v`);
    const target = sql`${vectorText(query)}::vector`;
    const live = sql`
      JOIN content_chunks c ON c.id = v.chunk_id
      JOIN files f ON f.drive_id = c.drive_id AND f.path = c.file_path
      WHERE f.is_deleted = 0 AND NOT c.file_path = ANY(${arrayLiteral(excludedPaths)}::text[])`;

    if (vectors > most) {
      signal?.throwIfAborted();
      const hits = await this.db.all<VectorHit>(sql`
        SELECT v.chunk_id, v.embedding <-> ${target} AS distance
        FROM chunk_vectors v ${live} AND v.drive_id = ${driveId}
        ORDER BY v.embedding <-> ${target}
        LIMIT ${k}`);
      // The iterative scan can return neighbours slightly out of order.
      if (hits.length === k) return hits.sort((a, b) => a.distance - b.distance);
      // It stopped before it saw enough chunks of this drive.
    }

    signal?.throwIfAborted();
    // "+ 0" keeps the planner off the graph: this reads every vector of the drive. The sort comes
    // before the joins, so they look up the nearest chunks and not all of them.
    return this.db.all<VectorHit>(sql`
      SELECT v.chunk_id, v.distance
      FROM (
        SELECT chunk_id, (embedding <-> ${target}) + 0 AS distance FROM chunk_vectors WHERE drive_id = ${driveId}
        ORDER BY distance OFFSET 0
      ) v ${live}
      ORDER BY v.distance
      LIMIT ${k}`);
  }
}

/** Nine digits bring every float32 back exactly. */
export function vectorText(vector: Float32Array): string {
  return `[${Array.from(vector, (value) => value.toPrecision(9)).join(",")}]`;
}
