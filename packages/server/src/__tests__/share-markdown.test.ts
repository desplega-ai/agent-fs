import { describe, test, expect } from "bun:test";
import { renderMarkdownDocument } from "../share/markdown.js";
import { buildCsp, pageScripts, renderSharePage } from "../share/render.js";
import { SHARE_ASSETS } from "../share/client.js";

const render = (md: string) => renderMarkdownDocument(md);

/** No real tag may carry an event handler, and nothing may open a script. */
function expectInert(html: string) {
  expect(html).not.toMatch(/<script/i);
  expect(html).not.toMatch(/<(img|iframe|svg|object|embed|style)\b/i);
  expect(html).not.toMatch(/<[a-z][^>]*\son\w+=/i);
  expect(html).not.toMatch(/href="(?!https?:|mailto:|#)/i);
}

describe("share markdown: structure", () => {
  test("headings get unique ids and anchor links; the TOC skips a lone title", () => {
    const doc = render("# Title\n\n## Intro\n\n### Detail\n\n## Intro\n\n#### Deep\n");
    expect(doc.html).toContain('<h2 id="intro">Intro<a class="anchor" href="#intro"');
    expect(doc.html).toContain('<h2 id="intro-1">');
    expect(doc.toc.map((e) => [e.level, e.id])).toEqual([
      [2, "intro"],
      [3, "detail"],
      [2, "intro-1"],
    ]);
  });

  test("a repeated heading takes the first free suffix, also around headings that look like one", () => {
    const ids = (titles: string[]) =>
      [...render(titles.map((t) => `## ${t}\n`).join("\n")).html.matchAll(/<h2 id="([^"]+)"/g)].map((m) => m[1]);
    expect(ids(["a", "a-1", "a", "a", "a-1", "a-2", "a"])).toEqual(["a", "a-1", "a-2", "a-3", "a-1-1", "a-2-1", "a-4"]);
    expect(ids(["a-2", "a", "a", "a", "!", "?"])).toEqual(["a-2", "a", "a-1", "a-3", "section", "section-1"]);
  });

  test("thousands of equal headings do not block the server", () => {
    // A search from suffix 1 for each heading took about 10 s here, over the 5 s limit of a test.
    const doc = render("# a\n".repeat(4000));
    expect(doc.html).toContain('<h1 id="a-3999">');
  });

  test("frontmatter becomes a metadata card, not text", () => {
    const doc = render("---\ntitle: Plan\ntags: [a, b]\ndraft: true\nurl: https://x.example/p\n---\n# Body\n");
    expect(doc.frontmatter).toContain("<dt>title</dt><dd>Plan</dd>");
    expect(doc.frontmatter).toContain('<span class="chip">a</span><span class="chip">b</span>');
    expect(doc.frontmatter).toContain('<span class="fm-bool">true</span>');
    expect(doc.frontmatter).toContain('href="https://x.example/p"');
    expect(doc.html).not.toContain("title: Plan");
    expect(doc.html).toContain('<h1 id="body">');
  });

  test("frontmatter that is not a mapping is shown as escaped source", () => {
    const doc = render("---\n- <b>x</b>\n- : [\n---\ntext\n");
    expect(doc.frontmatter).toContain('<pre class="fm-raw">');
    expect(doc.frontmatter).toContain("&lt;b&gt;x&lt;/b&gt;");
  });

  test("a long YAML list behind aliases is cut off by the node budget", () => {
    const doc = render(`---\na: &a [${"x, ".repeat(300)}x]\nb: *a\nc: *a\nd: *a\n---\nok\n`);
    expect(doc.frontmatter).toContain('<span class="chip">…</span>');
    expect(doc.frontmatter!.match(/class="chip"/g)!.length).toBeLessThan(410);
  });

  test("frontmatter with more than 10 YAML aliases is shown as source", () => {
    const aliases = (n: number) => `---\na: &a [x]\nb: [${Array(n).fill("*a").join(", ")}]\n---\nok\n`;
    expect(render(aliases(10)).frontmatter).toContain('<dl class="fm">');
    expect(render(aliases(11)).frontmatter).toContain('<pre class="fm-raw">a: &amp;a [x]');
    // Asterisks in text are not aliases.
    expect(render(`---\nabout: Q&A ${"**bold** 2*3 ".repeat(9)}\n---\nok\n`).frontmatter).toContain('<dl class="fm">');
  });

  test("GitHub callouts, task lists and footnotes", () => {
    const doc = render(
      "> [!WARNING]\n> Careful here\n\n- [x] done\n- [ ] todo\n\nSee this[^n] and again[^n].\n\n[^n]: The note.\n"
    );
    expect(doc.html).toContain('<div class="callout callout-warning"><p class="callout-title">Warning</p><p>Careful here</p>');
    expect(doc.html).toContain('<li class="task"><input type="checkbox" disabled checked> done</li>');
    expect(doc.html).toContain('<li class="task"><input type="checkbox" disabled> todo</li>');
    expect(doc.html).toContain('<sup class="fnref"><a href="#fn:n" id="fnref:n">1</a></sup>');
    expect(doc.html).toContain('id="fnref:n-2"');
    expect(doc.html).toContain('<li id="fn:n"><p>The note. <a class="fn-back" href="#fnref:n"');
    expect(doc.html).not.toContain("[^n]:");
  });

  test("math, mermaid and highlighted code are marked for the client and flagged", () => {
    const doc = render("Inline $a_1 * b_2$ and\n\n$$\n\\sum x\n$$\n\n```mermaid\ngraph TD; A-->B\n```\n\n```ts\nconst x = 1;\n```\n");
    expect(doc.html).toContain('<span class="math math-inline">a_1 * b_2</span>');
    expect(doc.html).toContain('<span class="math math-display">\\sum x</span>');
    expect(doc.html).toContain('<pre class="mermaid-src"><code>graph TD; A--&gt;B');
    expect(doc.html).toContain('<div class="code-block" data-lang="ts"><pre class="code"><code class="language-ts">');
    expect(doc.features).toEqual({ mermaid: true, math: true, highlight: true });
  });

  test("dollars in prose and in code are left alone", () => {
    const doc = render("It costs $5 and $10 today.\n\n`echo $HOME $PATH`\n\n```sh\necho $a $b\n```\n");
    expect(doc.html).not.toContain('class="math');
    expect(doc.html).toContain("<code>echo $HOME $PATH</code>");
    expect(doc.html).toContain("echo $a $b");
    expect(doc.features.math).toBe(false);
  });

  test("a plain document needs no client renderer", () => {
    expect(render("# Hi\n\nplain `code`\n\n```\nno language\n```\n").features).toEqual({
      mermaid: false,
      math: false,
      highlight: false,
    });
  });
});

describe("share markdown: nothing from the file becomes markup", () => {
  test("math, mermaid, frontmatter and footnotes are escaped text", () => {
    const doc = render(
      [
        "---",
        'title: "<script>alert(1)</script>"',
        "x: <img src=x onerror=alert(1)>",
        "---",
        "Math $<img src=x onerror=alert(1)>$ here.",
        "",
        "$$</span><script>alert(1)</script>$$",
        "",
        "```mermaid",
        'graph TD; A["<img src=x onerror=alert(1)>"]',
        "```",
        "",
        "ref[^x]",
        "",
        "[^x]: <script>alert(3)</script>",
      ].join("\n")
    );
    expectInert(doc.html);
    expectInert(doc.frontmatter!);
    expect(doc.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(doc.frontmatter).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  test("a hostile code-fence language is dropped", () => {
    const doc = render('```js" onmouseover="alert(1)\nx\n```\n');
    expectInert(doc.html);
    expect(doc.html).not.toContain("onmouseover=\"");
  });

  test("placeholders cannot be forged, and never land in an attribute", () => {
    const doc = render("forged \uE0000\uE001 text $x$\n\n[link](https://ok.example/$a\"b$) [frag](#sec\"tion)\n");
    expectInert(doc.html);
    expect(doc.html).not.toContain("\uE000");
    expect(doc.html).toContain("\uFFFD");
    expect(doc.html).not.toMatch(/href="[^"]*<span/);
  });

  test("display math inside inline math is part of it", () => {
    expect(render("$a$$q$$b$ [l](https://ok.example/$a$$q$$b$)").html).toBe(
      '<p><span class="math math-inline">a$$q$$b</span> ' +
        '<a href="https://ok.example/$a$$q$$b$" rel="noopener noreferrer nofollow" target="_blank">l</a></p>\n'
    );
  });

  test("math-like text stays escaped in every kind of code block", () => {
    for (const md of [
      "```\n$<b>x</b>$\n```\n",
      "para\n\n    $<b>x</b>$\n",
      "> ~~~\n> $<b>x</b>$\n> ~~~\n",
      "- item\n\n  ~~~\n  $<b>x</b>$\n  ~~~\n",
      "```\na\n    ```\n$<b>x</b>$\n```\n",
      "`a` $<b>x</b>$ `b`\n",
    ]) {
      const html = render(md).html;
      expect(html).not.toContain("<b>");
      expect(html).toContain("&lt;b&gt;");
    }
  });

  test("only http(s), mailto and in-page fragment links survive", () => {
    const doc = render("[a](javascript:alert(1)) [b](#goals) [c](/rel) <https://ok.example> www.ok.example\n");
    expect(doc.html).toContain('<a href="#goals">b</a>');
    expect(doc.html).toContain('href="https://ok.example"');
    expect(doc.html).not.toContain("javascript:");
    expect(doc.html).not.toContain('href="/rel"');
    expectInert(doc.html);
  });
});

describe("share markdown: long nested blocks", () => {
  const LONG = "x".repeat(3_000);

  test("render like short ones", () => {
    const doc = (t: string) =>
      `*${t} **${t} ~~${t}~~ $a<b$** [^n]* ![*${t}*](u) [**${t}**](https://a.example/)\n\n` +
      `- ${t}\n  - [ ] ${t}\n    1. *${t}*\n\n       > [!NOTE]\n       > **${t}**[^m]\n  - ${t}\n\n` +
      `|a|\n|-|\n|**${t}**|\n\n[^m]: M *${t}*\n[^n]: N\n`;
    const long = render(doc(LONG));
    const short = render(doc("x"));
    expect(long.html.replaceAll(LONG, "x")).toBe(short.html);
    expect(long.words).toBe(short.words);
    expect(short.html).toContain('<div class="callout callout-note">');
  });

  test("a heading keeps its text in the table of contents", () => {
    const doc = render(`# *${LONG} **b***\n\n## c\n\n# d`);
    expect(doc.toc[0]).toEqual({ level: 1, id: LONG.slice(0, 80), text: `${LONG} b` });
  });

  test("placeholder characters in the source stay text", () => {
    expect(render(`\uE000h0\uE001 *${LONG}*`).html).toBe(`<p>\uFFFDh0\uFFFD <em>${LONG}</em></p>\n`);
  });

  // The parser decodes these after the source was checked. The last case never ended.
  for (const [open, close] of [["&#xE000;", "&#xE001;"], ["&#XE000;", "&#XE001;"], ["&#57344;", "&#57345;"]]) {
    test(`placeholder characters written as ${open} stay text`, () => {
      const html = (source: string) => render(source).html;
      expect(html(`before ${open}h999${close} after\n\nnext`)).toBe("<p>before \uFFFDh999\uE001 after</p>\n<p>next</p>\n");
      expect(html(`$x$ ${open}0${close}`)).toBe('<p><span class="math math-inline">x</span> \uFFFD0\uE001</p>\n');
      expect(html(`**${LONG}${open}h0${close}**`)).toBe(`<p><strong>${LONG}\uFFFDh0\uE001</strong></p>\n`);
    });
  }
});

describe("share markdown: bounded work on hostile input", () => {
  test("a table whose missing cells outnumber the limit is shown as source", () => {
    const table = (rows: number) => `${"|a".repeat(128)}|\n${"|-".repeat(128)}|\n${"|b\n".repeat(rows)}`;
    expect(render(table(1_900)).html).toStartWith('<div class="table-wrap">');
    const doc = render(`---\nt: 1\n---\n<b>\n\n$x$\n\n${table(2_000)}`);
    expect(doc.html).toStartWith("<pre>---\nt: 1\n---\n&lt;b&gt;");
    expect(doc).toMatchObject({ frontmatter: null, toc: [], features: { math: false } });
  });

  test("math in a reference link is written out at most 1 MB", () => {
    const display = `$$${"b".repeat(8_000)}$$`;
    for (const math of [display, `$a${display}c$`]) {
      const uses = (n: number) => render(`[a]: https://a.example/${math}\n\n${"[a] ".repeat(n)}`).html;
      expect(uses(100).match(/<a /g)!.length).toBe(100);
      expect(uses(4_000).length).toBeLessThan(1_200_000);
    }
  });

  for (const [name, input] of [
    ["lone dollars", "$a ".repeat(80_000)],
    ["unmatched backtick runs", Array.from({ length: 600 }, (_, i) => "`".repeat(i + 1)).join(" x ")],
    ["one long backtick run", "`".repeat(200_000)],
    ["nested emphasis", "*a ".repeat(40_000) + "b* ".repeat(40_000)],
    ["unclosed frontmatter", "---\n" + "k: v\n".repeat(50_000)],
    ["heading with display math full of '<'", "# $$" + "<".repeat(120_000) + "$$\n"],
    ["many footnotes", Array.from({ length: 5_000 }, (_, i) => `r[^f${i}]`).join(" ") + "\n\n" + Array.from({ length: 5_000 }, (_, i) => `[^f${i}]: d`).join("\n")],
  ] as const) {
    test(name, () => {
      const started = performance.now();
      render(input);
      expect(performance.now() - started).toBeLessThan(1500);
    });
  }
});

describe("share page: CSP follows the document", () => {
  test("renderers are allowed only when the document uses them", () => {
    const plain = buildCsp(null, pageScripts({ kind: "markdown", doc: render("# a"), source: "# a" }));
    expect(plain).toMatch(/script-src 'sha256-[^']+' 'sha256-[^']+'(;|$)/);
    expect(plain).not.toContain("cdn.jsdelivr.net");

    const rich = buildCsp(null, pageScripts({ kind: "markdown", doc: render("$x$\n\n```mermaid\na\n```"), source: "" }));
    expect(rich).toContain(SHARE_ASSETS.mermaid.src);
    expect(rich).toContain(SHARE_ASSETS.katex.src);
    expect(rich).toContain(`style-src 'unsafe-inline' ${SHARE_ASSETS.katexCss.src}`);
    expect(rich).toContain(`font-src ${SHARE_ASSETS.katexFonts}`);
    expect(rich).not.toContain(SHARE_ASSETS.highlight.src);
    expect(rich).not.toContain("'unsafe-inline' 'sha256");

    // Error pages and other responses built without page scripts stay script-free.
    expect(buildCsp(null)).not.toContain("script-src");
  });

  test("TOC, theme picker, source view and reading time on the page", () => {
    const source = "# T\n\n## One\n\ntext\n\n## Two\n\n## Three\n";
    const page = renderSharePage({
      token: "tok",
      filename: "doc.md",
      size: source.length,
      mime: "text/markdown",
      expiresAt: new Date(Date.now() + 3_600_000),
      now: new Date(),
      viewsLeft: null,
      body: { kind: "markdown", doc: render(source), source },
    });
    expect(page).toContain('<nav class="toc" aria-label="Contents">');
    expect(page).toContain('<details class="toc-mobile">');
    expect(page).toContain('<select class="theme-select js-only" aria-label="Theme">');
    expect(page).toContain('<pre class="source" hidden># T');
    expect(page).toContain("1 min read");
    expect(page).toContain('<main class="wide">');
  });

  test("short documents get no TOC", () => {
    const source = "# T\n\n## One\n\ntext\n";
    const page = renderSharePage({
      token: "tok",
      filename: "doc.md",
      size: 1,
      mime: "text/markdown",
      expiresAt: new Date(Date.now() + 3_600_000),
      now: new Date(),
      viewsLeft: null,
      body: { kind: "markdown", doc: render(source), source },
    });
    expect(page).not.toContain('class="toc');
    expect(page).toContain("<main>");
  });
});
