import { arrayLiteral, schemaDifferences, type CopySource, type SqlParam, type StorageDatabase } from "@/storage";
import { replaceNul } from "./client.js";
import { documentParts } from "./fts-index.js";
import { POSTGRES_ONLY_TABLES, SEARCH_INDEXES } from "./schema.js";
import { BATCH_ROWS, batches, vectorText } from "./search.js";

export interface TableCopy {
  table: string;
  rows: number;
  /** Sum of the row hashes: equal contents give an equal sum in any order. */
  checksum: string;
}

interface Column {
  name: string;
  type: string;
  identity: boolean;
}

/**
 * Copies every row of `source` into an empty database, then reads each table
 * back and compares count and checksum. One transaction does it all, so a
 * failure or a difference leaves the target as empty as it was.
 */
export async function copyToPostgres(
  source: CopySource,
  target: StorageDatabase,
  onTable: (copied: TableCopy & { replacedText: number }) => void
): Promise<void> {
  await target.transaction(async (tx) => {
    const query = async <T extends unknown[]>(sql: string, params: SqlParam[] = []) =>
      (await tx.client.execute(sql, params, "rows")).rows as T[];
    await query("SET LOCAL statement_timeout = 0");
    // The vector index build is much faster when the whole graph fits, so a larger setting stays.
    await query("SELECT set_config('maintenance_work_mem', '256MB', true) WHERE pg_size_bytes(current_setting('maintenance_work_mem')) < 256 * 1024 * 1024");
    // A parallel build of the vector index needs all of that in /dev/shm, and a container has 64 MB there.
    await query("SET LOCAL max_parallel_maintenance_workers = 0");

    const tables = await targetTables(query);
    checkSource(source, tables);
    for (const table of tables.keys()) {
      if ((await query(`SELECT 1 FROM ${table} LIMIT 1`)).length > 0) {
        throw new Error(`The Postgres database is not empty: ${table} has rows. Copy into a new database`);
      }
    }

    for (const index of Object.keys(SEARCH_INDEXES)) await query(`DROP INDEX ${index}`);
    for (const [table, columns] of tables) {
      const names = columns.map((column) => column.name);
      const from = new Tally();
      let replacedText = 0;
      for (const batch of batches(source.rows(table, names))) {
        for (const row of batch) {
          row.forEach((value, i) => {
            if (typeof value !== "string" || !value.includes("\0")) return;
            row[i] = replaceNul(value);
            replacedText++;
          });
          from.add(row);
        }
        await insert(query, table, columns, batch);
        if (table === "files_fts_docs") await insertParts(query, names, batch);
      }

      const to = await readBack(query, table, columns);
      if (from.toString() !== to.toString()) {
        throw new Error(`${table} differs after the copy: source ${from}, target ${to}. Nothing was kept`);
      }
      for (const { name } of columns.filter((column) => column.identity)) {
        const lastId = name === "id" ? source.lastId(table) : 0;
        await query(`SELECT setval(pg_get_serial_sequence($1, $2), n, true)
          FROM (SELECT greatest(max(${name}), $3::bigint) AS n FROM ${table}) last WHERE n > 0`, [table, name, lastId]);
      }
      onTable({ table, rows: from.rows, checksum: from.checksum, replacedText });
    }
    for (const statement of Object.values(SEARCH_INDEXES)) await query(statement);
    await query("ANALYZE");
    // SERIALIZABLE would make Postgres keep the predicate locks of every other database on the server until
    // the copy ends, and their writes fail when that table is full. The server lock keeps other writers out.
  }, { snapshot: true });
}

type RunQuery = <T extends unknown[]>(sql: string, params?: SqlParam[]) => Promise<T[]>;

