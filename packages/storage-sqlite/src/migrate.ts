import { Database } from "bun:sqlite";
import {
  FILES_EMBEDDING_QUEUE_INDEXES_SQL,
  FILES_LIVE_INDEX_SQL,
  FILE_VERSIONS_RECENT_INDEX_SQL,
  ORG_INVITES_SQL,
  USER_API_KEYS_SQL,
  WEBHOOK_DELIVERIES_PRUNE_INDEX_SQL,
  WEBHOOKS_SQL,
  STORAGE_INTENTS_SQL,
  MULTIPART_UPLOADS_SQL,
} from "./raw.js";

/**
 * Idempotent, additive migrations for existing databases.
 *
 * Each migration:
 *   - Checks whether the change is already applied (no-op if so).
 *   - Applies the change without touching existing data.
 *
 * Runs every time `createDatabase()` is called, so it's safe across
 * daemon restarts and fresh installs. Never destructive.
 */
export function runMigrations(sqlite: Database): void {
  const userCols = sqlite.prepare("PRAGMA table_info(users)").all() as Array<{ name: string }>;
  if (!userCols.some((c) => c.name === "display_name")) {
    sqlite.exec("ALTER TABLE users ADD COLUMN display_name TEXT");
  }

  // Migration 1: authenticate with an indexed API key hash.
  // Fresh databases create this in CREATE_TABLES_SQL. The index is not UNIQUE
  // on purpose: a duplicate hash in an old database must never stop boot.
  sqlite.exec(
    "CREATE INDEX IF NOT EXISTS idx_users_api_key_hash ON users(api_key_hash)"
  );

  // Migration 2: add file_versions.content_hash column (Phase 1 of FUSE mount).
  //
  // CREATE_TABLES_SQL already declares `content_hash TEXT` on fresh DBs, so
  // this only fires for DBs created before the column existed.
  const cols = sqlite
    .prepare("PRAGMA table_info(file_versions)")
    .all() as Array<{ name: string }>;
  const hasContentHash = cols.some((c) => c.name === "content_hash");
  if (!hasContentHash) {
    sqlite.exec("ALTER TABLE file_versions ADD COLUMN content_hash TEXT");
  }

  // Migration 3: add UNIQUE(path, drive_id, version) on file_versions.
  //
  // CREATE_TABLES_SQL already creates this for fresh DBs (via the same
  // statement), so this is the same statement re-run for safety.
  sqlite.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS file_versions_path_drive_version_uq " +
      "ON file_versions(path, drive_id, version)"
  );

  // Migration 3b: add the comment text-quote anchor columns. All nullable, so
  // existing rows keep resolving through line_start/line_end + quoted_content.
  const commentCols = sqlite
    .prepare("PRAGMA table_info(comments)")
    .all() as Array<{ name: string }>;
  for (const col of ["quote_exact", "quote_prefix", "quote_suffix"]) {
    if (!commentCols.some((c) => c.name === col)) {
      sqlite.exec(`ALTER TABLE comments ADD COLUMN ${col} TEXT`);
    }
  }

  // Migration 3c: add shares.kind ('file' | 'site'). The default makes every
  // existing row a file share, which is what they all are.
  const shareCols = sqlite
    .prepare("PRAGMA table_info(shares)")
    .all() as Array<{ name: string }>;
  if (!shareCols.some((c) => c.name === "kind")) {
    sqlite.exec("ALTER TABLE shares ADD COLUMN kind TEXT NOT NULL DEFAULT 'file'");
  }
  // Migration 3c2: add shares.never_expires. The default keeps every existing
  // link's finite expiry.
  if (!shareCols.some((c) => c.name === "never_expires")) {
    sqlite.exec("ALTER TABLE shares ADD COLUMN never_expires INTEGER NOT NULL DEFAULT 0");
  }
  // Migration 3c3: add shares.revoked_by. Links revoked before it existed keep
  // a null revoker; nobody recorded who revoked them.
  if (!shareCols.some((c) => c.name === "revoked_by")) {
    sqlite.exec("ALTER TABLE shares ADD COLUMN revoked_by TEXT");
  }
  // Migration 3c4: add shares.password_hash. Existing links stay unprotected.
  if (!shareCols.some((c) => c.name === "password_hash")) {
    sqlite.exec("ALTER TABLE shares ADD COLUMN password_hash TEXT");
  }

  // Migration 3d: add content_chunks.page for PDF text chunks.
  const chunkCols = sqlite
    .prepare("PRAGMA table_info(content_chunks)")
    .all() as Array<{ name: string }>;
  if (!chunkCols.some((c) => c.name === "page")) {
    sqlite.exec("ALTER TABLE content_chunks ADD COLUMN page INTEGER");
  }
  if (!chunkCols.some((c) => c.name === "kind")) {
    sqlite.exec("ALTER TABLE content_chunks ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'");
  }
  const fileCols = sqlite.prepare("PRAGMA table_info(files)").all() as Array<{ name: string }>;
  if (!fileCols.some((c) => c.name === "image_embedding_status")) {
    sqlite.exec("ALTER TABLE files ADD COLUMN image_embedding_status TEXT CHECK(image_embedding_status IN ('pending', 'indexed', 'failed'))");
  }

  // Migration 3e: pending org invites (accept links for emails without an
  // account). Same statements as CREATE_TABLES_SQL, all IF NOT EXISTS.
  sqlite.exec(ORG_INVITES_SQL);

  // Migration 3f: additional API keys per user. Same statements as
  // CREATE_TABLES_SQL, all IF NOT EXISTS. users.api_key_hash stays the
  // primary key, so no data moves.
  sqlite.exec(USER_API_KEYS_SQL);

  // Migration 3g: outbound webhooks (subscriptions + delivery outbox). Same
  // statements as CREATE_TABLES_SQL, all IF NOT EXISTS.
  sqlite.exec(WEBHOOKS_SQL);

  // Migration 3l: storage intents, the crash-recovery journal for mutating
  // ops. Same statement as CREATE_TABLES_SQL, IF NOT EXISTS.
  sqlite.exec(STORAGE_INTENTS_SQL);

  // Migration 3m: multipart uploads in progress and who started each one.
  // Same statement as CREATE_TABLES_SQL, IF NOT EXISTS.
  sqlite.exec(MULTIPART_UPLOADS_SQL);

  // Migration 3h: index for the hourly delivery-log prune (status,
  // created_at). IF NOT EXISTS, so it is a no-op once present.
  sqlite.exec(WEBHOOK_DELIVERIES_PRUNE_INDEX_SQL);

  // Migration 3i: webhook_subscriptions.path_prefix (file.changed filter).
  // CREATE_TABLES_SQL declares it on fresh DBs; NULL keeps every existing
  // hook unfiltered.
  const webhookSubCols = sqlite
    .prepare("PRAGMA table_info(webhook_subscriptions)")
    .all() as Array<{ name: string }>;
  if (!webhookSubCols.some((c) => c.name === "path_prefix")) {
    sqlite.exec("ALTER TABLE webhook_subscriptions ADD COLUMN path_prefix TEXT");
  }

  // Migration 3j: add orgs.swarm_url, the agent-swarm dashboard the live UI
  // offers for sign-in ("Continue with <swarm>"). Nullable, so no backfill.
  const orgCols = sqlite.prepare("PRAGMA table_info(orgs)").all() as Array<{ name: string }>;
  if (!orgCols.some((c) => c.name === "swarm_url")) {
    sqlite.exec("ALTER TABLE orgs ADD COLUMN swarm_url TEXT");
  }

  // Migration 3k: add orgs.owner_user_id, the user a personal org belongs to.
  // A personal org can hold other members, so membership alone does not say
  // whose it is. Backfill: createOrg inserts the creator's membership in the
  // same call that creates the org, so the org's first membership row is its
  // owner. Idempotent: only personal orgs still missing an owner are touched.
  if (!orgCols.some((c) => c.name === "owner_user_id")) {
    sqlite.exec("ALTER TABLE orgs ADD COLUMN owner_user_id TEXT");
  }
  sqlite.exec(
    "UPDATE orgs SET owner_user_id = (" +
      "SELECT om.user_id FROM org_members om WHERE om.org_id = orgs.id ORDER BY om.rowid LIMIT 1" +
      ") WHERE is_personal = 1 AND owner_user_id IS NULL"
  );
  sqlite.exec(
    "CREATE INDEX IF NOT EXISTS idx_orgs_owner_user_id ON orgs(owner_user_id) WHERE owner_user_id IS NOT NULL"
  );

  // Migration 4: backfill explicit drive memberships (multi-tenant RBAC).
  //
  // Drive visibility is strict explicit membership: drives with zero
  // `drive_members` rows are visible to no one. Older DBs may contain
  // zero-member drives that used to be treated as "public" within the org.
  // Grant every org admin an explicit 'admin' membership on those drives so
  // they stay reachable; org admins can then share them explicitly.
  //
  // Idempotent: only matches drives that still have zero member rows, and
  // INSERT OR IGNORE tolerates the (drive_id, user_id) primary key.
  // Runs at every start: EXCEPT merges two indexes instead of probing per drive.
  sqlite.exec(
    "INSERT OR IGNORE INTO drive_members (drive_id, user_id, role) " +
      "SELECT d.id, om.user_id, 'admin' " +
      "FROM drives d " +
      "JOIN org_members om ON om.org_id = d.org_id AND om.role = 'admin' " +
      "WHERE d.id IN (SELECT id FROM drives EXCEPT SELECT drive_id FROM drive_members)"
  );

  // Migration 5: bound live-file summaries and recent activity reads.
  sqlite.exec(FILES_LIVE_INDEX_SQL);
  sqlite.exec(FILE_VERSIONS_RECENT_INDEX_SQL);

  // Migration 6: find the files that wait for embedding without a scan of `files` on every boot.
  sqlite.exec(FILES_EMBEDDING_QUEUE_INDEXES_SQL);
}
