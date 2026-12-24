// Raw SQL for table creation and virtual tables.
// These are idempotent (IF NOT EXISTS) and run on every DB init.

export const EMBEDDING_STATUS_COLUMN_SQL = "embedding_status TEXT DEFAULT 'pending' CHECK(embedding_status IN ('pending', 'indexed', 'failed', 'skipped'))";

export const FILES_LIVE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_files_live_drive_path
  ON files(drive_id, path) WHERE is_deleted = 0 AND path NOT LIKE '%/';`;

export const FILE_VERSIONS_RECENT_INDEX_SQL = `CREATE INDEX IF NOT EXISTS idx_file_versions_drive_created
  ON file_versions(drive_id, created_at DESC);`;

/** The types that can get an image vector. A provider that supports another type needs it here. */
export const IMAGE_VECTOR_TYPES_SQL = "(content_type LIKE 'image/%' OR content_type = 'application/pdf')";

/**
 * One partial index per question the server asks before it opens its port: which files wait for
 * embedding, and which were never queued. SQLite uses one only when the query repeats its WHERE
 * terms. Only runMigrations creates them, after it adds image_embedding_status to an older table.
 */
export const FILES_EMBEDDING_QUEUE_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_files_embedding_pending ON files(drive_id, path)
  WHERE embedding_status = 'pending' AND is_deleted = 0;
CREATE INDEX IF NOT EXISTS idx_files_pdf_unqueued ON files(content_type)
  WHERE embedding_status IS NULL AND is_deleted = 0 AND content_type = 'application/pdf';
CREATE INDEX IF NOT EXISTS idx_files_image_pending ON files(drive_id, path)
  WHERE image_embedding_status = 'pending' AND is_deleted = 0;
CREATE INDEX IF NOT EXISTS idx_files_image_unqueued ON files(content_type, drive_id, image_embedding_status, is_deleted)
  WHERE image_embedding_status IS NULL AND is_deleted = 0 AND ${IMAGE_VECTOR_TYPES_SQL};`;

/**
 * Pending org invites for emails that have no account yet. Only the SHA-256 of
 * the accept token is stored. `drives` is a JSON array of { driveId, role }.
 * At most one open (not accepted, not revoked) invite per org and email, so a
 * re-invite has to revoke the previous one first. No foreign keys, same
 * reasoning as shares: an invite must never block deleting a user, drive or
 * org. Shared with runMigrations, which adds it to older databases.
 */
export const ORG_INVITES_SQL = `
CREATE TABLE IF NOT EXISTS org_invites (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  email TEXT NOT NULL,
  org_role TEXT NOT NULL CHECK(org_role IN ('viewer', 'editor', 'admin')),
  drives TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  accepted_at INTEGER,
  accepted_by TEXT,
  revoked_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS org_invites_token_hash_uq ON org_invites(token_hash);
CREATE UNIQUE INDEX IF NOT EXISTS org_invites_open_email_uq
  ON org_invites(org_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;
`;

/**
 * Additional API keys per user, on top of the legacy primary key in
 * `users.api_key_hash`. Only the SHA-256 of each key is stored, and the unique
 * index on key_hash keeps authentication to one indexed probe. A revoked key
 * keeps its row (revoked_at set) for audit. No foreign keys, same reasoning as
 * invites: a key row must never block deleting a user. Shared with
 * runMigrations, which adds it to older databases.
 *
 * org_id is NULL for a key the user minted for themselves (it reaches
 * everything the user can). A key an org admin minted for a member carries
 * that org's id: it only reaches /orgs/<org_id>/..., and it is revoked when
 * the member leaves the org, when the minting admin leaves or loses admin
 * there, and when the member runs their own reset-key.
 */
export const USER_API_KEYS_SQL = `
CREATE TABLE IF NOT EXISTS user_api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER,
  created_by_user_id TEXT NOT NULL,
  org_id TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS user_api_keys_key_hash_uq ON user_api_keys(key_hash);
CREATE INDEX IF NOT EXISTS idx_user_api_keys_user ON user_api_keys(user_id);
CREATE INDEX IF NOT EXISTS idx_user_api_keys_org ON user_api_keys(org_id) WHERE org_id IS NOT NULL;
`;

