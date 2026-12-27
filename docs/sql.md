# SQL Queries

Run SQL on data files in your drive, without downloading them: CSV, Parquet, Excel, JSON, SQLite and more. The server runs the query with [DuckDB](https://duckdb.org/docs/stable/sql/introduction).

```bash
agent-fs sql "SELECT product, sum(amount) AS total
  FROM '/finance/2026.csv' GROUP BY product ORDER BY total DESC"
```

```text
product    total
---------  -----
Team plan  3300
Solo plan  300

2 rows in 13ms
```

A query never changes your files, so the [viewer role](./concepts.md#roles-viewer-editor-and-admin) is enough.

## Supported formats

| Format | File names | Good to know |
|---|---|---|
| CSV | `.csv`, `.csv.gz` | DuckDB finds the delimiter, the header and the types |
| TSV | `.tsv`, `.tab`, `.tsv.gz` | Tabs between the columns |
| Parquet | `.parquet` | |
| Excel | `.xlsx` | Only the first sheet |
| JSON | `.json`, `.json.gz` | One object of up to 16 MB, or a list of objects |
| NDJSON | `.ndjson`, `.jsonl`, also with `.gz` | One object on each line |
| SQLite | `.db`, `.sqlite`, `.sqlite3` | Needs a [table name](#2-named-table-bindings) |
| DuckDB | `.duckdb` | Needs a table name. Only tables in the schema `main` |

These limits apply to one query. The person who runs the server [can change all of them](#sandboxing--limits), except the rows:

| What | Default limit |
|---|---|
| One file | 256 MB |
| All files together | 512 MB |
| Memory, with the loaded files | 512 MB |
| Time | 30 seconds |
| Rows in the result | 1000. You can ask for up to 10000 |

The server loads whole files into memory. A compressed file, such as Parquet, can reach the memory limit before the size limit.

## Referencing documents

Write the path of a file in the query, or give the file a table name.

### 1. Path literals (file formats)

Put the path in quotes after `FROM` or `JOIN`:

```bash
agent-fs sql "SELECT s.region, t.tag
  FROM '/finance/2026.csv' s JOIN '/data/tags.parquet' t USING (id)"
```

Paths work only in these two places. After a comma, as in `FROM '/a.csv', '/b.csv'`, the second path fails: use `JOIN` or `CROSS JOIN`. In other places, such as `WHERE file = 'report.csv'`, quoted text is normal text.

### 2. Named table bindings

`-t name=path` gives a file a table name. Repeat it for each file:

```bash
agent-fs sql "SELECT s.region, t.tag FROM sales s JOIN tags t USING (id)" \
  -t sales=/finance/2026.csv -t tags=/data/tags.parquet
```

A SQLite or DuckDB database always needs a name. The name becomes the prefix of its tables:

```bash
agent-fs sql "SELECT u.email, sum(o.total) AS total
  FROM app.users u JOIN app.orders o ON o.user_id = u.id
  GROUP BY u.email ORDER BY total DESC" \
  -t app=/backups/app.db
```

```text
email            total
---------------  -----
ben@example.com  99
ana@example.com  32.5

2 rows in 43ms
```

To see the tables and columns of a database, run `agent-fs sql "SHOW ALL TABLES" -t app=/backups/app.db`.

### Folder reads (globs)

A pattern reads all matching files as one table:

```bash
agent-fs sql "SELECT * FROM '/lake/tasks/*.csv'"
```

```text
id  status  minutes  agent
--  ------  -------  ------
1   done    12       NULL
2   done    7        NULL
3   failed  31       writer

3 rows in 9ms
```

- `*` matches inside one folder, and `?` matches one character. `**` also matches subfolders, as in `'/lake/**/*.csv'`.
- Columns go together by name. If a file does not have a column, its rows have `NULL` there.
- All matches must have the same format, so put the extension in the pattern.
- A pattern can match up to 200 files. It cannot read SQLite and DuckDB files.
- Many CSV, TSV, JSON or NDJSON files can give `Out of Memory Error` on a server with 8 or more CPU cores, even if each file is small. Then set `AGENT_FS_SQL_MEMORY_LIMIT` there to at least 100 MB for each core, such as `1GB` for 10 cores.

Over MCP and HTTP, `includeFilename` adds a column `filename` with the path of the file that each row came from:

```json tab="MCP"
{
  "name": "sql",
  "arguments": {
    "query": "SELECT filename, count(*) AS n FROM tasks GROUP BY filename",
    "tables": {
      "tasks": { "path": "/lake/tasks/*.csv", "includeFilename": true }
    }
  }
}
```

```bash tab="HTTP"
curl "$AGENT_FS_API_URL/orgs/$ORG_ID/ops" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "op": "sql",
    "query": "SELECT filename, count(*) AS n FROM tasks GROUP BY filename",
    "tables": {
      "tasks": { "path": "/lake/tasks/*.csv", "includeFilename": true }
    }
  }'
```

### Making any document SQL-able (format override)

If the file name does not show the format, add it after a colon:

```bash
agent-fs sql "SELECT sum(a) AS total FROM logs" -t logs=/raw/data.txt:csv
```

You can write `csv`, `tsv`, `parquet`, `xlsx`, `json`, `ndjson`, `sqlite` or `duckdb`. Over MCP and HTTP, use `{ "path": "/raw/data.txt", "format": "csv" }`.

## CLI usage

| Option | What it does |
|---|---|
| `-t name=path[:format]` | Gives a file a table name. You can repeat it |
| `--max-rows <n>` | Returns up to `n` rows, from 1 to 10000 |
| `--json` | Prints the full result as JSON |

If there were more rows, the last line of the output says `truncated`.

A query can also come from a file or a pipe:

```bash
agent-fs sql < report.sql
echo "SELECT count(*) AS n FROM '/data/events.ndjson'" | agent-fs sql
```

You can run several statements, with `;` between them. You get the result of the last one:

```bash
agent-fs sql "CREATE TABLE big AS SELECT * FROM '/finance/2026.csv' WHERE amount > 1000;
  SELECT count(*) AS n FROM big"
```

The table `big` exists only in this query. The next one starts empty.

## API usage

```bash
# The command agent-fs drive current prints your org id.
# This uses the default drive of the org. For another drive, add "driveId".
curl "$AGENT_FS_API_URL/orgs/$ORG_ID/ops" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "op": "sql",
    "query": "SELECT s.region, t.tag FROM sales s JOIN tags t USING (id) ORDER BY id",
    "tables": {
      "sales": "/finance/2026.csv",
      "tags": { "path": "/data/tags.parquet", "format": "parquet" }
    },
    "maxRows": 1
  }'
```

```json
{
  "columns": [
    { "name": "region", "type": "VARCHAR" },
    { "name": "tag", "type": "VARCHAR" }
  ],
  "rows": [{ "region": "EU", "tag": "key account" }],
  "rowCount": 1,
  "truncated": true,
  "files": [
    { "table": "sales", "path": "/finance/2026.csv", "format": "csv" },
    { "table": "tags", "path": "/data/tags.parquet", "format": "parquet" }
  ],
  "elapsedMs": 10
}
```

- `truncated` is `true` if there were more rows. For a pattern, `files` lists what it matched, as `matches`.
- Dates, times and UUIDs are strings. So are whole numbers that are too large for JavaScript.
- Decimals are numbers. Lists and structs are JSON lists and objects. Binary data becomes `<blob 3 bytes>`.

Over MCP, the tool `sql` takes the same `query`, `tables` and `maxRows`. It reads [only the default drive of the agent](./concepts.md#which-drive-an-mcp-tool-uses).

## If a query fails

A wrong path gives a message that does not say so:

```bash
agent-fs sql "SELECT * FROM '/finance/2025.csv'"
```

```text
Error: Permission Error: File system LocalFileSystem has been disabled by configuration
  Suggestion: Queries can only access bound documents. ...
```

This file is not in the drive, so check the name with `agent-fs ls /finance/`.

| Message | What to do |
|---|---|
| `File system LocalFileSystem has been disabled` | Check the path. For SQLite and DuckDB files, [use a table name](#2-named-table-bindings). For a second file, use `JOIN`, not a comma |
| `Cannot infer format`, or `Table with name /raw/data.txt does not exist` | [Name the format](#making-any-document-sql-able-format-override) |
| `No files match` | The pattern matches nothing. Look into the folder: `agent-fs ls /lake/tasks/` |
| `matches files of more than one format` | Add the extension to the pattern |
| `File too large for SQL`, `Out of Memory Error` | Use a smaller file, or ask for a higher limit |
| `Too many SQL queries running` | The server runs four at a time. Try again |

## Web UI

In the [web app](./web-app.md), open a data file and click **Query with SQL**, the database icon, or press `Q`. The SQL workbench opens with this file.

- **Add document** adds more files. Cmd+Enter or Ctrl+Enter runs the query.
- The result is a table, a bar chart or a line chart. You can copy it as JSON or download it as CSV.
- A query on added CSV, TSV, Parquet, JSON and NDJSON files runs in your browser, which downloads them.
- The query runs on the server for Excel, SQLite and DuckDB files, and for a path in the query that you did not add.

## Sandboxing & limits

A query can read only the files that it names. The server loads them into memory first, and then blocks all other access. So a query cannot read files of the server, open web addresses, change settings, or use `ATTACH` or `COPY ... TO`.

If you run the server, change the limits with environment variables:

| Variable | Default | What it limits |
|---|---|---|
| `AGENT_FS_SQL_TIMEOUT_MS` | `30000` | Time for one query, with loading the files |
| `AGENT_FS_SQL_MAX_FILE_BYTES` | `268435456` (256 MB) | One file |
| `AGENT_FS_SQL_MAX_TOTAL_BYTES` | `536870912` (512 MB) | All files of one query |
| `AGENT_FS_SQL_MAX_GLOB_FILES` | `200` | Files that one pattern can match |
| `AGENT_FS_SQL_MEMORY_LIMIT` | `512MB` | Memory for one query, with the loaded files |
| `AGENT_FS_SQL_MAX_RESULT_BYTES` | `16777216` (16 MB) | The rows of the result, as JSON. The rest is left out, and `truncated` is `true` |
| `AGENT_FS_SQL_MAX_CONCURRENT` | `4` | Queries at the same time. The server refuses more |

If the first row alone is over the result limit, the query fails. Select fewer columns, or shorter text with `left(notes, 1000)`.

The first query on an Excel or SQLite file downloads a DuckDB extension to `~/.duckdb` on the server. The server needs internet access for that.
