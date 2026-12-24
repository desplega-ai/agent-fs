import type { StorageAdapter } from "../storage/adapter.js";
import type { DB } from "../db/index.js";
import type { EmbeddingProvider } from "../search/embeddings/provider.js";

export interface OpContext {
  signal?: AbortSignal;
  db: DB;
  s3: StorageAdapter;
  orgId: string;
  driveId: string;
  userId: string;
  embeddingProvider?: EmbeddingProvider | null;
  appUrl?: string;
  /**
   * Public address of this API server (no trailing slash), used to build
   * absolute `/share/:token` links. Unset when the caller has no way to know it
   * (in-process/IPC callers); `share-create` then returns a host-relative link.
   */
  apiUrl?: string;
  /** Where `apiUrl` came from: `AGENT_FS_PUBLIC_URL`, or the request's Host. */
  apiUrlSource?: "configured" | "request";
  /** The caller's own name for what makes the change (`parseSource`). Not verified. */
  source?: string;
}

// --- Param types ---

export interface WriteParams {
  path: string;
  content: string;
  message?: string;
  expectedVersion?: number;
}

export interface WriteRawParams {
  path: string;
  bytes: Uint8Array;
  message?: string;
  expectedVersion?: number;
}

export interface CatParams {
  path: string;
  offset?: number;
  limit?: number;
}

export interface EditParams {
  path: string;
  old_string: string;
  new_string: string;
  message?: string;
  expectedVersion?: number;
}

export interface AppendParams {
  path: string;
  content: string;
  message?: string;
  expectedVersion?: number;
}

export interface LsParams {
  path?: string;
}

export interface StatParams {
  path: string;
}

export interface RevealParams {
  path: string;
}

export interface RmParams {
  path: string;
  expectedVersion?: number;
}

export interface MvParams {
  from: string;
  to: string;
  message?: string;
  /** Expected current version of the source file. */
  expectedVersion?: number;
}

export interface CpParams {
  from: string;
  to: string;
  /** Expected current version of the destination file. Pass `0` for "create new". */
  expectedVersion?: number;
}

export interface TailParams {
  path: string;
  lines?: number;
}

export interface LogParams {
  path: string;
  limit?: number;
}

export interface DiffParams {
  path: string;
  v1: number;
  v2: number;
}

export interface RevertParams {
  path: string;
  version: number;
  /** Expected current head version (the one being replaced). */
  expectedVersion?: number;
}

export interface RecentParams {
  path?: string;
  since?: Date;
  limit?: number;
}

// --- Result types ---

export interface WriteResult {
  version: number;
  path: string;
  size: number;
  /** SHA-256 of the bytes that ended up being head (matches what was sent if no dedup). */
  contentHash?: string;
  /** True when the write was a no-op because head already had identical content. */
  deduped?: boolean;
  /**
   * Markdown only, present only when non-empty: links and images whose target
   * was not in the drive at write time. Non-fatal; the write succeeded.
   */
  warnings?: WriteLinkWarning[];
}

export interface WriteLinkWarning {
  /** The link target exactly as written in the markdown. */
  link: string;
  /** Drive path the target resolves to, relative to the file's own folder. */
  resolvedPath: string;
  message: string;
}

export interface CatResult {
  content: string;
  totalLines: number;
  truncated: boolean;
}

export interface EditResult {
  version: number;
  path: string;
  changes: number;
}

export interface AppendResult {
  version: number;
  size: number;
}

export interface LsEntry {
  name: string;
  type: "file" | "directory";
  size: number;
  author?: string;
  modifiedAt?: Date;
}

export interface LsResult {
  entries: LsEntry[];
}

export interface StatResult {
  path: string;
  size: number;
  contentType?: string;
  author: string;
  currentVersion?: number;
  createdAt: Date;
  modifiedAt: Date;
  isDeleted: boolean;
  embeddingStatus?: string;
  /**
   * Storage ETag of the current bytes. Opaque: compare for equality only. It
   * changes whenever the stored content does, even for a write that did not
   * bump `currentVersion`, so clients can use it to validate a cached copy.
   * Absent when the storage backend does not report one.
   */
  etag?: string;
  /** SHA-256 (hex) of the current bytes. Absent when it is not known for them. */
  contentHash?: string;
}

