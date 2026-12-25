import { driveLexeme, lexeme, START, tokenize } from "./fts-index.js";

/**
 * Translates FTS5's query language to tsquery. It follows SQLite's
 * fts5parse.y: same precedence, same rules for text without a token, same
 * error messages. shortcut: `NEAR(a b, n)` matches files that hold every
 * phrase at any distance; add `<n>` operators when somebody needs the distance.
 */

type Node =
  /** Index into `Query.leaves`. */
  | { type: "leaf"; index: number }
  | { type: "and" | "or"; nodes: Node[] }
  | { type: "not"; node: Node; except: Node }
  /** Text without a token, like `"--"`. An implicit AND ignores it; elsewhere it matches nothing. */
  | { type: "empty" };

/** One word or phrase as a tsquery. */
export interface Leaf {
  query: string;
  /** How to read a count of occurrences from its ts_rank. `prefix` is a single word with a `*`. */
  kind: "word" | "prefix" | "phrase";
  /** On the right of a NOT: it never adds to the rank. */
  excluded: boolean;
}

/** A leaf by its number, and the most that it can add to the rank of a file. */
export interface WeightedLeaf {
  index: number;
  weight: number;
}

export interface KeywordSearch {
  /** Matches documents held in one part. */
  whole: string;
  /** Matches any part of a split document that holds at least one leaf. */
  anyLeaf: string;
  leaves: Leaf[];
  /** The query over leaf numbers, for a split document: `'0' & ('1' | '2')`. */
  tree: string;
  /** Like `anyLeaf`, for each leaf alone. Null when `tree` does not name it. */
  eachLeaf: (string | null)[];
  /** Any one leaf is enough for a match: words joined by OR, as hybrid search sends them. */
  isOr: boolean;
}

type Token = { type: string; text: string; /** As written, for errors. */ source: string };

const PUNCTUATION = "(){}:,+*-^";
const BAREWORD = /^[A-Za-z0-9_\x1a\x80-\u{10ffff}]+/u;
/** SQLite's parser gives up near this depth too. */
const MAX_DEPTH = 100;
/** Leaves that `narrow` tells apart. */
const MAX_NARROWING_LEAVES = 10;

function scan(pattern: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < pattern.length) {
    const char = pattern[at];
    if (" \t\n\r".includes(char)) {
      at++;
    } else if (PUNCTUATION.includes(char)) {
      tokens.push({ type: char, text: char, source: char });
      at++;
    } else if (char === '"') {
      const quoted = /^"((?:[^"]|"")*)"/.exec(pattern.slice(at));
      if (!quoted) throw new Error("unterminated string");
      tokens.push({ type: "string", text: quoted[1].replaceAll('""', '"'), source: quoted[0] });
      at += quoted[0].length;
    } else {
      const word = BAREWORD.exec(pattern.slice(at))?.[0];
      if (!word) throw syntaxError(String.fromCodePoint(pattern.codePointAt(at)!));
      tokens.push({ type: ["AND", "OR", "NOT"].includes(word) ? word : "string", text: word, source: word });
      at += word.length;
    }
  }
  return tokens;
}

function syntaxError(near: string): Error {
  return new Error(`fts5: syntax error near "${near}"`);
}

/** The columns of SQLite's `files_fts`. Search covers `content`; a filter on another column matches nothing. */
const COLUMNS = ["path", "content", "drive_id"];

class Parser {
  readonly leaves: Leaf[] = [];
  private at = 0;
  private depth = 0;
  /** Whether the column filters around the current phrase leave `content` in. */
  private searchesContent = true;

  constructor(private readonly tokens: Token[]) {}

  parse(): Node {
    const node = this.or();
    if (this.at < this.tokens.length) throw this.unexpected();
    return node;
  }

  private peek(offset = 0): string | undefined {
    return this.tokens[this.at + offset]?.type;
  }

