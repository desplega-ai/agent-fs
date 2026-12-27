# Find files

Find a file by its name, its words or its meaning. Not sure which command to use? Start with `search`:

```bash
agent-fs search "when do we refund an invoice" --limit 2
```

```text
/support/refund-policy.md (score: 1.000)
  ...<b>We</b> <b>refund</b> the full price within 30 days of the first <b>invoice</b>.
After 30 days, <b>we</b> <b>refund</b> the unused months of a yearly plan.
...

/support/team-plan-faq.md (score: 0.984)
  # Team plan FAQ
...
Yes. See the <b>refund</b> policy.
```

The best file comes first, and `<b>` marks the words that match. Each command searches the current files of one drive.

## Which command to use

| You know | Use | It searches | Results |
|---|---|---|---|
| Part of the name | `find` | Paths | 50, or up to 500 with `--limit` |
| A pattern for the path, such as `**/*.md` | `glob` | Paths | All |
| The exact text, or a pattern in it | `grep` | Lines of text | All |
| Words in the text | `fts` | Whole words | The best 50 |
| A question or a topic | `search` | Words, and meaning with an [embedding model](#embedding-models) | 10, or set `--limit`. At most 50 without a model |
| The idea, but not the words | `vec-search` | Meaning. Needs an embedding model | 10, or set `--limit` |

MCP tools and HTTP operations have the same names. [Operations](https://agent-fs.dev/docs/operations) lists the parameters.

## Find a file by name

```bash
agent-fs find "refund policy"
```

```text
/support/refund-policy.md  236 B  2026-12-25 22:38:26Z
```

The words can be in any order, and folder names count. Case and accents do not matter. If no path has all your words as typed, you can leave letters out (`rfnd plcy`). Keep the first letter of each word, and do not swap letters.

To search one folder, add `--path /support/` to `find`, `glob` or `fts`. Case matters in this path.

## Find files by pattern

```bash
agent-fs glob "support/**/*.md"
```

```text
/support/refund-policy.md  236 B  2026-12-25 22:38:26Z
/support/replies/late-invoice.md  136 B  2026-12-25 22:38:26Z
/support/team-plan-faq.md  171 B  2026-12-25 22:38:26Z
```

`*` matches any text up to the next `/`, `**` also crosses folders, and `?` matches one character.

- Do not start with a slash: `/support/*.md` finds nothing.
- Case matters. `{md,txt}` and `[a-z]` do not work.
- With `--path /support/`, write the pattern from that folder: `*.md`.
- Put the pattern in quotes, or your shell can change it.

## Find exact text

```bash
agent-fs grep "within [0-9]+ days" /support/
```

```text
/support/refund-policy.md:5: We refund the full price within 30 days of the first invoice.
```

`grep` needs a path: a file, a folder, or `/` for the whole drive. The pattern is a JavaScript regular expression.

- Case matters. To ignore it, write `(?i:refund)`.
- To find a sign such as `(`, `[`, `*` or `$`, put a backslash before it.
- In PDF and HTML files, line numbers count the lines of the extracted text.
- A pattern that needs more than 10 seconds fails.

## Find words

```bash
agent-fs fts "refund invoice"
```

```text
/support/refund-policy.md (rank: -4.41)
  ...We <b>refund</b> the full price within 30 days of the first <b>invoice</b>.
After 30 days, we <b>refund</b> the unused months of a yearly plan.
...
```

`fts` is a full-text search: it finds files that have all your words. It ignores case and accents, but not word forms: `refund` does not find "refunds".

| Pattern | Finds files with |
|---|---|
| `refund OR invoice` | At least one of the words |
| `refund NOT invoice` | The first word, but not the second |
| `refund*` | Words that start with "refund" |
| `"first invoice"` | This exact phrase |

Write `OR` and `NOT` in capital letters. Put a word with a dash, a dot or another sign in double quotes, inside the pattern:

```bash tab="CLI"
agent-fs fts '"money-back"' --path /support/
# /support/team-plan-faq.md (rank: -1.90)
```

```json tab="MCP"
{
  "name": "fts",
  "arguments": { "pattern": "\"money-back\"", "path": "/support/" }
}
```

```bash tab="HTTP"
# The command agent-fs drive current prints your org id.
# This searches the default drive of the org. For another drive, add "driveId".
curl "$AGENT_FS_API_URL/orgs/$ORG_ID/ops" \
  -H "Authorization: Bearer $AGENT_FS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "op": "fts", "pattern": "\"money-back\"", "path": "/support/" }'
```

## Search by meaning

`search` looks for any of your words. With an embedding model it is also a semantic search, and finds text that says the same in other words. The examples on this page come from a server without a model.

`vec-search` compares only the meaning. Without a model it prints `(no results)`, and `--json` gives the reason:

```bash
agent-fs --json vec-search "cancel and get my money back"
```

```json
{
  "results": [],
  "hint": "No embedding provider configured. Set OPENAI_API_KEY or enable local embeddings to use semantic search.",
  "tookMs": 0
}
```

With a model, each `vec-search` result has a score, the author's id and the start of the best passage. A result from a PDF file also has the page.

`search` and `vec-search` have no `--path`: they search the whole drive. In MCP and HTTP, they ignore a `path` without an error.

### What the score means

- `search` scores the place in the list, not the quality. A weak match can have 1.000.
- `vec-search` gives the similarity, on a scale that depends on the model. It returns the nearest files, even if none fits.
- `fts` gives a negative `rank`. Lower is better. Compare ranks only inside one answer.

`fts`, `search` and `vec-search` shorten the text and can show `&` as `&amp;`. Read the file before you edit it.

## What is indexed

`find` and `glob` see every file. The other commands search the text that the server reads when you save a file:

| File | By words | By meaning |
|---|---|---|
| Markdown, text, code, CSV, JSON, YAML, XML | Yes | Files of up to 2,000,000 characters |
| PDF | The first 2,000,000 characters. Scans have no text | The same. With EmbeddingGemma 2, also the first 3 pages as images. With the npm package, this needs `bun add -g @napi-rs/canvas@1.0.11` and a restart of the server |
| HTML | The text that a reader sees | The same |
| PNG, JPEG, WebP, GIF | No | Only with EmbeddingGemma 2, which a new server from the Docker image uses |
| Word, Excel, audio, video, archives | No | No |

Words are ready when the file is saved. Meaning follows in the background. To query an `.xlsx` file, use [SQL](./sql.md).

Also not indexed:

- HTML pages with `<meta name="robots" content="noindex">`
- text that is not UTF-8, such as a CSV in UTF-16
- files over the upload limit of the server (100 MiB by default), although a later `reindex` can add a text or PDF file
- [comments](./comments.md), deleted files and [old versions](./versions.md)

## Embedding models

Whoever runs the server chooses the model:

- **Local**, the default. Your text stays on the server, which downloads the model on first use.
- **OpenAI, Gemini, OpenRouter, Cheaper Inference or TrustedRouter**, with an API key. The server sends them your text and your queries.

> [!WARNING]
> With `OPENAI_API_KEY` or `GEMINI_API_KEY` in its environment, the server sends your text to that provider, unless `EMBEDDING_PROVIDER` names another. To keep your text on the server, set `EMBEDDING_PROVIDER=local`.

If `search` with `--json` gives a `hint` about embeddings, your server has no model. [Embedding providers](./deployment.md#embedding-providers) has the settings.

## Why a file is not found

| What you see | Reason | What to do |
|---|---|---|
| No command finds the file | You search another drive | Check `agent-fs drive current`, then add `--drive <name>`. MCP tools [reach only the `default` drive](./concepts.md#which-drive-an-mcp-tool-uses) of your personal org |
| `find` shows the file, but word search misses it | Its text is not indexed | See [What is indexed](#what-is-indexed) |
| `fts` misses a word | The text has another form of it, or it is only in the file name | Search for `refund*`, or use `find` |
| `fts` fails with `syntax error` or `Internal server error` | A dash or another sign is not in double quotes | Search for `'"money-back"'` |
| `search` or `vec-search` fails with `Internal server error` or `embedding request failed` | The embedding model does not answer | Use `fts`, and check the server log |

If `fts` finds a file and `vec-search` does not, look at the `Embedding` line of `stat`:

```bash
agent-fs stat /support/refund-policy.md
# Path:          /support/refund-policy.md
# ...
# Embedding:     pending
```

| `Embedding` | What it tells you |
|---|---|
| `indexed` | Ready |
| `pending` | Waits for the model. Without a model, it stays like this |
| `failed` | The model gave an error. A drive admin can run `agent-fs reindex --path /support/` |
| `skipped` | The text is too long, or the server leaves out this drive |
| No such line | No text of this file is indexed |
