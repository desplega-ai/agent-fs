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
import { documentParts, driveLexeme, lexeme } from "./fts-index.js";
import { narrow, parseKeywordSearch, type KeywordSearch, type Leaf, type WeightedLeaf } from "./fts-query.js";

/** Words that count towards the rank. A query can match on more. */
const MAX_RANKED_LEAVES = 32;
/** What ts_rank gives for one occurrence: weight D (0.1) over pi^2/6. The nth one adds 1/n^2 of it. */
const ONE_OCCURRENCE = 0.0607927;
/** The bm25 constants of FTS5. */
const K1 = 1.2;
const B = 0.75;
/** What FTS5 gives a word that more than half of the files hold. */
const MIN_WEIGHT = 1e-6;
/** An OR first reads the files that hold this share of the weight of its words. Too few files: this share of that. */
const REACH = 0.6;
/** With this many files or fewer to rank, an OR ranks every match: one read is faster than several narrow ones. */
const FEW_FILES = 2_000;
/** ANALYZE changes the common words, and it runs rarely. */
const COMMON_WORDS_TTL_MS = 60_000;
/** The average length comes from about this many table pages. */
const SAMPLED_PAGES = 400;
/** Rows per INSERT: a vector is 8 KB of text. */
const INSERT_BATCH = 100;
export const BATCH_ROWS = 500;
const BATCH_CHARS = 4_000_000;
/** One vector found through the graph costs about as much time as reading this many in a row. */
const GRAPH_STEP_COST = 32;

/** Without a weight, `rank` counts the files that hold the leaf among those it reads. `files` is missing for a common word. */
type RankedLeaf = Leaf & { index: number; weight?: number; files?: number };

type RankedFile = { path: string; score: number; text: string };

/** FTS5 counts files. Nothing is estimated yet after a copy or in a new database. */
const TOTAL_FILES = sql`(
  SELECT CASE WHEN reltuples < 10000 THEN (SELECT count(*) FROM files_fts_docs) ELSE reltuples END FROM pg_class WHERE oid = 'files_fts_docs'::regclass)`;

/**
 * GIN over tsvectors, and pgvector.
 *
 * Both indexes hold every drive. Keyword search narrows to the drive inside the
 * index (see `driveLexeme`); vector search walks the graph until it has enough
 * chunks of the drive, or reads all of a drive that is a small part of it.
 */
export class PostgresSearch implements SearchStore {
  private common = { weights: new Map<string, number>(), expiresAt: 0 };

  constructor(private readonly db: StorageDatabase) {}

  async putDocument({ driveId, path, content }: SearchDocument): Promise<void> {
    const parts = documentParts(driveId, replaceNul(content));
    const rows = parts.map(({ charStart, charLength, tsv }, i) => sql`(${i}::int, ${charStart}::bigint, ${charLength}::bigint, ${tsv}::tsvector)`);
    const texts = parts.flatMap(({ text }, i) => (text === null ? [] : [[i, text] as const]));
    await this.db.transaction(async (tx) => {
      await this.deleteDocument({ driveId, path });
      const { id } = await tx.get<{ id: number }>(sql`
        WITH doc AS (
          INSERT INTO files_fts_docs (drive_id, path, content) VALUES (${driveId}, ${path}, ${content}) RETURNING id
        ), first_part AS (
          INSERT INTO files_fts_parts (doc_id, part, char_start, char_length, tsv)
          SELECT doc.id, p.* FROM doc, (VALUES ${rows[0]}) AS p
        )
        SELECT id FROM doc`);
      for (let i = 1; i < parts.length; i += INSERT_BATCH) {
        await tx.run(sql`
          INSERT INTO files_fts_parts (doc_id, part, char_start, char_length, tsv)
          SELECT ${id}::bigint, p.* FROM (VALUES ${sql.join(rows.slice(i, i + INSERT_BATCH), sql`, `)}) AS p`);
      }
      for (const batch of batches(texts)) {
        await tx.run(sql`
          INSERT INTO files_fts_texts (doc_id, part, content)
          SELECT ${id}::bigint, * FROM unnest(${arrayLiteral(batch.map(([part]) => part))}::int[], ${arrayLiteral(batch.map(([, text]) => text))}::text[])`);
      }
    }, { join: true });
  }

  async deleteDocument({ driveId, path }: SearchKey): Promise<void> {
    // The parts and their texts go with it: ON DELETE CASCADE.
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

    const leaves = await waitForSearch(this.weigh(search, query.driveId), signal);
    if (leaves.length === 0) return [];
    const hits = search.isOr ? await this.rankOr(query, search, leaves, signal) : await waitForSearch(this.rank(query, search, leaves), signal);

    return hits.map(({ path, score, text }) => ({
      path,
      snippet: plainSnippet(text, query.pattern),
      // Never zero: callers read "lower is better, always negative".
      rank: -Math.max(score, Number.MIN_VALUE),
    }));
  }

