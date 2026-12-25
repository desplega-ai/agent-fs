/** A file's text in the keyword index. */
export interface SearchDocument {
  driveId: string;
  path: string;
  content: string;
}

export type SearchKey = Pick<SearchDocument, "driveId" | "path">;

export interface KeywordQuery {
  /** FTS5 query syntax, on both engines. */
  pattern: string;
  driveId: string;
  /** Literal, case-sensitive path prefix. */
  pathPrefix?: string;
}

export interface KeywordHit {
  path: string;
  /** HTML-escaped text with matches in `<b>`. */
  snippet: string;
  /** Lower is better, always negative. Comparable within one result set only. */
  rank: number;
}

export interface VectorQuery {
  /** Unit length. */
  query: Float32Array;
  driveId: string;
  excludedPaths: string[];
  k: number;
}

/** `distance` is the L2 distance between unit vectors, on both engines. */
export interface VectorHit {
  chunk_id: number;
  distance: number;
}

export interface ChunkVector {
  chunkId: number;
  driveId: string;
  vector: Float32Array;
}

/** One keyword result set never holds more than this. */
export const KEYWORD_MAX_RESULTS = 50;

/** The rows, or a SQLite query for them that a worker thread can run itself. */
export type DocumentSource =
  | { files: { path: string; content: string }[] }
  | { query: { dbPath: string; sql: string; binds: string[] } };

/** Takes how an index query ran, for telemetry. Only an engine with search workers calls it. */
export type SearchReport = (run: { onWorker?: boolean; queueMs?: number; scanMs?: number }) => void;

/** The part of search that no SQL dialect shares. Writes join the caller's transaction. */
export interface SearchStore {
  putDocument(document: SearchDocument): Promise<void>;
  deleteDocument(key: SearchKey): Promise<void>;
  documentContent(key: SearchKey): Promise<string | null>;
  /** The indexed document at `file`, and every one under the directory prefix. */
  documentsUnder(file: SearchKey, prefix: string): Promise<DocumentSource>;
  /**
   * At most {@link KEYWORD_MAX_RESULTS} hits, best first. A malformed pattern
   * throws FTS5's own message on both engines: `fts5: syntax error …` or `unterminated string`.
   */
  keywordSearch(query: KeywordQuery, signal?: AbortSignal, report?: SearchReport): Promise<KeywordHit[]>;
  deleteVectors(chunkIds: number[]): Promise<void>;
  insertVectors(vectors: ChunkVector[]): Promise<void>;
  /** The `k` nearest live chunks of a drive, nearest first. */
  nearestChunks(query: VectorQuery, signal?: AbortSignal, report?: SearchReport): Promise<VectorHit[]>;
}
