// The dataset and the operations the benchmark runs on it. Everything is
// derived from fixed seeds, so two runs send the same bytes in the same order.

export const SIZES = { small: 200, medium: 2_000, large: 10_000 } as const;
export type Size = keyof typeof SIZES;

type Params = Record<string, unknown>;
export type OpCall = [op: string, params: Params];

function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const SYLLABLES = ["ba", "co", "di", "fu", "ge", "ha", "jo", "ki", "lu", "me", "no", "pa", "ri", "so", "tu", "ve"];
const syllables = random(1);
const WORDS = Array.from({ length: 2_000 }, () =>
  Array.from({ length: 2 + Math.floor(syllables() * 3) }, () => SYLLABLES[Math.floor(syllables() * 16)]).join(""));

/** Markdown of about `bytes` characters, with a few words much more common than the rest. */
export function doc(seed: number, bytes: number): string {
  const next = random(seed);
  const word = () => WORDS[Math.floor(WORDS.length * next() ** 3)];
  let text = `# ${word()} ${word()} ${seed}\n\n`;
  while (text.length < bytes) {
    if (next() < 0.1) text += `\n## ${word()} ${word()}\n\n`;
    text += `${Array.from({ length: 12 }, word).join(" ")}.\n`;
  }
  return text;
}

export interface Dataset {
  paths: string[];
  /** In order. Written one at a time, so rows land in the same order on every run. */
  seed: OpCall[];
}

export function buildDataset(size: Size): Dataset {
  const next = random(2);
  const paths: string[] = [];
  const seed: OpCall[] = [];
  for (let i = 0; i < SIZES[size]; i++) {
    // 1 file in 10 sits in one flat folder, up to 500 of them. The rest are three levels deep, about 20 per folder.
    const name = `${WORDS[Math.floor(next() * 2_000)]}-${WORDS[Math.floor(next() * 2_000)]}-${i}.md`;
    const folder = i % 10 === 0 && i < 5_000 ? "/inbox" : `/team-${i % 7}/project-${Math.floor(i / 140)}/notes`;
    const kind = next();
    const bytes = kind < 0.9 ? 500 + next() * 3_500 : kind < 0.99 ? 4_000 + next() * 12_000 : 64_000;
    paths.push(`${folder}/${name}`);
    seed.push(["write", { path: paths[i], content: doc(i, bytes) }]);
  }

  const row = (_: unknown, i: number) => `${i},${WORDS[i % 2_000]},${Math.floor(next() * 1_000)}`;
  seed.push(["write", { path: "/fixtures/large.md", content: doc(-1, 1_000_000) }]);
  seed.push(["write", { path: "/fixtures/data.csv", content: ["id,name,amount", ...Array.from({ length: 5_000 }, row)].join("\n") }]);
  for (let v = 1; v <= 20; v++) seed.push(["write", { path: "/fixtures/history.md", content: `${doc(-2, 4_000)}\nrevision ${v}\n` }]);
  for (let i = 0; i < 10; i++) {
    seed.push(["comment-add", { path: "/fixtures/history.md", body: doc(i, 200) }]);
    seed.push(["favorite-add", { path: paths[i] }]);
    seed.push(["share-create", { path: paths[i] }]);
  }
  return { paths, seed };
}

export interface Scenario {
  name: string;
  /** Registered op, sent to POST /orgs/:org/ops and to the MCP tool of the same name. */
  op?: string;
  /** `i` is the sample index. `dir` is a scratch folder no other batch uses. */
  params?: (i: number, dir: string) => Params;
  /** `http` replaces the op call with a plain route, relative to the drive. */
  http?: (i: number, dir: string) => { method?: string; path: string; body?: string };
  cli?: (params: any) => string[];
  /** Highest number of parallel calls the server accepts. */
  maxParallel?: number;
  /** Runs after every read of every transport, so the reads all see the seeded drive. */
  writes?: true;
  /** The daemon caches the listing behind this op for 3 seconds. Drop it before each call. */
  uncached?: true;
  /** Runs before the batch, not timed and not counted. */
  prepare?: (i: number, dir: string) => OpCall[];
}