export interface RevealListing {
  /** Directory path, root first: "/", "/a", "/a/b". */
  path: string;
  entries: LsEntry[];
}

export interface RevealResult {
  path: string;
  stat: StatResult;
  listings: RevealListing[];
}

export interface RmResult {
  path: string;
  deleted: boolean;
}

export interface MvResult {
  from: string;
  to: string;
  version: number;
}

export interface CpResult {
  from: string;
  to: string;
  version: number;
}

export interface VersionEntry {
  version: number;
  author: string;
  createdAt: Date;
  operation: string;
  message?: string;
  diffSummary?: string;
  size?: number;
}

export interface LogResult {
  versions: VersionEntry[];
}

export interface DiffChange {
  type: "add" | "remove" | "context";
  content: string;
  lineNumber?: number;
  /** 1-based line in v1 (set on "remove" and "context" when content was diffed). */
  oldLine?: number;
  /** 1-based line in v2 (set on "add" and "context" when content was diffed). */
  newLine?: number;
}

/**
 * Which path produced a DiffResult:
 * - "content": both versions were fetched and compared line by line.
 * - "summary": the versions were not compared; `changes` comes from the
 *   stored edit summary of v2 (old/new snippet only).
 * - "none": the versions were not compared and v2 has no usable summary, so
 *   `changes` is empty. This is NOT evidence that the versions are identical.
 */
export type DiffSource = "content" | "summary" | "none";

export interface DiffResult {
  changes: DiffChange[];
  source: DiffSource;
}

export interface RevertResult {
  version: number;
  revertedTo: number;
}

export interface RecentEntry extends VersionEntry {
  path: string;
}

export interface RecentResult {
  entries: RecentEntry[];
}

// --- Comment types ---

/**
 * Text-quote anchor: the exact selected text plus up to 32 chars of context on
 * each side, used to re-find the selection after the file changes.
 */
export interface CommentQuote {
  exact: string;
  prefix?: string;
  suffix?: string;
}

export interface CommentAddParams {
  path?: string;
  body: string;
  parentId?: string;
  mentions?: string[];
  lineStart?: number;
  lineEnd?: number;
  quotedContent?: string;
  quote?: CommentQuote;
}

export interface CommentAddResult {
  id: string;
  path: string;
  body: string;
  parentId?: string;
  lineStart?: number;
  lineEnd?: number;
  quote?: CommentQuote;
  author: string;
  authorDisplayName?: string;
  createdAt: Date;
}

export interface CommentListParams {
  path?: string;
  pathPrefix?: string;
  parentId?: string;
  resolved?: boolean;
  orgId?: string;
  limit?: number;
  offset?: number;
}

