import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { CREATE_TABLES_SQL } from "@/storage-sqlite/raw.js";
import { runMigrations } from "@/storage-sqlite/migrate.js";

test("an existing DB without shares.password_hash gets the column, and old links stay unprotected", () => {
  const raw = new Database(":memory:");
  try {
    const oldSql = CREATE_TABLES_SQL.replace("  revoked_by TEXT,\n  password_hash TEXT\n", "  revoked_by TEXT\n");
    expect(oldSql).not.toContain("password_hash");
    raw.exec(oldSql);
    raw
      .prepare(
        "INSERT INTO shares (id, org_id, drive_id, path, token_hash, expires_at, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)"
      )
      .run("old", "o", "d", "/a.md", "h", 4_102_444_800, "u", 1_700_000_000);

    runMigrations(raw);
    runMigrations(raw);

    const col = (raw.prepare("PRAGMA table_info(shares)").all() as Array<{ name: string; notnull: number }>)
      .find((c) => c.name === "password_hash");
    expect(col).toMatchObject({ notnull: 0 });
    expect(raw.prepare("SELECT password_hash FROM shares WHERE id = 'old'").get()).toEqual({ password_hash: null });
  } finally {
    raw.close();
  }
});