/** Parents first, so that foreign keys hold at every step. */
async function targetTables(query: RunQuery): Promise<Map<string, Column[]>> {
  const rows = await query<[string, string, string, string]>(`
    SELECT table_name, column_name, udt_name, is_identity FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name <> ALL($1::text[])
    ORDER BY table_name, ordinal_position`, [arrayLiteral(POSTGRES_ONLY_TABLES)]);
  const references = await query<[string, string]>(`
    SELECT conrelid::regclass::text, confrelid::regclass::text FROM pg_constraint
    WHERE contype = 'f' AND connamespace = current_schema()::regnamespace AND conrelid <> confrelid`);
  const ordered = new Map<string, Column[]>();
  const visit = (table: string) => {
    if (ordered.has(table)) return;
    for (const [child, parent] of references) if (child === table) visit(parent);
    const columns = rows.filter((row) => row[0] === table);
    ordered.set(table, columns.map(([, name, type, identity]) => ({ name, type, identity: identity === "YES" })));
  };
  for (const [table] of rows) visit(table);
  return ordered;
}

function checkSource(source: CopySource, tables: Map<string, Column[]>): void {
  const problems = schemaDifferences(source.tables, new Map([...tables].map(([table, columns]) => [table, columns.map(({ name }) => name)])));
  if (problems.length > 0) {
    throw new Error(`The source has another schema than this release: ${problems.join(", ")}. Start the daemon on it once with this release, stop it, then copy again`);
  }
}

async function insert(query: RunQuery, table: string, columns: Column[], rows: unknown[][]): Promise<void> {
  // One array per column: the statement stays the same for every batch size.
  const arrays = columns.map((_, i) =>
    arrayLiteral(rows.map((row) => (row[i] instanceof Float32Array ? vectorText(row[i]) : (row[i] as string | number | null))))
  );
  const names = columns.map(({ name }) => name).join(", ");
  await query(
    `INSERT INTO ${table} (${names}) SELECT * FROM unnest(${columns.map(({ type }, i) => `$${i + 1}::${type}[]`).join(", ")})`,
    arrays
  );
}

const PART_COLUMNS = [["doc_id", "int8"], ["part", "int4"], ["char_start", "int8"], ["char_length", "int8"], ["tsv", "tsvector"]];
const TEXT_COLUMNS = [["doc_id", "int8"], ["part", "int4"], ["content", "text"]];

async function insertParts(query: RunQuery, columns: string[], docs: unknown[][]): Promise<void> {
  const field = (row: unknown[], name: string) => row[columns.indexOf(name)];
  const insertAll = async (table: string, types: string[][], rows: unknown[][]) => {
    const to = types.map(([name, type]) => ({ name, type, identity: false }));
    for (const batch of batches(rows)) await insert(query, table, to, batch);
  };
  for (const doc of docs) {
    const id = field(doc, "id");
    const parts = documentParts(field(doc, "drive_id") as string, field(doc, "content") as string);
    await insertAll("files_fts_parts", PART_COLUMNS, parts.map(({ charStart, charLength, tsv }, i) => [id, i, charStart, charLength, tsv]));
    await insertAll("files_fts_texts", TEXT_COLUMNS, parts.flatMap(({ text }, i) => (text === null ? [] : [[id, i, text]])));
  }
}

async function readBack(query: RunQuery, table: string, columns: Column[]): Promise<Tally> {
  const tally = new Tally();
  const select = columns.map(({ name, type }) => (type === "vector" ? `${name}::text` : name)).join(", ");
  await query(`DECLARE copied NO SCROLL CURSOR FOR SELECT ${select} FROM ${table}`);
  for (;;) {
    const rows = await query(`FETCH ${BATCH_ROWS} FROM copied`);
    if (rows.length === 0) break;
    for (const row of rows) {
      tally.add(row.map((value, i) => (columns[i].type === "vector" ? new Float32Array(JSON.parse(value as string)) : value)));
    }
  }
  await query("CLOSE copied");
  return tally;
}

class Tally {
  rows = 0;
  private sum = 0n;

  add(row: unknown[]): void {
    const text = JSON.stringify(row.map((value) =>
      value instanceof Float32Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") : value
    ));
    this.rows++;
    this.sum = BigInt.asUintN(64, this.sum + BigInt(Bun.hash(text)));
  }

  get checksum(): string {
    return this.sum.toString(16).padStart(16, "0");
  }

  toString(): string {
    return `${this.rows} rows, checksum ${this.checksum}`;
  }
}