export interface CommentEntry {
  id: string;
  parentId?: string;
  path: string;
  lineStart?: number;
  lineEnd?: number;
  quotedContent?: string;
  quote?: CommentQuote;
  body: string;
  author: string;
  authorDisplayName?: string;
  mentions?: Array<{
    userId: string;
    displayName: string | null;
    email: string;
  }>;
  resolved: boolean;
  resolvedBy?: string;
  resolvedAt?: Date;
  fileVersionId?: number;
  /** Version number of fileVersionId (the head version when the comment was made). */
  fileVersion?: number;
  replyCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface CommentListEntry extends CommentEntry {
  replies: CommentEntry[];
}

export interface CommentListResult {
  comments: CommentListEntry[];
}

export interface CommentGetParams {
  id: string;
}

export interface CommentGetResult {
  comment: CommentEntry;
  replies: CommentEntry[];
}

export interface CommentUpdateParams {
  id: string;
  body: string;
  mentions?: string[];
}

export interface CommentUpdateResult {
  id: string;
  body: string;
  updatedAt: Date;
}

export interface CommentDeleteParams {
  id: string;
}

export interface CommentDeleteResult {
  deleted: boolean;
}

export interface CommentResolveParams {
  id: string;
  resolved: boolean;
}

export interface CommentResolveResult {
  id: string;
  resolved: boolean;
  resolvedBy?: string;
  resolvedAt?: Date;
}

export interface CommentNotificationListParams {
  unreadOnly?: boolean;
  kinds?: Array<"comment" | "mention">;
  limit?: number;
  offset?: number;
}

export interface CommentNotificationEntry {
  /** Notification event ID. */
  id: string;
  kind: "comment" | "mention";
  commentId: string;
  parentId?: string;
  path: string;
  body: string;
  actor: string;
  actorDisplayName?: string;
  createdAt: Date;
  read: boolean;
}

export interface CommentNotificationListResult {
  notifications: CommentNotificationEntry[];
  unreadCount: number;
}

export interface CommentNotificationReadParams {
  /** Mark only these notification event IDs as read. */
  ids?: string[];
  /** Mark every unread notification of these kinds in the active drive as read. */
  all?: boolean;
  /** Defaults to comment when all is true. Ignored for explicit IDs. */
  kinds?: Array<"comment" | "mention">;
}

export interface CommentNotificationReadResult {
  markedRead: number;
}

// --- Drive member types ---

export interface DriveMembersParams {}

export interface DriveMember {
  userId: string;
  email: string;
  displayName: string | null;
}

export interface DriveMembersResult {
  members: DriveMember[];
}

// --- Favorite types ---

export type FavoriteKind = "file" | "directory";

export interface FavoriteAddParams {
  path: string;
}

export interface FavoriteRemoveParams {
  path: string;
}

export interface FavoriteListParams {}

export interface Favorite {
  path: string;
  kind: FavoriteKind;
  createdAt: string;
}

export interface FavoriteAddResult extends Favorite {
  favorited: true;
}

export interface FavoriteRemoveResult {
  path: string;
  removed: boolean;
}

export interface FavoriteListResult {
  favorites: Favorite[];
}

// --- Tree types ---

export interface TreeParams {
  path?: string;
  depth?: number;
}

export interface TreeEntry {
  name: string;
  type: "file" | "directory";
  size?: number;
  author?: string;
  modifiedAt?: Date;
  children?: TreeEntry[];
}

export interface TreeResult {
  tree: TreeEntry[];
}

// --- SQL types ---

export type SqlFormat =
  | "csv"
  | "tsv"
  | "parquet"
  | "xlsx"
  | "json"
  | "ndjson"
  | "sqlite"
  | "duckdb";

export type SqlTableBinding =
  | string
  | {
      path: string;
      format?: SqlFormat;
      /** Add a `filename` column holding each row's drive path (useful with globs). */
      includeFilename?: boolean;
    };

export interface SqlParams {
  query: string;
  /**
   * Named table bindings: table name -> document path or glob (or
   * { path, format, includeFilename } to override format detection or add a
   * `filename` column).
   */
  tables?: Record<string, SqlTableBinding>;
  maxRows?: number;
}

export interface SqlColumn {
  name: string;
  type: string;
}

export interface SqlBoundFile {
  table: string;
  /** Drive path of the document, or the normalized glob for a folder read. */
  path: string;
  format: SqlFormat;
  /** Drive paths a glob matched, in read order. Absent for a single document. */
  matches?: string[];
}

export interface SqlResult {
  columns: SqlColumn[];
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
  files: SqlBoundFile[];
  elapsedMs: number;
}

// --- Glob types ---

export interface GlobParams {
  pattern: string;
  path?: string;
}

export interface GlobMatch {
  path: string;
  size: number;
  modifiedAt?: Date;
}

export interface GlobResult {
  matches: GlobMatch[];
}

// --- Find types ---

export interface FindParams {
  query: string;
  path?: string;
  limit?: number;
}

export interface FindMatch {
  path: string;
  size: number;
  modifiedAt?: Date;
  /** Match quality. Higher is better. Only comparable within one result. */
  score: number;
}

export interface FindResult {
  /** Best first, capped at `limit`. */
  matches: FindMatch[];
  /** Number of matching files before the `limit` cap. */
  total: number;
}
