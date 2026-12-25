// Text of an HTML page for the search index: what a reader sees, without markup, styles or scripts.

/** Dropped with everything inside them. */
const SKIPPED = new Set(["script", "style", "template", "noscript"]);

// A break before and after the element: 2 is a blank line, 1 a new line, CELL a tab.
const CELL = 0.5;
const BREAKS: Record<string, number> = { td: CELL, th: CELL };
for (const tag of "address article aside blockquote details dialog dl fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr main nav ol p pre section table ul".split(" ")) {
  BREAKS[tag] = 2;
}
for (const tag of "body br caption dd div dt figcaption head html li optgroup option summary tbody tfoot thead title tr".split(" ")) {
  BREAKS[tag] = 1;
}

/** Elements whose `alt` is the text a reader gets in place of the image. */
const WITH_ALT = new Set(["img", "area", "input"]);

// The 252 named character references of HTML 4, plus `apos`. HTML5 added about
// 2,000 rarer names; those stay as written.
const LATIN1 = (
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn " +
  "sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave " +
  "Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml " +
  "ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN " +
  "szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute " +
  "icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml " +
  "yacute thorn yuml"
).split(" ");
const OTHER = (
  "quot:22 amp:26 apos:27 lt:3c gt:3e OElig:152 oelig:153 Scaron:160 scaron:161 Yuml:178 fnof:192 " +
  "circ:2c6 tilde:2dc Alpha:391 Beta:392 Gamma:393 Delta:394 Epsilon:395 Zeta:396 Eta:397 Theta:398 " +
  "Iota:399 Kappa:39a Lambda:39b Mu:39c Nu:39d Xi:39e Omicron:39f Pi:3a0 Rho:3a1 Sigma:3a3 Tau:3a4 " +
  "Upsilon:3a5 Phi:3a6 Chi:3a7 Psi:3a8 Omega:3a9 alpha:3b1 beta:3b2 gamma:3b3 delta:3b4 epsilon:3b5 " +
  "zeta:3b6 eta:3b7 theta:3b8 iota:3b9 kappa:3ba lambda:3bb mu:3bc nu:3bd xi:3be omicron:3bf pi:3c0 " +
  "rho:3c1 sigmaf:3c2 sigma:3c3 tau:3c4 upsilon:3c5 phi:3c6 chi:3c7 psi:3c8 omega:3c9 thetasym:3d1 " +
  "upsih:3d2 piv:3d6 ensp:2002 emsp:2003 thinsp:2009 zwnj:200c zwj:200d lrm:200e rlm:200f " +
  "ndash:2013 mdash:2014 lsquo:2018 rsquo:2019 sbquo:201a ldquo:201c rdquo:201d bdquo:201e " +
  "dagger:2020 Dagger:2021 bull:2022 hellip:2026 permil:2030 prime:2032 Prime:2033 lsaquo:2039 " +
  "rsaquo:203a oline:203e frasl:2044 euro:20ac image:2111 weierp:2118 real:211c trade:2122 " +
  "alefsym:2135 larr:2190 uarr:2191 rarr:2192 darr:2193 harr:2194 crarr:21b5 lArr:21d0 uArr:21d1 " +
  "rArr:21d2 dArr:21d3 hArr:21d4 forall:2200 part:2202 exist:2203 empty:2205 nabla:2207 isin:2208 " +
  "notin:2209 ni:220b prod:220f sum:2211 minus:2212 lowast:2217 radic:221a prop:221d infin:221e " +
  "ang:2220 and:2227 or:2228 cap:2229 cup:222a int:222b there4:2234 sim:223c cong:2245 asymp:2248 " +
  "ne:2260 equiv:2261 le:2264 ge:2265 sub:2282 sup:2283 nsub:2284 sube:2286 supe:2287 oplus:2295 " +
  "otimes:2297 perp:22a5 sdot:22c5 lceil:2308 rceil:2309 lfloor:230a rfloor:230b lang:2329 " +
  "rang:232a loz:25ca spades:2660 clubs:2663 hearts:2665 diams:2666"
);
const NAMED = new Map<string, string>();
LATIN1.forEach((name, i) => NAMED.set(name, String.fromCodePoint(160 + i)));
for (const pair of OTHER.split(" ")) {
  const [name, hex] = pair.split(":");
  NAMED.set(name!, String.fromCodePoint(parseInt(hex!, 16)));
}

