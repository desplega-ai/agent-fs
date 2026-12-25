import { existsSync, statSync } from "node:fs";
import { Command } from "commander";
import { getDatabaseUrl, getDbPath } from "@/core/config.js";
import type { Check } from "@/storage-postgres";
import { formatSize } from "../formatters.js";

export function dbCommands() {
  const cmd = new Command("db").description("Database maintenance");

  cmd
    .command("check")
    .description("Check that `db copy` and the server can use the Postgres database that AGENT_FS_DATABASE_URL names. Changes nothing, and the server can keep running")
    .option("--from <file>", "SQLite database file (default: this machine's)")
    .action(async (opts: { from?: string }) => {
      try {
        process.exit((await check(opts.from)) ? 0 : 1);
      } catch (err) {
        console.error(`Error: ${(err as Error).message}`);
        process.exit(1);
      }
    });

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

function targetUrl(): string {
  const url = getDatabaseUrl();
  if (!url) throw new Error("Set AGENT_FS_DATABASE_URL to the Postgres database to copy into");
  return url;
}

/** Prints one line for each requirement. False when one of them failed. */
async function check(from = getDbPath()): Promise<boolean> {
  const url = targetUrl();
  const [{ schemaDifferences }, { currentCopyTables, openCopySource }, { checkPostgres }] = await Promise.all([
    import("@/storage"),
    import("@/storage-sqlite"),
    import("@/storage-postgres"),
  ]);
  const tables = currentCopyTables();
  const source = (): Check => {
    const name = "SQLite file";
    const upgrade = "Start the daemon on it once with this release";
    try {
      const file = openCopySource(from);
      file.close();
      const wal = `${from}-wal`;
      const size = formatSize(statSync(from).size + (existsSync(wal) ? statSync(wal).size : 0));
      const differences = schemaDifferences(file.tables, tables);
      if (differences.length === 0) return { status: "pass", name, detail: `${from}, ${size}, has the schema of this release` };
      return { status: "fail", name, detail: `${from}, ${size}, has another schema than this release: ${differences.join(", ")}`, fix: upgrade };
    } catch (err) {
      return { status: "fail", name, detail: (err as Error).message, fix: existsSync(from) ? upgrade : "Name the file with --from" };
    }
  };

  const checks = [source(), ...(await checkPostgres(url, tables.keys()))];
  for (const { status, name, detail, fix } of checks) {
    console.log(`${status}  ${name.padEnd(17)} ${detail}`);
    if (fix) console.log(`      ${"".padEnd(17)} Fix: ${fix}`);
  }
  const failed = checks.filter(({ status }) => status === "fail").length;
  console.log(failed === 0 ? "\nReady for agent-fs db copy." : `\n${failed} of ${checks.length} checks failed.`);
  return failed === 0;
}

async function copy(from = getDbPath()): Promise<void> {
  const url = targetUrl();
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