  private take(type: string): string {
    if (this.peek() !== type) throw this.unexpected();
    return this.tokens[this.at++].text;
  }

  private accept(type: string): boolean {
    if (this.peek() !== type) return false;
    this.at++;
    return true;
  }

  private unexpected(): Error {
    return syntaxError(this.tokens[this.at]?.source ?? "");
  }

  private or(): Node {
    let node = this.and();
    while (this.accept("OR")) {
      const right = this.and();
      if (node.type === "empty") node = right;
      else if (right.type !== "empty") node = join("or", node, right);
    }
    return node;
  }

  private and(): Node {
    let node = this.not();
    while (this.accept("AND")) {
      const right = this.not();
      node = node.type === "empty" || right.type === "empty" ? { type: "empty" } : join("and", node, right);
    }
    return node;
  }

  private not(): Node {
    let node = this.sequence();
    while (this.accept("NOT")) {
      const first = this.leaves.length;
      const except = this.sequence();
      for (const leaf of this.leaves.slice(first)) leaf.excluded = true;
      if (node.type !== "empty" && except.type !== "empty") node = { type: "not", node, except };
    }
    return node;
  }

  /** Terms side by side: an AND that skips the ones without a token. A group in parentheses stands alone. */
  private sequence(): Node {
    if (this.peek() === "(") return this.group();
    let node: Node = { type: "empty" };
    for (let first = true; ; first = false) {
      let next: Node;
      if (this.startsFilter()) {
        const filtered = this.filtered(first);
        if (filtered.group) return filtered.node;
        next = filtered.node;
      } else if (first || this.peek() === "string" || this.peek() === "^") next = this.near();
      else return node;
      if (node.type === "empty") node = next;
      else if (next.type !== "empty") node = join("and", node, next);
    }
  }

  private group(): Node {
    this.take("(");
    if (++this.depth > MAX_DEPTH) throw new Error("fts5: parser stack overflow");
    const node = this.or();
    this.depth--;
    this.take(")");
    return node;
  }

  /** `column :`, `{a b} :` or either after a minus. */
  private startsFilter(): boolean {
    return this.peek() === "{" || this.peek() === "-" || (this.peek() === "string" && this.peek(1) === ":");
  }

  private filtered(groupAllowed: boolean): { node: Node; group: boolean } {
    const except = this.accept("-");
    const names: string[] = [];
    if (this.accept("{")) {
      do names.push(this.column());
      while (this.peek() === "string");
      this.take("}");
    } else {
      names.push(this.column());
    }
    this.take(":");

    const outer = this.searchesContent;
    this.searchesContent = outer && names.includes("content") !== except;
    const group = this.peek() === "(";
    if (group && !groupAllowed) throw this.unexpected();
    const node = group ? this.group() : this.near();
    this.searchesContent = outer;
    return { node, group };
  }

  private column(): string {
    const name = this.take("string");
    const column = COLUMNS.find((known) => known === name.toLowerCase());
    if (!column) throw new Error(`no such column: ${name}`);
    return column;
  }

  private near(): Node {
    if (this.peek() === "string" && this.peek(1) === "(") {
      const name = this.tokens[this.at];
      if (name.source !== "NEAR") throw syntaxError(name.source);
      this.at += 2;
      let node = this.phrase();
      while (this.peek() === "string") {
        const next = this.phrase();
        if (node.type === "empty") node = next;
        else if (next.type !== "empty") node = join("and", node, next);
      }
      if (this.accept(",")) {
        const distance = this.tokens[this.at]?.source ?? "";
        this.take("string");
        if (!/^\d+$/.test(distance)) throw new Error(`expected integer, got "${distance}"`);
      }
      this.take(")");
      return node;
    }
    return this.phrase(this.accept("^"));
  }