  /**
   * Nearly every file holds one of the common words of an OR, and reading them all takes most of the time.
   * A word adds less than its weight to a score. So this reads the files whose words can add up to more
   * than `reach`, and it is done when the last of the best files scores that much: no other file can.
   */
  private async rankOr(query: KeywordQuery, search: KeywordSearch, all: RankedLeaf[], signal?: AbortSignal): Promise<RankedFile[]> {
    const leaves = all.filter((leaf): leaf is RankedLeaf & WeightedLeaf => leaf.weight !== undefined);
    let most = leaves.reduce((sum, { files = Infinity }) => sum + files, 0);
    if (most > FEW_FILES) {
      const inDrive = sql`SELECT 1 FROM files_fts_docs WHERE ${inScope(query)} LIMIT ${FEW_FILES + 1}`;
      [[most]] = await waitForSearch(this.db.values<[number]>(sql`SELECT count(*) FROM (${inDrive}) docs`), signal);
    }
    if (most <= FEW_FILES) return waitForSearch(this.rank(query, search, leaves), signal);

    const lightest = leaves[leaves.length - 1].weight;
    let reach = REACH * leaves.reduce((sum, { weight }) => sum + weight, 0);
    let hits: RankedFile[] = [];
    for (let read = ""; ; ) {
      const files = reach < lightest ? search : narrow(search, query.driveId, leaves, reach);
      if (files.whole !== read) hits = await waitForSearch(this.rank(query, files, leaves), signal);
      read = files.whole;
      const last = hits.length === KEYWORD_MAX_RESULTS ? hits[hits.length - 1].score : 0;
      if (last >= reach || reach < lightest) return hits;
      reach = last || reach * REACH;
    }
  }

  /** The leaves that some file holds, with their weights in FTS5. Heaviest first. */
  private async weigh(search: KeywordSearch, driveId: string): Promise<RankedLeaf[]> {
    const common = await this.commonWords();
    const drive = `(${driveLexeme(driveId, "whole")} | ${driveLexeme(driveId, "split")})`;
    const leaves = search.leaves.flatMap((leaf, index): (RankedLeaf & { count: string | null })[] => {
      if (leaf.excluded) return [];
      const weight = common.get(leaf.query);
      if (weight !== undefined) return [{ ...leaf, index, weight, count: null }];
      if (leaf.kind === "word") return [{ ...leaf, index, count: leaf.query }];
      // These can take long to count: only in the drive, and only when `rankOr` needs the weight.
      return [{ ...leaf, index, count: search.isOr ? `${drive} & (${leaf.query})` : null }];
    });
    const counts = await this.db.values<[number, number]>(sql`
      SELECT files, greatest(ln(greatest(total - files + 0.5, 0.5) / (files + 0.5)), ${MIN_WEIGHT})::float8
      FROM (SELECT ${TOTAL_FILES} AS total OFFSET 0) corpus, unnest(${arrayLiteral(leaves.map(({ count }) => count))}::text[]) WITH ORDINALITY AS leaf(query, n),
        LATERAL (SELECT count(DISTINCT doc_id) AS files FROM files_fts_parts WHERE tsv @@ leaf.query::tsquery) held
      ORDER BY leaf.n`);
    return leaves
      .flatMap(({ count, ...leaf }, i) => (count === null ? [leaf] : counts[i][0] > 0 ? [{ ...leaf, files: counts[i][0], weight: counts[i][1] }] : []))
      .sort((a, b) => (b.weight ?? Infinity) - (a.weight ?? Infinity) || a.index - b.index);
  }

  /** The weight of each word that Postgres counts as common, by its lexeme. Empty until the first ANALYZE. */
  private async commonWords(): Promise<Map<string, number>> {
    if (Date.now() < this.common.expiresAt) return this.common.weights;
    const rows = await this.db.values<[string, number]>(sql`
      SELECT w.word, w.frequency
      FROM pg_stats s, unnest(s.most_common_elems::text::text[], s.most_common_elem_freqs) AS w(word, frequency)
      WHERE s.schemaname = current_schema() AND s.tablename = 'files_fts_parts' AND s.attname = 'tsv' AND w.word IS NOT NULL`);
    this.common = {
      weights: new Map(rows.map(([word, frequency]) => [lexeme(word), Math.max(Math.log((1 - frequency) / frequency), MIN_WEIGHT)])),
      expiresAt: Date.now() + COMMON_WORDS_TTL_MS,
    };
    return this.common.weights;
  }