/**
 * Outbound webhooks. `webhook_subscriptions` holds one endpoint per row:
 * drive_id NULL means the hook covers every drive in the org. The signing
 * secret is stored only as AES-256-GCM ciphertext (webhooks/crypto).
 * `webhook_deliveries` is the transactional outbox: comment ops insert one
 * row per (subscription, event) in the same transaction as their `events`
 * rows, and the delivery worker claims due rows through `lease_until`.
 * event_id is the `events.id` and is sent as `webhook-id`, so one event fans
 * out to N hooks under the same id. payload is the exact JSON body, built
 * once at enqueue so every retry sends identical bytes.
 *
 * Unlike most tables here, every timestamp column holds epoch MILLISECONDS:
 * retry scheduling needs sub-second precision. Receivers only ever see ISO
 * strings, so the unit never leaks. Shared with runMigrations, which adds the
 * tables to older databases.
 */
export const WEBHOOKS_SQL = `
CREATE TABLE IF NOT EXISTS webhook_subscriptions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  drive_id TEXT REFERENCES drives(id),
  url TEXT NOT NULL,
  description TEXT,
  event_types TEXT NOT NULL,
  path_prefix TEXT,
  secret_ciphertext TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  disabled_reason TEXT CHECK(disabled_reason IN ('gone', 'failing', 'manual')),
  disabled_at INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  failing_since INTEGER,
  last_success_at INTEGER,
  last_failure_at INTEGER,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_webhook_subs_org ON webhook_subscriptions(org_id, enabled);
CREATE INDEX IF NOT EXISTS idx_webhook_subs_drive ON webhook_subscriptions(drive_id) WHERE drive_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'delivered', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  last_attempt_at INTEGER,
  last_status_code INTEGER,
  last_error TEXT,
  delivered_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(subscription_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
  ON webhook_deliveries(next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_sub ON webhook_deliveries(subscription_id, created_at);
`;

/**
 * Serves the delivery worker's hourly prune (`status != 'pending' AND
 * created_at < now - 30 days`). Shared with runMigrations, which adds it to
 * databases created before it existed.
 */