  private phrase(atStart = false): Node {
    const words: string[] = atStart ? [lexeme(START)] : [];
    do {
      const tokens = tokenize(this.take("string")).map(lexeme);
      // The star belongs to the last token of its string.
      if (this.accept("*") && tokens.length > 0) tokens.push(`${tokens.pop()}:*`);
      words.push(...tokens);
    } while (this.accept("+"));
    if (words.length === (atStart ? 1 : 0)) return { type: "empty" };
    const query = this.searchesContent ? words.join(" <-> ") : lexeme("no such column");
    const kind = words.length > 1 ? "phrase" : words[0].endsWith("*") ? "prefix" : "word";
    this.leaves.push({ query, kind, excluded: false });
    return { type: "leaf", index: this.leaves.length - 1 };
  }
}

function join(type: "and" | "or", left: Node, right: Node): Node {
  // One flat list per operator: a query of a thousand words must not nest a thousand levels.
  if (left.type !== type) return { type, nodes: [left, right] };
  left.nodes.push(right);
  return left;
}

function print(node: Node, leaf: (index: number) => string): string {
  switch (node.type) {
    case "leaf":
      return leaf(node.index);
    case "not":
      return `(${print(node.node, leaf)} & !(${print(node.except, leaf)}))`;
    case "and":
      return `(${node.nodes.map((n) => print(n, leaf)).join(" & ")})`;
    case "or":
      return `(${node.nodes.map((n) => print(n, leaf)).join(" | ")})`;
    case "empty":
      throw new Error("unreachable: an empty node never joins another");
  }
}

/** What a file must hold for the weights of its leaves to add up to more than `reach`. True: nothing, false: no file can. */
function passing(leaves: readonly WeightedLeaf[], reach: number, depth = 0): Node | boolean {
  if (reach < 0) return true;
  if (leaves.reduce((sum, { weight }) => sum + weight, 0) <= reach) return false;
  // The query can double with each leaf. The light ones at the end count as held: that finds more files, never fewer.
  if (depth === MAX_NARROWING_LEAVES) return true;
  const [first, ...others] = leaves;
  const without = passing(others, reach, depth + 1);
  if (without === true) return true;
  const leaf: Node = { type: "leaf", index: first.index };
  const more = passing(others, reach - first.weight, depth + 1);
  const held: Node = typeof more === "boolean" ? leaf : { type: "and", nodes: [leaf, more] };
  return without ? { type: "or", nodes: [held, without] } : held;
}

/** Leaves out the files whose leaves weigh `reach` or less together. `leaves` has the heaviest first. */
export function narrow(search: KeywordSearch, driveId: string, leaves: readonly WeightedLeaf[], reach: number): KeywordSearch {
  const node = passing(leaves, reach);
  return typeof node === "boolean" ? search : { ...search, ...matching(node, driveId, search.leaves) };
}

function matching(node: Node, driveId: string, leaves: readonly Leaf[]): Pick<KeywordSearch, "whole" | "tree" | "eachLeaf"> {
  const eachLeaf: (string | null)[] = leaves.map(() => null);
  const tree = print(node, (index) => {
    eachLeaf[index] = `${driveLexeme(driveId, "split")} & (${leaves[index].query})`;
    return lexeme(String(index));
  });
  return { whole: `${driveLexeme(driveId, "whole")} & ${print(node, (index) => `(${leaves[index].query})`)}`, tree, eachLeaf };
}

/** Null when the pattern holds no token at all: it matches nothing. Throws FTS5's own message for a malformed one. */
export function parseKeywordSearch(pattern: string, driveId: string): KeywordSearch | null {
  // SQLite reads the pattern as a C string.
  const parser = new Parser(scan(pattern.split("\0", 1)[0]));
  const node = parser.parse();
  if (node.type === "empty") return null;
  const { leaves } = parser;
  return {
    ...matching(node, driveId, leaves),
    anyLeaf: `${driveLexeme(driveId, "split")} & (${leaves.map(({ query }) => `(${query})`).join(" | ")})`,
    leaves,
    isOr: node.type === "or" && node.nodes.every(({ type }) => type === "leaf"),
  };
}