const WINDOWS_1252 = [
  0x20ac, 0, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0, 0x17d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0, 0x17e, 0x178,
];

/**
 * Decodes `&amp;`, `&#233;` and `&#xE9;`. A reference it does not know stays as written.
 * As in a browser, a numeric reference needs no closing semicolon.
 */
export function decodeHtmlEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|([a-zA-Z][a-zA-Z0-9]{1,31});)/g, (match, hex, dec, name) => {
    if (name !== undefined) return NAMED.get(name) ?? match;
    let code = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10);
    // Browsers read 128 to 159 as Windows-1252: `&#146;` is a right single quote.
    if (code >= 0x80 && code <= 0x9f) code = WINDOWS_1252[code - 0x80] || code;
    const invalid = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
    return invalid ? "\ufffd" : String.fromCodePoint(code);
  });
}

export interface HtmlText {
  text: string;
  /** The page asks not to be indexed: `<meta name="robots" content="noindex">`. */
  noindex: boolean;
}

/** How long the parser may run before other requests get a turn, and the most input it gets at a time. */
const SLICE_MS = 10;
const SLICE_BYTES = 8 * 1024;
/** Collected text is cleaned up in pieces of about this many characters. */
const PIECE_CHARS = 64 * 1024;

/** One space per run of spaces, and none next to a line break or tab. */
function cleanSpaces(text: string): string {
  return text.replace(/[^\S\n\t]+/g, " ").replace(/ ?([\n\t]) ?/g, "$1");
}

/**
 * The text of an HTML page, with a `noindex` flag.
 *
 * Bun's `HTMLRewriter` parses the page, so tags, comments, `<script>`,
 * `<style>`, `<template>` and `<noscript>` never reach the text. Block
 * elements and `<br>` become line breaks and table cells are separated by a
 * tab. `alt` and `title` attributes are kept, as is the text inside inline SVG.
 * A page the parser rejects gives empty text, like a PDF that cannot be read.
 *
 * A 10 MB page takes seconds, so the parser gets it in slices and the event
 * loop runs in between.
 */
