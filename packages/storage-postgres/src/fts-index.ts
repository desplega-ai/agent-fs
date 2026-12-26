/**
 * Builds tsvectors with the tokens of FTS5's `unicode61` tokenizer, so one
 * query matches the same files on both engines. Postgres's own text search
 * configurations split and stem differently, and `english` would drop words.
 */

/** The combining accents that `unicode61` drops. It splits a word at any other one. */
const ACCENTS = "\u0300-\u0304\u0306-\u030c\u030f\u0311\u031b\u0323-\u0328\u032d\u032e\u0330\u0331";

/**
 * Runs of letters, digits and private-use characters, with their accents.
 * shortcut: follows the runtime's Unicode version, `unicode61` stays at 6.1
 * and takes a newer character (a recent emoji) for a letter; add those ranges
 * when somebody searches for them.
 */
const TOKEN = new RegExp(`[\\p{L}\\p{N}\\p{Co}][\\p{L}\\p{N}\\p{Co}${ACCENTS}]*`, "gu");
const ACCENT = new RegExp(`[${ACCENTS}]`);
/** Letters that `unicode61` lower-cases to a plain one: the micro sign, long s, Greek symbols. */
const LETTER_VARIANT = /[µſϐϑϕϖϰϱϵẛι]/;

/** A lexeme holds at most 2,046 bytes. */
const MAX_TOKEN_CHARS = 500;

/** One tsvector holds a part of a document: Postgres refuses 1 MB, and keeps no more than 256 positions of a word. */
const PART_TOKENS = 4_000;
const PART_MAX_CHARS = 250_000;
const PART_WORD_POSITIONS = 256;
/** Repeated at the start of the next part: phrases up to this long cannot fall between two parts. */
const OVERLAP_TOKENS = 32;
/** Only a long gap between two words, or a very long word, makes a part longer than this, or lets it repeat more. */
const STORED_TEXT_MAX_CHARS = 500_000;
const STORED_TEXT_MAX_REPEATED = 50_000;

/** No token contains it, so no query reaches a lexeme that starts with it, not even `w*`. */
const RESERVED = "^";
/** Stands before the first token of a document, for FTS5's `^word`. */
export const START = RESERVED;

/** Lower case, and no accent on a Latin letter: `É` and `e` are one token. */
function fold(token: string): string {
  const lower = token.slice(0, MAX_TOKEN_CHARS).toLowerCase();
  if (/^[\x00-\x7f]*$/.test(lower)) return lower;
  return lower.replace(/[^\x00-\x7f]/gu, (char) => {
    if (ACCENT.test(char)) return "";
    if (char === "ς") return "σ";
    const variant = LETTER_VARIANT.test(char);
    const [base, ...accents] = char.normalize(variant ? "NFKD" : "NFD");
    return variant || (accents.length === 1 && /[a-z]/.test(base)) ? base : char;
  });
}

export function tokenize(text: string): string[] {
  return Array.from(text.matchAll(TOKEN), (match) => fold(match[0]));
}

/** Quotes a lexeme for tsvector and tsquery text. */
export function lexeme(text: string): string {
  return `'${text.replace(/['\\]/g, "$&$&")}'`;
}

/**
 * The lexeme that every part of a drive's documents carries. It lets the GIN
 * index narrow a search to the drive, and separates documents held in one part
 * (almost all) from the ones a query has to put together again.
 */
export function driveLexeme(driveId: string, documents: "whole" | "split"): string {
  return lexeme(`${RESERVED}${documents}:${driveId}`);
}

export interface DocumentPart {
  tsv: string;
  /** The part's text, in code points as Postgres counts characters. */
  charStart: number;
  charLength: number;
  /** The same text for `files_fts_texts`, or null when a search has to cut it out of the document. */
  text: string | null;
}

export function documentParts(driveId: string, content: string): DocumentPart[] {
  const parts: DocumentPart[] = [];
  let tokens: { word: string; start: number; end: number }[] = [];
  let counts = new Map<string, number>();
  const count = (word: string) => counts.set(word, (counts.get(word) ?? 0) + 1);

  const flush = () => {
    const positions = new Map<string, number[]>();
    if (parts.length === 0) positions.set(START, [1]);
    tokens.forEach(({ word }, i) => {
      const list = positions.get(word);
      if (list) list.push(i + 2);
      else positions.set(word, [i + 2]);
    });
    const start = parts.length === 0 ? 0 : tokens[0].start;
    parts.push({
      tsv: Array.from(positions, ([word, at]) => `${lexeme(word)}:${at.join(",")}`).join(" "),
      charStart: start,
      charLength: (tokens.at(-1)?.end ?? start) - start,
      text: null,
    });
  };

  let fresh = 0;
  for (const match of content.matchAll(TOKEN)) {
    const word = fold(match[0]);
    if (
      fresh > 0 &&
      (tokens.length >= PART_TOKENS || match.index - tokens[0].start > PART_MAX_CHARS || counts.get(word) === PART_WORD_POSITIONS)
    ) {
      flush();
      tokens = tokens.slice(-OVERLAP_TOKENS);
      counts = new Map();
      for (const token of tokens) count(token.word);
      fresh = 0;
    }
    count(word);
    tokens.push({ word, start: match.index, end: match.index + match[0].length });
    fresh++;
  }
  flush();
  parts.at(-1)!.charLength = content.length - parts.at(-1)!.charStart;

  const marker = driveLexeme(driveId, parts.length === 1 ? "whole" : "split");
  for (const part of parts) part.tsv = `${marker} ${part.tsv}`;
  finish(content, parts);
  return parts;
}

/** Rewrites UTF-16 offsets, and sets the texts. `parts` start in order, and may overlap. */
function finish(content: string, parts: DocumentPart[]): void {
  if (parts.length === 1) {
    parts[0].charLength = codePoints(content, 0, content.length);
    return;
  }
  let at = 0;
  let points = 0;
  let lastEnd = 0;
  for (const part of parts) {
    const end = part.charStart + part.charLength;
    points += codePoints(content, at, part.charStart);
    at = part.charStart;
    part.charStart = points;
    part.charLength = codePoints(content, at, end);
    // Without these limits, a long gap would be stored again in each of the next OVERLAP_TOKENS parts.
    // With them, the texts together take at most about twice the document.
    if (part.charLength <= STORED_TEXT_MAX_CHARS && lastEnd - part.charStart <= STORED_TEXT_MAX_REPEATED) {
      part.text = content.slice(at, end);
    }
    lastEnd = part.charStart + part.charLength;
  }
}

function codePoints(text: string, start: number, end: number): number {
  let count = end - start;
  for (let i = start; i < end; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit < 0xdc00 && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) count--;
  }
  return count;
}
