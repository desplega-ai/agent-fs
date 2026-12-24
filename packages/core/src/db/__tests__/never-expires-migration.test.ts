import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteDatabase } from "@/storage-sqlite";
import { CREATE_TABLES_SQL } from "@/storage-sqlite/raw.js";
import { runMigrations } from "@/storage-sqlite/migrate.js";
import { findShareByToken, generateShareToken, hashShareToken } from "../../ops/share.js";

test("an existing DB without shares.never_expires gets the column, and old rows keep their expiry", async () => {
  const raw = new Database(":memory:");
  try {
    const oldSql = CREATE_TABLES_SQL.replace("  never_expires INTEGER NOT NULL DEFAULT 0,\n", "");
    expect(oldSql).not.toContain("never_expires");
    raw.exec(oldSql);
    const token = generateShareToken();
    raw
      .prepare(
        "INSERT INTO shares (id, org_id, drive_id, path, kind, token_hash, expires_at, max_views, views, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
      )
      .run("old", "o", "d", "/a.md", "file", hashShareToken(token), 4_102_444_800, null, 0, "u", 1_700_000_000);

    runMigrations(raw);
    runMigrations(raw);

    const col = (raw.prepare("PRAGMA table_info(shares)").all() as Array<{ name: string; notnull: number; dflt_value: string }>)
      .find((c) => c.name === "never_expires");
    expect(col).toMatchObject({ notnull: 1, dflt_value: "0" });
    const db = new SqliteDatabase(raw, ":memory:");
    const share = (await findShareByToken(db, token))!;
    expect(share.neverExpires).toBe(false);
    expect(share.expiresAt.getTime()).toBe(4_102_444_800_000);
  } finally {
    raw.close();
  }
});