export async function extractHtmlText(html: string): Promise<HtmlText> {
  const done: string[] = [];
  let out: string[] = [];
  let outChars = 0;
  let pendingBreak = 0;
  let skipDepth = 0;
  let preDepth = 0;
  let noindex = false;
  // The text node being read: decoded text not in `out` yet, whether the node had a word so far, and text to decode.
  let node = "";
  let nodeHasWord = false;
  let rest = "";

  const addText = (raw: string) => {
    if (outChars > PIECE_CHARS) {
      // Cut behind a word: the clean-up must see each run of whitespace whole.
      const piece = out.join("");
      const words = piece.trimEnd();
      done.push(cleanSpaces(words));
      out = [piece.slice(words.length)];
      outChars = 0;
    }
    const text = preDepth > 0 ? raw : raw.replace(/\s+/g, " ");
    if (text.trim() === "") {
      // Whitespace between inline elements still separates their words.
      if (text !== "" && pendingBreak === 0 && out.length > 0) out.push(nodeHasWord ? text : " ");
      return;
    }
    outChars += text.length;
    if (out.length > 0 && pendingBreak > 0) out.push(pendingBreak === CELL ? "\t" : pendingBreak === 1 ? "\n" : "\n\n");
    pendingBreak = 0;
    out.push(text);
  };
  const addBreak = (level: number) => {
    if (level > pendingBreak) pendingBreak = level;
  };

  const rewriter = new HTMLRewriter()
    .on("*", {
      element(el) {
        const tag = el.tagName.toLowerCase();
        // A void or self-closing element has no end tag and no content: `onEndTag` throws.
        const onEnd = (handler: () => void): boolean => {
          try {
            el.onEndTag(handler);
            return true;
          } catch {
            return false;
          }
        };
        if (SKIPPED.has(tag)) {
          if (onEnd(() => { skipDepth--; })) skipDepth++;
          return;
        }
        if (skipDepth > 0) return;

        // `getAttribute` returns the value as written: `no&#105;ndex` is `noindex` to a browser.
        const decoded = (name: string) => decodeHtmlEntities(el.getAttribute(name) ?? "");
        if (tag === "meta" && decoded("name").trim().toLowerCase() === "robots") {
          const directives = decoded("content").toLowerCase().split(",").map((d) => d.trim());
          if (directives.includes("noindex")) noindex = true;
        }

        const level = BREAKS[tag] ?? 0;
        addBreak(level);
        if (tag === "pre" && onEnd(() => { preDepth--; addBreak(level); })) preDepth++;
        else if (level > 0) onEnd(() => addBreak(level));

        const alt = WITH_ALT.has(tag) ? el.getAttribute("alt") : null;
        const title = el.getAttribute("title");
        for (const attr of [alt, title]) {
          if (attr?.trim()) {
            addText(" ");
            addText(decodeHtmlEntities(attr));
            addText(" ");
          }
        }
      },
    })
    .onDocument({
      text(chunk) {
        // Text inside a dropped element, such as a long script, is not kept at all.
        if (skipDepth > 0) return;
        // The parser splits one text node across chunks, sometimes inside a character
        // reference. Decode up to the last space or `;`: no reference goes on after one.
        const cut = chunk.lastInTextNode ? chunk.text.length
          : Math.max(chunk.text.lastIndexOf(" "), chunk.text.lastIndexOf(";")) + 1;
        if (cut > 0 || chunk.lastInTextNode) {
          const decoded = decodeHtmlEntities(rest + chunk.text.slice(0, cut));
          node += decoded;
          nodeHasWord ||= /\S/.test(decoded);
          rest = "";
        }
        rest += chunk.text.slice(cut);
        if (chunk.lastInTextNode || (nodeHasWord && node.length > PIECE_CHARS)) {
          addText(node);
          node = "";
        }
        if (chunk.lastInTextNode) nodeHasWord = false;
      },
    });

  const bytes = new TextEncoder().encode(html);
  let offset = 0;
  let size = SLICE_BYTES;
  let started = performance.now();
  let turnEnd = started + SLICE_MS;
  const slices = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const now = performance.now();
      // Badly nested tags cost far more per byte, so a slow slice makes the next one smaller.
      size = now - started > SLICE_MS ? Math.max(size >> 1, 64) : Math.min(size * 2, SLICE_BYTES);
      if (now > turnEnd) {
        await new Promise((resolve) => setImmediate(resolve));
        turnEnd = performance.now() + SLICE_MS;
      }
      started = performance.now();
      if (offset >= bytes.length) controller.close();
      else controller.enqueue(bytes.subarray(offset, (offset += size)));
    },
  });

  try {
    if (bytes.length <= SLICE_BYTES) rewriter.transform(html);
    // The page comes back unchanged. Reading it is what drives the parser.
    else for await (const _ of rewriter.transform(new Response(slices)).body!);
  } catch (err) {
    const message = String(err instanceof Error ? err.message : err).replace(/[\r\n]+/g, " ");
    console.error(`[agent-fs] HTML text extraction failed: ${message}`);
    return { text: "", noindex };
  }

  done.push(cleanSpaces(out.join("")));
  return { text: done.join("").trim(), noindex };
}
