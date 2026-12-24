import { describe, expect, test } from "bun:test";
import { decodeHtmlEntities, extractHtmlText } from "../html.js";

const PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Harbour report &amp; notes</title>
  <style>.card { color: #c0ffee; font-family: sans-serif }</style>
  <script>const hidden = "<p>walrus</p>"; console.log(hidden);</script>
</head>
<body>
  <!-- a comment about pelicans -->
  <h1>Tide   tables</h1>
  <p>The <b>north</b> pier
     opens at dawn.</p>
  <table>
    <tr><th>Berth</th><th>Depth</th></tr>
    <tr><td>Seven</td><td>4.2&nbsp;m</td></tr>
  </table>
  <img src="data:image/png;base64,AAAA" alt="Lighthouse &amp; breakwater">
  <svg viewBox="0 0 10 10"><title>Depth chart</title><style/><text x="1" y="1">51.7%</text></svg>
  <template><p>heron</p></template>
  <noscript><p>cormorant</p></noscript>
  <ul><li>Ropes</li><li><a href="/buoys" title="Marker&#32;buoys">Buoys</a></li></ul>
  <p>first<br>second</p>
</body>
</html>`;

describe("extractHtmlText", () => {
  const extracted = extractHtmlText(PAGE);

  test("keeps what a reader sees, one block per line", async () => {
    const { text, noindex } = await extracted;
    expect(text).toBe(
      [
        "Harbour report & notes",
        "",
        "Tide tables",
        "",
        "The north pier opens at dawn.",
        "",
        "Berth\tDepth",
        "Seven\t4.2 m",
        "",
        "Lighthouse & breakwater",
        "Depth chart",
        "51.7%",
        "",
        "Ropes",
        "Marker buoys Buoys",
        "",
        "first",
        "second",
      ].join("\n")
    );
    expect(noindex).toBe(false);
  });

  test("drops markup, styles, scripts, comments, templates and noscript", async () => {
    const { text } = await extracted;
    for (const hidden of ["<", "doctype", "c0ffee", "walrus", "pelicans", "heron", "cormorant", "base64", "viewBox"]) {
      expect(text).not.toContain(hidden);
    }
  });

  test("inline elements do not break a word or join two", async () => {
    expect((await extractHtmlText("<p>un<b>break</b>able <i>two</i> <u>words</u></p>")).text).toBe("unbreakable two words");
  });

  test("pre keeps its lines", async () => {
    expect((await extractHtmlText("<pre>one\n  two</pre>")).text).toBe("one\ntwo");
  });

  test("text with no markup and an empty page", async () => {
    expect((await extractHtmlText("just words")).text).toBe("just words");
    expect((await extractHtmlText("")).text).toBe("");
    expect((await extractHtmlText("<html><head><style>p{}</style></head><body><script>1</script></body></html>")).text).toBe("");
  });

  test("an unclosed script hides the rest, as in a browser", async () => {
    expect((await extractHtmlText("<p>seen</p><script>if (a < b) { <p>unseen</p>")).text).toBe("seen");
  });

  test("a character reference split across parser chunks is decoded", async () => {
    // Text nodes over the parser's buffer arrive in several chunks.
    const long = "tide &amp; moon ".repeat(20_000);
    const out = (await extractHtmlText(`<p>${long}</p>`)).text;
    expect(out).not.toContain("&amp;");
    expect(out.length).toBe("tide & moon ".length * 20_000 - 1);
  });

  describe("a page longer than one slice", () => {
    // Each section ends where the clean-up or the decoder could cut wrongly: whitespace
    // that only `pre` keeps, references with no space between them, one word on its own.
    const SECTION = "<h2>Berth &amp; pier</h2><p>north  <b>quay</b>\n side</p><pre>tide \n \n low\t</pre><p>&nbsp;&#8364;&amp;&nbsp;</p><p>end</p>";

    test("gives the text of its sections, whatever the cuts fall on", async () => {
      const one = (await extractHtmlText(SECTION)).text;
      expect(one).toBe("Berth & pier\n\nnorth quay side\n\ntide\n\nlow\t\n\n€&\n\nend");
      const many = 3_000;
      expect((await extractHtmlText(SECTION.repeat(many))).text).toBe(Array(many).fill(one).join("\n\n"));
    });

    test.each([
      ["references with no space", "&#8364;".repeat(40_000), "€".repeat(40_000)],
      ["one word", "a".repeat(300_000), "a".repeat(300_000)],
      ["blank lines in the middle", `a${" \n".repeat(150_000)}b`, `a${"\n".repeat(150_000)}b`],
      ["blank lines at the end", `${"a ".repeat(50_000)}\n \n<b>b</b>`, `${"a ".repeat(50_000).trimEnd()}\n\nb`],
      ["blank lines at the start", `<i>a</i>${" \n".repeat(150_000)}b`, `a${"\n".repeat(150_000)}b`],
    ])("one long text node: %s", async (_, html, expected) => {
      const { text } = await extractHtmlText(`<pre>${html}</pre>`);
      expect(text === expected).toBe(true);
    });

    test("other work runs while it is read", async () => {
      const html = SECTION.repeat(20_000);
      let turns = 0;
      const timer = setInterval(() => { turns++; }, 0);
      try {
        await extractHtmlText(html);
      } finally {
        clearInterval(timer);
      }
      expect(turns).toBeGreaterThan(3);
    });
  });

  describe("noindex", () => {
    test.each([
      ['<meta name="robots" content="noindex">', true],
      ['<meta name="ROBOTS" content="nofollow, NoIndex">', true],
      ["<META NAME=robots CONTENT=' noindex '>", true],
      // Character references in either attribute are decoded, as a browser does.
      ['<meta name="robots" content="no&#105;ndex">', true],
      ['<meta name="ro&#98;ots" content="noindex">', true],
      ['<meta name="&#x52;OBOTS" content="nofollow&#44; NO&#x49;NDEX">', true],
      ['<meta name="ro&#98ots" content="no&#00000105ndex">', true],
      // Decoded once: `&amp;#105;` is the text `&#105;`.
      ['<meta name="robots" content="no&amp;#105;ndex">', false],
      ['<meta name="robots" content="index, follow">', false],
      ['<meta name="robots" content="noindexing">', false],
      ['<meta name="description" content="noindex">', false],
      ['<template><meta name="robots" content="noindex"></template>', false],
      ['<p>&lt;meta name="robots" content="noindex"&gt;</p>', false],
      ['<script>document.write(\'<meta name="robots" content="noindex">\')</script>', false],
    ])("%s → %p", async (html, expected) => {
      expect((await extractHtmlText(html)).noindex).toBe(expected);
    });
  });
});

