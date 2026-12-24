# Benchmark

Measures every op through HTTP, MCP and the CLI against an isolated daemon, and tells you whether a change made one slower or faster.

```bash
bun run scripts/bench/run.ts                                   # this checkout
bun run scripts/bench/run.ts compare origin/main .             # your working tree against main
bun run scripts/bench/run.ts compare v0.18.56 v0.18.57         # two git refs
bun run scripts/bench/run.ts compare old.json new.json         # two saved results
```

Each run writes the raw samples as JSON and a table as Markdown. No Docker, no credentials and no network: storage is the local-filesystem adapter, and `preload.ts` answers the embeddings requests.

| Option | Default | |
|---|---|---|
| `--size` | `medium` | `small` (200 files), `medium` (2,000) or `large` (20,000) |
| `--transports` | `http,mcp,cli` | The CLI starts a process per call and takes most of the run. Leave it out unless you changed it |
| `--only` | all | Scenario names from `scenarios.ts`, for example `--only "stat,ls,cat 1 MB"` |
| `--latency` | `0` | Milliseconds added to every storage call. `--latency 20` shows what an op costs on a remote bucket |
| `--rounds` | `5` | Fresh daemons per side. More rounds see smaller differences |
| `--samples`, `--cli-samples` | `30`, `3` | Calls per op in each round |
| `--concurrency` | `8` | Parallel calls behind the `ops/s` column |
| `--out` | temp folder | Path of the result files, without the extension |

## Read the table

- **p50, p95, p99 ms** run from the request to the last byte of the answer. The p99 needs 100 samples and stays empty below that.
- **daemon CPU ms** is the CPU time of the daemon per call. It includes work done after the answer, such as embeddings.
- **ops/s** is the throughput with parallel calls. It is empty for the CLI.
- **storage calls** counts the calls that reach the storage adapter. `copyObject` counts once, as it does on S3.
- **(no-op)** is the cost of the transport alone: `GET /health`, an MCP `ping` and `agent-fs --version`.

## How a comparison works

Both sides start from the same drive, written by the base. Every round starts a fresh daemon for each side, and the two sides take turns call by call, so a busy machine slows both. Each round gives one ratio per op, the median over its call pairs. An op is reported when the 99.9% interval of the rounds leaves out "no change" and the difference is at least 5%. A different number of storage calls is always reported, because that number has no noise.

Two saved results did not take turns, so anything that changed on the machine between them shows up as a difference. Compare refs when you can.

A change that only pays off for data the new code wrote does not show, because the base writes the drive. Run each side on its own and compare the two JSON files.

## Change it

- `scenarios.ts` holds the dataset and the ops. A new op belongs there, or in `NOT_COVERED` with the reason. Every run names the ops that are in neither.
- `preload.ts` counts and delays storage calls inside the daemon.
- `stats.ts` decides what counts as a difference: `bun test scripts/bench`.

Seeded drives are kept in `<temp folder>/agent-fs-bench-seed`. Delete that folder to free the space.