/** Ops the benchmark leaves out, with the reason. A new op that is in neither list is reported by every run. */
export const NOT_COVERED: Record<string, string> = {
  "upload-start": "needs presigned uploads, local storage has none",
  "upload-part-url": "needs presigned uploads, local storage has none",
  "upload-finish": "needs presigned uploads, local storage has none",
  "upload-abort": "needs presigned uploads, local storage has none",
  "signed-url": "needs presigned URLs, local storage has none",
  reindex: "nothing to do on a drive without failed files",
  "webhook-test": "calls an external receiver",
  "webhook-create": "rare admin op",
  "webhook-list": "rare admin op",
  "webhook-update": "rare admin op",
  "webhook-delete": "rare admin op",
  "webhook-deliveries": "rare admin op",
  "webhook-redeliver": "rare admin op",
  "comment-get": "same path as comment-list",
  "comment-update": "same path as comment-add",
  "comment-delete": "same path as comment-add",
  "comment-resolve": "same path as comment-add",
  "comment-notification-list": "empty with one user",
  "comment-notification-read": "empty with one user",
  "favorite-remove": "same path as favorite-add",
  "share-revoke": "same path as share-create",
};

export function buildScenarios({ paths }: Dataset): Scenario[] {
  const any = (i: number) => paths[Math.floor(random(i)() * paths.length)];
  const word = (i: number) => WORDS[20 + (i % 200)];
  const project = (i: number) => `/team-${i % 7}/project-${i % Math.ceil(paths.length / 140)}`;
  const content = (i: number, dir: string) => doc(Bun.hash.crc32(`${dir}${i}`), 2_000);
  const file = (i: number, dir: string) => `${dir}/${i}.md`;
  const existing = (i: number, dir: string): OpCall[] => [["write", { path: file(i, dir), content: content(i, dir) }]];

  return [
    // The cost of the transport alone.
    { name: "(no-op)", http: () => ({ path: "/health" }), cli: () => ["--version"] },

    { name: "stat", op: "stat", params: (i) => ({ path: any(i) }), cli: (p) => ["stat", p.path] },
    { name: "cat", op: "cat", params: (i) => ({ path: any(i) }), cli: (p) => ["cat", p.path] },
    { name: "cat 1 MB", op: "cat", params: () => ({ path: "/fixtures/large.md", limit: 1_000_000 }), cli: (p) => ["cat", p.path] },
    { name: "tail", op: "tail", params: (i) => ({ path: any(i) }), cli: (p) => ["tail", p.path] },
    { name: "download", http: (i) => ({ path: `/files${any(i)}/raw` }), cli: () => ["download", any(0)] },
    { name: "download 1 MB", http: () => ({ path: "/files/fixtures/large.md/raw" }), cli: () => ["download", "/fixtures/large.md"] },
    { name: "ls", op: "ls", params: (i) => ({ path: `${project(i)}/notes` }), cli: (p) => ["ls", p.path] },
    { name: "ls flat folder", op: "ls", params: () => ({ path: "/inbox" }), cli: (p) => ["ls", p.path] },
    { name: "reveal", op: "reveal", params: (i) => ({ path: any(i) }), cli: (p) => ["reveal", p.path] },
    { name: "tree", op: "tree", params: (i) => ({ path: project(i) }), cli: (p) => ["tree", p.path] },
    { name: "tree /", op: "tree", params: () => ({ path: "/" }), cli: (p) => ["tree", p.path] },
    { name: "glob", op: "glob", uncached: true, params: (i) => ({ pattern: `**/${word(i)}-*.md` }), cli: (p) => ["glob", p.pattern] },
    { name: "find", op: "find", params: (i) => ({ query: word(i) }), cli: (p) => ["find", p.query] },
    { name: "grep", op: "grep", params: (i) => ({ pattern: `${word(i)}\\s\\w+`, path: project(i) }), cli: (p) => ["grep", p.pattern, p.path] },
    { name: "fts", op: "fts", params: (i) => ({ pattern: word(i) }), cli: (p) => ["fts", p.pattern] },
    { name: "search", op: "search", params: (i) => ({ query: `${word(i)} ${word(i + 7)}` }), cli: (p) => ["search", p.query] },
    { name: "vec-search", op: "vec-search", params: (i) => ({ query: `${word(i)} ${word(i + 7)}` }), cli: (p) => ["vec-search", p.query] },
    { name: "log", op: "log", params: () => ({ path: "/fixtures/history.md" }), cli: (p) => ["log", p.path] },
    { name: "diff", op: "diff", params: (i) => ({ path: "/fixtures/history.md", v1: 1 + (i % 10), v2: 20 }), cli: (p) => ["diff", p.path, "--v1", `${p.v1}`, "--v2", `${p.v2}`] },
    { name: "recent", op: "recent", params: () => ({}), cli: () => ["recent"] },
    { name: "sql", op: "sql", maxParallel: 4, params: (i) => ({ query: `SELECT count(*) FROM '/fixtures/data.csv' WHERE amount > ${i}` }), cli: (p) => ["sql", p.query] },
    { name: "comment-list", op: "comment-list", params: () => ({ path: "/fixtures/history.md" }), cli: (p) => ["comment", "list", p.path] },
    { name: "favorite-list", op: "favorite-list", params: () => ({}), cli: () => ["favorite-list"] },
    { name: "share-list", op: "share-list", params: () => ({}), cli: () => ["share-list"] },
    { name: "drive-members", op: "drive-members", params: () => ({}) },

    { name: "write", writes: true, op: "write", params: (i, dir) => ({ path: file(i, dir), content: content(i, dir) }), cli: (p) => ["write", p.path, "--content", p.content] },
    { name: "upload", writes: true, http: (i, dir) => ({ method: "PUT", path: `/files${file(i, dir)}/raw`, body: content(i, dir) }) },
    { name: "overwrite", writes: true, op: "write", prepare: existing, params: (i, dir) => ({ path: file(i, dir), content: `${content(i, dir)}\nnew` }), cli: (p) => ["write", p.path, "--content", p.content] },
    { name: "edit", writes: true, op: "edit", prepare: existing, params: (i, dir) => ({ path: file(i, dir), old_string: content(i, dir).split("\n")[0], new_string: "# Edited" }), cli: (p) => ["edit", p.path, "--old", p.old_string, "--new", p.new_string] },
    { name: "append", writes: true, op: "append", prepare: existing, params: (i, dir) => ({ path: file(i, dir), content: "one more line\n" }), cli: (p) => ["append", p.path, "--content", p.content] },
    { name: "cp", writes: true, op: "cp", prepare: existing, params: (i, dir) => ({ from: file(i, dir), to: `${dir}/copy-${i}.md` }), cli: (p) => ["cp", p.from, p.to] },
    { name: "mv", writes: true, op: "mv", prepare: existing, params: (i, dir) => ({ from: file(i, dir), to: `${dir}/moved-${i}.md` }), cli: (p) => ["mv", p.from, p.to] },
    { name: "revert", writes: true, op: "revert", prepare: (i, dir) => [...existing(i, dir), ["append", { path: file(i, dir), content: "v2" }]], params: (i, dir) => ({ path: file(i, dir), version: 1 }), cli: (p) => ["revert", p.path, "--to", `${p.version}`] },
    { name: "rm", writes: true, op: "rm", prepare: existing, params: (i, dir) => ({ path: file(i, dir) }), cli: (p) => ["rm", p.path] },
    { name: "comment-add", writes: true, op: "comment-add", params: (i) => ({ path: any(i), body: "looks good" }), cli: (p) => ["comment", "add", p.path, "--body", p.body] },
    { name: "favorite-add", writes: true, op: "favorite-add", params: (i) => ({ path: any(i + 100) }), cli: (p) => ["favorite-add", p.path] },
    { name: "share-create", writes: true, op: "share-create", params: (i) => ({ path: any(i) }), cli: (p) => ["share-create", p.path] },
  ];
}