describe("decodeHtmlEntities", () => {
  test("named, decimal and hex references", () => {
    expect(decodeHtmlEntities("caf&eacute; &lt;b&gt; &#233; &#xE9; &apos;&quot; &mdash; &euro; &alpha;")).toBe(
      "café <b> é é '\" — € α"
    );
  });

  test("128 to 159 are read as Windows-1252, as browsers do", () => {
    expect(decodeHtmlEntities("the pier&#146;s &#128;5 fee &#x97; daily")).toBe("the pier\u2019s \u20ac5 fee \u2014 daily");
  });

  test("a long script is dropped without being kept in memory as text", async () => {
    const script = `<script>${"var gauge = 'walrus';\n".repeat(200_000)}</script>`;
    expect((await extractHtmlText(`<p>before</p>${script}<p>after</p>`)).text).toBe("before\n\nafter");
  });

  test("a numeric reference needs no semicolon", () => {
    expect(decodeHtmlEntities("caf&#233 &#x41BC &#0065;")).toBe("café \u41BC A");
  });

  test("leaves what it does not know", () => {
    expect(decodeHtmlEntities("AT&T &bogus; &amp &#;")).toBe("AT&T &bogus; &amp &#;");
  });

  test("a reference to no character becomes U+FFFD", () => {
    expect(decodeHtmlEntities("&#0; &#xD800; &#9999999; &#x99999999999999999999;")).toBe("� � � �");
  });
});