export const WEBHOOK_DELIVERIES_PRUNE_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_prune ON webhook_deliveries(status, created_at);
`;

/**
 * Storage intents: one row per path a mutating op is about to change in
 * storage. The op writes the row before its storage call and deletes it after
 * the version row and search index are committed. A row that outlives its op
 * (crash, kill, failed request) marks a path whose storage and database may
 * disagree; reconcileStorageIntents (ops/storage-intent.ts) settles it from the
 * object store at boot and on a timer. created_at is epoch milliseconds.
 * Shared with runMigrations, which adds the table to older databases.
 */
export const STORAGE_INTENTS_SQL = `
CREATE TABLE IF NOT EXISTS storage_intents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  path TEXT NOT NULL,
  op TEXT NOT NULL,
  author TEXT NOT NULL,
  message TEXT,
  created_at INTEGER NOT NULL
);
`;

/**
 * Multipart uploads in progress: one row per upload-start, keyed by the
 * storage upload id plus the org, drive and path it was started for, with the
 * user who started it. upload-part-url, upload-finish and upload-abort accept
 * an upload only from that user, at that path. The row goes away when the
 * upload is finished or aborted. created_at is epoch milliseconds.
 * Shared with runMigrations, which adds the table to older databases.
 */
export const MULTIPART_UPLOADS_SQL = `
CREATE TABLE IF NOT EXISTS multipart_uploads (
  org_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  path TEXT NOT NULL,
  upload_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, drive_id, path, upload_id)
);
`;

export const CREATE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  api_key_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_api_key_hash ON users(api_key_hash);

CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  is_personal INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  swarm_url TEXT,
  owner_user_id TEXT
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('viewer', 'editor', 'admin')),
  PRIMARY KEY (org_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_org_members_user ON org_members(user_id);

CREATE TABLE IF NOT EXISTS drives (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drives_org ON drives(org_id);

CREATE TABLE IF NOT EXISTS drive_members (
  drive_id TEXT NOT NULL REFERENCES drives(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK(role IN ('viewer', 'editor', 'admin')),
  PRIMARY KEY (drive_id, user_id)
);

CREATE TABLE IF NOT EXISTS files (
  path TEXT NOT NULL,
  drive_id TEXT NOT NULL REFERENCES drives(id),
  size INTEGER NOT NULL,
  content_type TEXT,
  author TEXT NOT NULL,
  current_version_id TEXT,
  created_at INTEGER NOT NULL,
  modified_at INTEGER NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  ${EMBEDDING_STATUS_COLUMN_SQL},
  image_embedding_status TEXT CHECK(image_embedding_status IN ('pending', 'indexed', 'failed')),
  PRIMARY KEY (path, drive_id)
);

-- Support drive-scoped file listings and prefix scans.
CREATE INDEX IF NOT EXISTS idx_files_drive_path ON files(drive_id, path);

${FILES_LIVE_INDEX_SQL}

CREATE TABLE IF NOT EXISTS file_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  s3_version_id TEXT NOT NULL,
  author TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('write', 'edit', 'append', 'delete', 'revert')),
  message TEXT,
  diff_summary TEXT,
  size INTEGER,
  etag TEXT,
  content_hash TEXT,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS file_versions_path_drive_version_uq
  ON file_versions(path, drive_id, version);

${FILE_VERSIONS_RECENT_INDEX_SQL}

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES comments(id) ON DELETE CASCADE,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  drive_id TEXT NOT NULL REFERENCES drives(id),
  path TEXT NOT NULL,
  line_start INTEGER,
  line_end INTEGER,
  quoted_content TEXT,
  quote_exact TEXT,
  quote_prefix TEXT,
  quote_suffix TEXT,
  file_version_id INTEGER REFERENCES file_versions(id),
  body TEXT NOT NULL,
  author TEXT NOT NULL REFERENCES users(id),
  resolved INTEGER NOT NULL DEFAULT 0,
  resolved_by TEXT,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  is_deleted INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_comments_path ON comments(drive_id, path);
CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments(parent_id);
CREATE INDEX IF NOT EXISTS idx_comments_org ON comments(org_id);

CREATE TABLE IF NOT EXISTS comment_mentions (
  comment_id TEXT NOT NULL REFERENCES comments(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (comment_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_comment_mentions_user ON comment_mentions(user_id);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  type TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  actor TEXT NOT NULL REFERENCES users(id),
  target TEXT,
  status TEXT NOT NULL DEFAULT 'created' CHECK(status IN ('created', 'ack', 'deleted')),
  metadata TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_resource ON events(resource_type, resource_id);
CREATE INDEX IF NOT EXISTS idx_events_actor ON events(actor);
CREATE INDEX IF NOT EXISTS idx_events_notification_inbox
  ON events(org_id, type, target, status, created_at DESC);

-- Public share links (/share/:token). Only the SHA-256 of the token is
-- stored, so a database read cannot be turned back into a working link. There
-- are deliberately no foreign keys: a share must never block deleting a user,
-- drive or org, and a dangling share just resolves to "file unavailable".
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'file',
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  never_expires INTEGER NOT NULL DEFAULT 0,
  max_views INTEGER,
  views INTEGER NOT NULL DEFAULT 0,
  last_viewed_at INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_by TEXT,
  password_hash TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS shares_token_hash_uq ON shares(token_hash);
CREATE INDEX IF NOT EXISTS idx_shares_drive_path ON shares(drive_id, path);

-- What a counted page view of a view-limited share gets to fetch its bytes
-- with. Only the SHA-256 of the grant is stored. Bytes of a view-limited link
-- are never served on the (spent) share token alone.
CREATE TABLE IF NOT EXISTS share_view_grants (
  grant_hash TEXT PRIMARY KEY,
  share_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_share_view_grants_share ON share_view_grants(share_id);
CREATE INDEX IF NOT EXISTS idx_share_view_grants_expiry ON share_view_grants(expires_at);

-- Per-user favorites (stars). Keyed by (user, drive, path), so one user's
-- stars never show up for another. kind is what the path named when it was
-- starred. No foreign keys, same reasoning as shares: a star must never block
-- deleting a user or drive. rm and mv keep rows in step with the files they
-- name (see ops/favorite.ts).
CREATE TABLE IF NOT EXISTS favorites (
  user_id TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('file', 'directory')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, drive_id, path)
);

-- rm and mv find every user's star on a path through this.
CREATE INDEX IF NOT EXISTS idx_favorites_drive_path ON favorites(drive_id, path);

${ORG_INVITES_SQL}

${USER_API_KEYS_SQL}

${WEBHOOKS_SQL}

${WEBHOOK_DELIVERIES_PRUNE_INDEX_SQL}

${STORAGE_INTENTS_SQL}

${MULTIPART_UPLOADS_SQL}

CREATE TABLE IF NOT EXISTS content_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_path TEXT NOT NULL,
  drive_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  content TEXT NOT NULL,
  char_offset INTEGER NOT NULL,
  token_count INTEGER NOT NULL,
  page INTEGER,
  kind TEXT NOT NULL DEFAULT 'text'
);

-- Every write, rm, mv and the embedding job look chunks up by (drive, path).
-- Without this index each of those is a full scan of a table that holds a
-- copy of every indexed file.
CREATE INDEX IF NOT EXISTS idx_content_chunks_drive_path
  ON content_chunks(drive_id, file_path);

-- Content table behind the files_fts external-content index. FTS5 cannot use
-- an equality constraint on a column (only MATCH and rowid), so keying the
-- text here with a unique (drive_id, path) index is what makes delete and
-- upsert O(log n) instead of a scan of the whole index.
CREATE TABLE IF NOT EXISTS files_fts_docs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  drive_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS files_fts_docs_drive_path_uq
  ON files_fts_docs(drive_id, path);

-- Small key/value store for internal bookkeeping (e.g. migration cursors).
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** sqlite-vec vector index for semantic search (768 dimensions). */
export const VEC_TABLE_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS chunk_vectors USING vec0(
  chunk_id INTEGER PRIMARY KEY,
  embedding float[768]
);
`;