  private async rank(query: KeywordQuery, search: KeywordSearch, leaves: RankedLeaf[]): Promise<RankedFile[]> {
    const ranked = leaves.slice(0, MAX_RANKED_LEAVES);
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
    // Every use of a stored `tsv` reads it from disk again. ts_delete reads it once and finds no empty word to delete.
    const tsv = sql`ts_delete(tsv, '') AS tsv`;
    // FTS5's weight: a word in more than half of the files says next to nothing.
    const weightOf = (i: number) => {
      if (ranked[i].weight !== undefined) return sql`${ranked[i].weight}::float8`;
      const files = sql`count(*) FILTER (WHERE ${column("n", i)} > 0)`;
      return sql`greatest(ln(greatest(total - ${files} + 0.5, 0.5) / (${files} + 0.5)), ${MIN_WEIGHT})::float8`;
    };
    const norm = sql.raw(`${K1} * (${1 - B} + ${B} * length / average)`);
    const under = query.pathPrefix ? sql`AND doc_id IN (SELECT id FROM files_fts_docs WHERE ${inScope(query)})` : sql``;

    return this.db.all<RankedFile>(sql`
      WITH split AS (
        SELECT doc_id
        FROM unnest(${arrayLiteral(search.eachLeaf)}::text[]) WITH ORDINALITY AS leaf(query, n)
        JOIN files_fts_parts ON tsv @@ leaf.query::tsquery
        GROUP BY doc_id
        HAVING array_to_tsvector(array_agg(DISTINCT (leaf.n - 1)::text)) @@ ${search.tree}::tsquery
      ), matches AS (
        SELECT doc_id, part, char_length, ${tsv}
        FROM files_fts_parts WHERE tsv @@ ${search.whole}::tsquery ${under}
        UNION ALL
        SELECT * FROM (
          SELECT doc_id, part, char_length, ${tsv} FROM files_fts_parts WHERE doc_id IN (SELECT doc_id FROM split) ${under} OFFSET 0
        ) read WHERE tsv @@ ${search.anyLeaf}::tsquery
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
      ), corpus AS (
        SELECT greatest(avg(char_length), 1)::float8 AS average, ${TOTAL_FILES} AS total
        FROM files_fts_parts
          TABLESAMPLE SYSTEM (least(100, 819200.0 * ${sql.raw(`${SAMPLED_PAGES}`)} / greatest(pg_relation_size('files_fts_parts'), 1))) REPEATABLE (0)
      ), weights AS (
        SELECT ${each((i) => sql`${weightOf(i)} AS ${column("w", i)}`)} FROM docs, corpus GROUP BY total
      ), best AS (
        SELECT doc_id, part, ${each((i) => sql`${column("w", i)} * ${column("n", i)} / (${column("n", i)} + ${norm})`, sql` + `)} AS score
        FROM docs, weights, corpus
        ORDER BY score DESC, doc_id
        LIMIT ${KEYWORD_MAX_RESULTS}
      )
      SELECT d.path, best.score, coalesce(t.content, substr(d.content, p.char_start::int + 1, p.char_length::int)) AS text
      FROM best
      JOIN files_fts_docs d ON d.id = best.doc_id
      JOIN files_fts_parts p ON p.doc_id = best.doc_id AND p.part = best.part
      LEFT JOIN files_fts_texts t ON t.doc_id = best.doc_id AND t.part = best.part
      ORDER BY best.score DESC, best.doc_id`);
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

/** The files of the drive, or of the folder in it. */
const inScope = ({ driveId, pathPrefix }: KeywordQuery): SQL =>
  sql`drive_id = ${driveId}${pathPrefix ? sql` AND starts_with(path, ${pathPrefix})` : sql``}`;

/** Splits rows so that no statement grows with the size of a document. */
export function* batches<Row extends readonly unknown[]>(rows: Iterable<Row>): Generator<Row[]> {
  let batch: Row[] = [];
  let chars = 0;
  for (const row of rows) {
    batch.push(row);
    for (const value of row) chars += typeof value === "string" ? value.length : 0;
    if (batch.length < BATCH_ROWS && chars < BATCH_CHARS) continue;
    yield batch;
    batch = [];
    chars = 0;
  }
  if (batch.length > 0) yield batch;
}

/** Nine digits bring every float32 back exactly. */
export function vectorText(vector: Float32Array): string {
  return `[${Array.from(vector, (value) => value.toPrecision(9)).join(",")}]`;
}
