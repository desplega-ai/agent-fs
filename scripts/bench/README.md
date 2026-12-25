# Benchmark

Measures the ops through HTTP, MCP and the CLI against an isolated daemon, and tells you whether a change made one slower or faster.

```bash
bun run scripts/bench/run.ts                                   # this checkout
bun run scripts/bench/run.ts compare origin/main .             # your working tree against main
bun run scripts/bench/run.ts compare v0.18.56 v0.18.57         # two git refs
bun run scripts/bench/run.ts compare old.json new.json         # two saved results
```

Each run writes the raw samples as JSON and a table as Markdown. No Docker and no credentials. Storage is the local-filesystem adapter, and the daemon has no network: `preload.ts` answers its embeddings requests. A git ref gets its own checkout and `bun install`. With `cli`, the run rebuilds `packages/cli/dist` in every folder it measures.

| Option | Default | |
|---|---|---|
| `--size` | `medium` | `small` (200 files), `medium` (2,000) or `large` (10,000) |
| `--transports` | `http,mcp,cli` | The CLI starts a process per call and takes most of the run. Leave it out unless you changed it |
| `--only` | all | Scenario names from `scenarios.ts`, for example `--only "stat,ls,cat 1 MB"` |
| `--latency` | `0` | Milliseconds added to every storage call. `--latency 20` shows what an op costs on a remote bucket. A listing pays once per 1,000 entries, as on S3 |
| `--rounds` | `5` | Fresh daemons per side. More rounds see smaller differences |
| `--samples`, `--cli-samples` | `30`, `4` | Calls per op in each round |
| `--concurrency` | `8` | Parallel calls behind the `ops/s` column |
| `--out` | temp folder | Path of the result files, without the extension |

## SQLite against Postgres

```bash
bun run scripts/bench/engines.ts --postgres postgres://postgres@127.0.0.1:5432/postgres
```

`engines.ts` seeds one SQLite database, copies it to Postgres with `agent-fs db copy` and sends the same requests to one daemon per engine, 1 and 32 at a time. A third daemon reaches Postgres through a proxy that adds `--network` milliseconds (default 1) to every answer. The daemons take turns, case by case. The Postgres user must be allowed to create databases. The script drops the ones it made.

Other options: `--size` (default `large`), `--rounds` (default 3), `--seconds` per case and round (default 2), `--out` for the raw samples as JSON.

## Read the table

- **p50, p95, p99 ms** run from the request to the last byte of the answer. The p95 needs 20 samples and the p99 needs 100. They stay empty below that.
- **daemon ms** is the median time the daemon took to answer, without the time its main thread waited for a free CPU. Use this one on a busy machine. The wait of its other threads stays in, so for `grep`, `fts`, `search`, `vec-search` and `sql` look at the CPU time as well. It ends when the answer is ready, so it does not include sending a large body. The wait is only known on Linux.
- **CPU ms** is the CPU time per call of the daemon and of the CLI process. It includes work done after the answer, such as embeddings.
- **ops/s** is the throughput with parallel calls. It is empty for the CLI, and for `glob`, where parallel calls share one listing. `sql` runs at 4, the most the server accepts.
- **storage calls** counts the calls that reach the storage adapter. `copyObject` counts once and a listing once per 1,000 entries, as on S3.
- **(no-op)** is the least a call can cost: `GET /health`, an MCP `ping` and `agent-fs --version`.

Every read runs before the first write, so all three transports read the same drive.

## How a comparison works

Both sides start from the same drive, written by the base. Every round starts a fresh daemon for each side, and the two sides take turns call by call, so a busy machine slows both. The side that starts first changes every round. Each round gives one ratio per op, the median over its call pairs.

An op differs when the 99% interval of the rounds leaves out "no change" and the difference is at least 5%, in the caller's time, the daemon time or the CPU time. A different number of storage calls counts too. The ops that differ are then measured a second time with fresh daemons, and the report lists a difference only when it shows up again in the same measure and direction.

"No difference" is not proof of "equal". The report says how big a change could hide in the noise, and names the ops where that is more than 25%.

Two saved results have to meet a 99.9% interval, because they cannot be measured a second time. They also did not take turns, so anything that changed on the machine between them shows up as a difference. Compare refs when you can.

A change that only pays off for data the new code wrote does not show, because the base writes the drive. Run each side on its own and compare the two JSON files.

A folder target is read again in every round. The run stops when you edit it.

## Change it

- `scenarios.ts` holds the dataset and the ops. A new op belongs there, or in `NOT_COVERED` with the reason. A run without `compare` names the ops that are in neither.
- `preload.ts` runs inside the daemon. It counts and delays storage calls and times the requests.
- `stats.ts` decides what counts as a difference: `bun test scripts/bench`.

Seeded drives are kept in `<temp folder>/agent-fs-bench-seed`. Delete that folder to free the space, and after a change to `embed` in `preload.ts`.