/**
 * FTS5 full-text index as an external-content table over files_fts_docs.
 *
 * The triggers keep the index in sync with the content table, so callers only
 * ever touch files_fts_docs. The 'delete' command needs the old column values
 * to remove the right tokens; the triggers are the one place that always has
 * them.
 *
 * Not applied while a pre-0.13.1 internal-content files_fts table still holds
 * the name: see fts-migration.ts.
 */
export const FTS_SCHEMA_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
  path, content, drive_id UNINDEXED,
  content='files_fts_docs', content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS files_fts_docs_ai AFTER INSERT ON files_fts_docs BEGIN
  INSERT INTO files_fts(rowid, path, content, drive_id)
    VALUES (new.id, new.path, new.content, new.drive_id);
END;

CREATE TRIGGER IF NOT EXISTS files_fts_docs_ad AFTER DELETE ON files_fts_docs BEGIN
  INSERT INTO files_fts(files_fts, rowid, path, content, drive_id)
    VALUES ('delete', old.id, old.path, old.content, old.drive_id);
END;

CREATE TRIGGER IF NOT EXISTS files_fts_docs_au AFTER UPDATE ON files_fts_docs BEGIN
  INSERT INTO files_fts(files_fts, rowid, path, content, drive_id)
    VALUES ('delete', old.id, old.path, old.content, old.drive_id);
  INSERT INTO files_fts(rowid, path, content, drive_id)
    VALUES (new.id, new.path, new.content, new.drive_id);
END;
`;

/** Every virtual-table object, for fresh databases and tests. */
export const VIRTUAL_TABLE_SQL = VEC_TABLE_SQL + FTS_SCHEMA_SQL;
