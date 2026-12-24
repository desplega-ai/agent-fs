import { Command } from "commander";
import { getDatabaseUrl, getDbPath } from "@/core/config.js";

export function dbCommands() {
  const cmd = new Command("db").description("Database maintenance");

  cmd
    .command("copy")
    .description("Copy a SQLite database into the empty Postgres database that AGENT_FS_DATABASE_URL names")
    .option("--from <file>", "SQLite database file (default: this machine's)")
    .action(async (opts: { from?: string }) => {
      try {
        await copy(opts.from);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(1);
      }
      process.exit(0);
    });

  return cmd;
}

async function copy(from = getDbPath()): Promise<void> {
  const url = getDatabaseUrl();
  if (!url) throw new Error("Set AGENT_FS_DATABASE_URL to the Postgres database to copy into");
  const [{ daemonStatus }, { openCopySource }, { copyToPostgres, holdServerLock, openPostgresDatabase }] = await Promise.all([
    import("@/server/daemon.js"),
    import("@/storage-sqlite"),
    import("@/storage-postgres"),
  ]);
  if (from === getDbPath() && daemonStatus().running) {
    throw new Error("Stop the daemon first (agent-fs daemon stop). Writes it accepts during the copy would be lost");
  }

  const source = openCopySource(from);
  // No server may write to the target meanwhile.
  await holdServerLock(url, () => process.exit(1), 0);
  let total = 0;
  await copyToPostgres(source, await openPostgresDatabase(url), ({ table, rows, checksum, replacedText }) => {
    total += rows;
    const note = replacedText > 0 ? `  (${replacedText} values had NUL characters, now U+FFFD)` : "";
    console.log(`${table.padEnd(22)} ${String(rows).padStart(9)} rows  ${checksum}${note}`);
  });
  source.close();
  console.log(`Copied ${total} rows. Every table has the same count and checksum on both sides.`);
}
