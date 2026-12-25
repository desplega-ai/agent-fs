import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { tokenize } from "../fts-index.js";

/** Whole scripts. A character newer than Unicode 6.1 is a letter for FTS5 alone, see fts-index.ts. */
const RANGES = {
  "Latin, accents, Greek": [0x1, 0x37e],
  "Greek, Cyrillic": [0x384, 0x527],
  Armenian: [0x531, 0x58a],
  Devanagari: [0x900, 0x97f],
  "accented Latin": [0x1e00, 0x1f15],
  "digits above and below, currency": [0x2070, 0x20b9],
  "arrows, math, boxes, dingbats": [0x2190, 0x23f3],
  "Hiragana, Katakana": [0x3041, 0x3096],
  Han: [0x3400, 0x9fcc],
  Hangul: [0xac00, 0xd7a3],
  "Latin ligatures, full width": [0xff01, 0xffee],
  "older emoji": [0x1f300, 0x1f320],
  "rarer Han": [0x20000, 0x2a6d6],
} as const;

test("splits and folds text like FTS5's unicode61", () => {
  const db = new Database(":memory:");
  db.exec("CREATE VIRTUAL TABLE docs USING fts5(text, tokenize = 'unicode61'); CREATE VIRTUAL TABLE words USING fts5vocab(docs, 'instance'); BEGIN");
  const insert = db.prepare("INSERT INTO docs (rowid, text) VALUES (?, ?)");
  const text = (code: number) => `x${String.fromCodePoint(code)}Y`;
  const codes = Object.values(RANGES).flatMap(([from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i))
    .filter((code) => /\p{Assigned}/u.test(String.fromCodePoint(code)));
  for (const code of codes) insert.run(code, text(code));

  const expected = new Map<number, string[]>(codes.map((code) => [code, []]));
  for (const [code, word] of db.query("SELECT doc, term FROM words ORDER BY doc, offset").values() as [number, string][]) {
    expected.get(code)!.push(word);
  }
  const different = codes.filter((code) => tokenize(text(code)).join(" ") !== expected.get(code)!.join(" "));
  expect(different.map((code) => code.toString(16))).toEqual([]);
});
