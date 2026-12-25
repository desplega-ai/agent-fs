/**
 * Runs the unit tests that need a database a second time, on Postgres:
 *
 *   AGENT_FS_TEST_POSTGRES_URL=postgres://postgres@127.0.0.1:5432/postgres bun run test:postgres
 *
 * Every test gets a database of its own and drops it, so give it a throwaway
 * server whose user may create databases and the `vector` extension.
 */
import { join } from "node:path";
import { Glob } from "bun";

const ROOT = join(import.meta.dir, "..");

/** These test SQLite itself, or reach into its handle: files, plans, migrations, workers, triggers. */
const SQLITE_ONLY = [
  "packages/core/src/__manual_tests__/",
  "packages/core/src/db/__tests__/db.test.ts",
  "packages/core/src/db/__tests__/fts-migration.test.ts",
  "packages/core/src/db/__tests__/path-normalization-migration.test.ts",
  "packages/core/src/db/__tests__/statement-reuse.test.ts",
  "packages/core/src/db/__tests__/webhooks-migration.test.ts",
  "packages/core/src/ops/__tests__/comment-events.test.ts",
  "packages/core/src/ops/__tests__/comment-webhooks.test.ts",
  "packages/core/src/ops/__tests__/favorite.test.ts",
  "packages/core/src/ops/__tests__/file-webhooks.test.ts",
  "packages/core/src/ops/__tests__/find.test.ts",
  "packages/core/src/ops/__tests__/grep-worker-read.test.ts",
  "packages/core/src/ops/__tests__/ls-metadata.test.ts",
  "packages/core/src/ops/__tests__/path-kind.test.ts",
  "packages/core/src/ops/__tests__/path-normalization.test.ts",
  "packages/core/src/ops/__tests__/recent-index.test.ts",
  "packages/core/src/ops/__tests__/tree-depth.test.ts",
  "packages/core/src/ops/__tests__/tree-walk.test.ts",
  "packages/core/src/ops/__tests__/versioning-events.test.ts",
  "packages/core/src/search/__tests__/fts-ranked-snippets.test.ts",
  "packages/server/src/__tests__/drive-file-summary.test.ts",
  "packages/server/src/__tests__/startup-migrations.test.ts",
];

/** These assert times in milliseconds that a network round trip per statement does not meet. */
const TIMERS = [
  "packages/server/src/__tests__/answer-within.test.ts",
  "packages/core/src/ops/__tests__/answer-within.test.ts",
  "packages/core/src/ops/__tests__/tree-siblings.test.ts",
  "packages/core/src/ops/__tests__/sql-limits.test.ts",
  "packages/core/src/storage/__tests__/deadline.test.ts",
];

if (!process.env.AGENT_FS_TEST_POSTGRES_URL) {
  console.error("Set AGENT_FS_TEST_POSTGRES_URL to a throwaway Postgres server");
  process.exit(2);
}

const files: string[] = [];
for (const file of new Glob("packages/{core,server,storage-postgres}/src/**/*.test.ts").scanSync(ROOT)) {
  if ([...SQLITE_ONLY, ...TIMERS].some((skipped) => file.startsWith(skipped))) continue;
  if (/\b(createTest(Context|Db)|postgresTestDatabases)\(/.test(await Bun.file(join(ROOT, file)).text())) files.push(`./${file}`);
}
console.log(`${files.length} test files on Postgres`);

// --parallel also isolates the files from each other, which they need: each one drops its databases.
const run = Bun.spawnSync(["bun", "test", "--parallel", "--timeout=20000", ...process.argv.slice(2), ...files.sort()], {
  cwd: ROOT,
  stdio: ["inherit", "inherit", "inherit"],
});
process.exit(run.exitCode);
