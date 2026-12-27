# Move from SQLite to Postgres

This page moves the database of a running agent-fs server from SQLite to Postgres. For a new server, do step 1 and set `AGENT_FS_DATABASE_URL`: the first start creates the tables.

SQLite is the default and stays supported. [Which one to pick](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#which-one-to-pick) says when a move is worth it, and [What differs from SQLite](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#what-differs-from-sqlite) lists what changes.

> **Changes made on Postgres are not copied back.** `agent-fs db copy` goes one way. You can return to the SQLite file at any time, but it stays as it was at the copy. Decide in the first hours.

## What moves

| Part | What happens |
|---|---|
| Files, versions, comments, users, API keys, shares, webhooks | Copied. Every table is read back and compared by row count and checksum |
| Full-text and vector search | Copied, and the indexes are built again. No file is embedded again |
| File contents | They stay in your bucket or storage folder. Keep the storage settings as they are |
| The key for webhook secrets | Not in the database. Keep `AGENT_FS_SECRETS_KEY` or `$AGENT_FS_HOME/.secrets-key` |
| CLI and MCP clients | No change. They talk to the server over HTTP |

The server is down during the copy. The rehearsal in step 3 tells you for how long.

## Step 1: prepare

Update agent-fs on the server to the newest release and start it once on SQLite. That start upgrades the SQLite file to the tables of the release, and the copy needs them to be equal.

You need Postgres 17 or 18 with [pgvector](https://github.com/pgvector/pgvector) 0.8 or newer. Put it near the server: a read makes about 5 round trips to the database, and a write about 20.

Create a role and a database for agent-fs alone, as an administrator in `psql`:

```sql
CREATE ROLE agent_fs LOGIN PASSWORD '<password>';
CREATE DATABASE agent_fs OWNER agent_fs ENCODING 'UTF8' TEMPLATE template0;
```

On a managed server, `must be able to SET ROLE "agent_fs"` means that your administrator is not a superuser. Run `GRANT agent_fs TO CURRENT_USER;` and then `CREATE DATABASE` again.

Create the extension in the new database. The role `agent_fs` usually has no right to do that:

```sql
\connect agent_fs
CREATE EXTENSION vector;
```

A database with many files builds its vector index much faster with more memory. The graph needs about 4 KB per chunk of text, and the copy uses 256 MB unless you set more:

```sql
ALTER DATABASE agent_fs SET maintenance_work_mem = '2GB';
```

The server must have that much memory free while the index builds. You can go back with `ALTER DATABASE agent_fs RESET maintenance_work_mem;` after the move, but a later release that rebuilds the index then needs it again.

## Step 2: check

Run the check on the machine of the agent-fs server, because it also measures the network between the two. The server can keep running on SQLite.

Keep the address in a shell variable with another name, here `PG`. An exported `AGENT_FS_DATABASE_URL` would send the next `daemon start` in that shell to the empty database.

```bash
PG='postgres://agent_fs:<password>@<host>:5432/agent_fs'
AGENT_FS_DATABASE_URL=$PG agent-fs db check
```

Here the extension of step 1 is missing:

```text
pass  SQLite file       /home/me/.agent-fs/agent-fs.db, 4.2 MB, has the schema of this release
pass  Connection        role agent_fs, database agent_fs
pass  Server version    18.7
pass  Encoding          UTF8
fail  pgvector          permission denied to create extension "vector"
                        Fix: An administrator runs in database agent_fs: CREATE EXTENSION vector;
pass  Create tables     agent_fs can create them
pass  Empty target      no rows
pass  Free connections  97, and agent-fs uses up to 21 (max_connections 100, 3 reserved, 0 in use)
pass  Direct connection each session has its own server process
pass  Round trip        0.10 ms. A read waits about 0.5 ms for the network (5 round trips), a write about 2.1 ms (20)

1 of 10 checks failed.
```

Fix every `fail` and run it again. It exits with 0 when nothing fails. A `warn` does not stop the move.

The check leaves nothing in the database. It creates the extension and the tables in a transaction that it rolls back, because only that proves the rights.

- **Use the direct address of Postgres, not a pooler.** The server holds a session lock and sends its own settings when it connects. PgBouncer breaks the lock in transaction mode, and refuses or drops the settings in every mode.
- **SQLite file elsewhere:** add `--from <file>`.
- **In Docker,** run the command in a second container with the same volume and network. The path of the CLI in the image is `packages/cli/dist/cli.js`:

```bash
docker run --rm -v agent-fs-data:/data --network <network that reaches Postgres> \
  -e AGENT_FS_DATABASE_URL="$PG" ghcr.io/desplega-ai/agent-fs:<version> \
  bun run packages/cli/dist/cli.js db check
```

## Step 3: rehearse

Copy a backup into a scratch database. The server keeps running, and you learn how long the copy takes.

As the administrator:

```sql
CREATE DATABASE agent_fs_rehearsal OWNER agent_fs ENCODING 'UTF8' TEMPLATE template0;
\connect agent_fs_rehearsal
CREATE EXTENSION vector;
ALTER DATABASE agent_fs_rehearsal SET maintenance_work_mem = '2GB'; -- as in step 1
```

On the server machine:

```bash
sqlite3 ~/.agent-fs/agent-fs.db ".backup rehearsal.db"
SCRATCH='postgres://agent_fs:<password>@<host>:5432/agent_fs_rehearsal'
time AGENT_FS_DATABASE_URL=$SCRATCH agent-fs db copy --from rehearsal.db
```

The copy prints each table with its row count and checksum. It passed when the last line says `Every table has the same count and checksum on both sides.` If anything differs, it exits with an error and leaves the database empty.

The time is the length of your switch window, plus a few minutes.

> **Do not start a server on the scratch database with your real storage settings.** It would finish interrupted writes in your real bucket, and send queued webhooks a second time.

To try the data on Postgres, start a server with its own empty home and storage folder. `fts`, `log` and `comment list` work there. `ls` and `cat` do not, because they read the storage:

```bash
AGENT_FS_HOME=/tmp/agent-fs-rehearsal AGENT_FS_STORAGE_PROVIDER=local AGENT_FS_WEBHOOK_WORKER= \
  EMBEDDING_PROVIDER=none SERVER_PORT=7499 AGENT_FS_DATABASE_URL=$SCRATCH agent-fs server

# In a second shell:
AGENT_FS_API_URL=http://127.0.0.1:7499 agent-fs fts "a word from your files"
```

Stop that server, then remove the scratch database and the backup. The backup holds everything that the real file holds:

```bash
rm -r rehearsal.db /tmp/agent-fs-rehearsal
```

```sql
DROP DATABASE agent_fs_rehearsal;
```

## Step 4: switch

1. Turn off automatic deploys. A deploy during the copy would start the server on SQLite again.
2. Stop the server. `db copy` notices a daemon on the same machine, but not a server in another container.
3. Back up the SQLite file, and the webhook key if you have one.
4. Copy.
5. Start the server with `AGENT_FS_DATABASE_URL`, and only if the copy ended with no error. Keep the other variables that it had, such as `EMBEDDING_PROVIDER`.

```bash
agent-fs daemon stop
sqlite3 ~/.agent-fs/agent-fs.db ".backup agent-fs-before-postgres.db"
AGENT_FS_DATABASE_URL=$PG agent-fs db check && AGENT_FS_DATABASE_URL=$PG agent-fs db copy
```

```bash
# If your server uses OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local AGENT_FS_DATABASE_URL=$PG agent-fs daemon start
```

**Set the variable where your server gets its environment**: the systemd unit, the Compose file, the secrets of your platform. agent-fs does not save `AGENT_FS_DATABASE_URL` in its config file. A start without it uses the SQLite file again, with no error.

If the copy fails, start the server without the variable. Nothing changed, and the Postgres database is still empty for the next try.

## Step 5: verify

```bash
grep "server lock" ~/.agent-fs/agent-fs.log
agent-fs ls /
agent-fs log /some/file.md
agent-fs fts "a word from your files"
agent-fs write /postgres-check.md --content "written on Postgres"
agent-fs cat /postgres-check.md
```

- The log line `boot: server lock took … ms` appears only when the server runs on Postgres.
- `log` shows the versions from before the move.
- If you use embeddings, try `agent-fs search` too. If you use webhooks, run `agent-fs webhook test <id>`: it fails when the key for webhook secrets is missing.

Then ask Postgres for the new file. The answer is `1`:

```bash
psql "$PG" -Atc "SELECT count(*) FROM files WHERE path = '/postgres-check.md'"
```

Make the first backup, and turn automatic deploys on again. A backup of the SQLite file, for example with Litestream, no longer covers your data:

```bash
pg_dump -Fc -f agent-fs.dump "$PG"
```

[Back up](https://github.com/desplega-ai/agent-fs/blob/main/DEPLOYMENT.md#back-up) says what else a full backup needs and how to restore it.

## Go back

Stop the server and start it without `AGENT_FS_DATABASE_URL`, but with its other variables. The copy did not change the SQLite file.

```bash
agent-fs daemon stop

# If your server uses OpenAI or another provider, leave out EMBEDDING_PROVIDER=local
EMBEDDING_PROVIDER=local env -u AGENT_FS_DATABASE_URL agent-fs daemon start
```

Nothing copies the changes from Postgres back. File contents are in the storage, which both databases share, so after a return the two do not match:

| On Postgres you | After the return |
|---|---|
| Created a file | `ls` and `cat` find it. It has no history, no comments, and search does not find it |
| Changed a file | `cat` shows the new text. History and search still have the old one |
| Deleted a file | It is gone. Search still lists it |
| Added a comment, user, key, share or webhook | It is gone |

Write a file again to give it a history and a search entry. After a day of work on Postgres, it is better to fix the problem there.

To try the move again later, copy into a new database. `db copy` refuses one that has rows.

## Remove the old file

Keep the SQLite file for a week or two. Then delete it with its two side files, and the backup from step 4:

```bash
rm -f ~/.agent-fs/agent-fs.db ~/.agent-fs/agent-fs.db-wal ~/.agent-fs/agent-fs.db-shm agent-fs-before-postgres.db
```

- Keep the rest of `~/.agent-fs`: `config.json`, `.secrets-key`, and `storage` if your files are on disk.
- From then on, a server that starts without `AGENT_FS_DATABASE_URL` creates a new, empty SQLite database. If all files seem to be gone, look at that variable first.

## A second database in a Postgres server that another app uses

agent-fs can live beside another app in one Postgres server, each with its own database. The example here is [agent-swarm](https://docs.agent-swarm.dev/docs/migrations/sqlite-to-postgres), whose database is `swarm`. The steps above stay the same, with four additions.

**1. Own role, own database.** Do not put the tables of agent-fs in the database of the other app: `db check` and `db copy` refuse it. Create the role and the database as in step 1, and keep other roles out:

```sql
REVOKE CONNECT ON DATABASE agent_fs FROM PUBLIC;
```

The owner `agent_fs` can still connect. By default it can connect to `swarm` too, but it cannot read the tables there.

**2. An administrator creates the extension.** Extensions belong to one database. pgvector in `swarm` does not help `agent_fs`: run `CREATE EXTENSION vector;` there too. Both use the pgvector version that is installed on the server.

**3. A connection budget.** `max_connections` counts for the whole server. The default is 100, and small managed plans have less. Add up both apps:

| | Connections |
|---|---|
| agent-fs: a pool of 20 and one that holds the server lock | 21 |
| agent-swarm: the API and its `db-query` reader | 15 |
| Reserved for administrators by default | 3 |
| Spare: `psql`, `pg_dump`, a new server that waits for the old one in a deploy | 5 |
| **Total** | **44** |

Give agent-fs a limit, so that it can never take the connections of the other app. `db check` includes that limit in its count:

```sql
ALTER ROLE agent_fs CONNECTION LIMIT 25;
```

**4. A backup per database.** `pg_dump` saves one database, so agent-fs needs its own job beside the one of the other app. A snapshot or a point-in-time restore of the whole server is different: it takes both apps back to the same moment. To restore only agent-fs, load its dump into a new database where an administrator created the extension:

```bash
pg_restore --no-owner --no-comments -d 'postgres://agent_fs:<password>@<host>:5432/agent_fs_restored' agent-fs.dump
```

### What the two apps share

| When the server | Then |
|---|---|
| Is down or restarts | Both apps stop. Requests to agent-fs fail with an error, and it connects again by itself when Postgres is back. `GET /health` keeps answering `ok`, so watch Postgres itself. If the agents of a swarm keep their files in agent-fs, they lose both at once |
| Is busy | Both apps are slow. They share CPU, memory, disk and the write-ahead log. Run the copy of step 4 at a quiet hour: it writes the whole database at once, and the index build uses one CPU core and `maintenance_work_mem` |
| Has no connection left | New connections of both apps fail. The limits above prevent it |
| Runs out of predicate locks | Writes of both apps fail with `out of shared memory`. Both use `SERIALIZABLE` transactions, and there is one lock table for the server. Raise `max_pred_locks_per_transaction`; the agent-swarm guide uses `2048` |
| Runs out of disk | Both apps stop writing |
| Gets a new major version, or a setting that needs a restart | Both apps have the downtime |

If one app must keep working while the other has a problem, use two Postgres servers.
