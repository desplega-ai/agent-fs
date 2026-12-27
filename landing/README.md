# agent-fs.dev

The landing page and the docs site. Static pages, built with Vite, React and [vite-react-ssg](https://github.com/Daydreamer-riri/vite-react-ssg), deployed by Vercel.

```bash
pnpm install
pnpm dev           # http://localhost:5173
pnpm build         # writes dist/
pnpm lint
pnpm history       # read the landing page again from agent-fs
pnpm search:eval   # does the docs search still find the right page?
pnpm search:eval "signed url"   # results for one query
```

| Path | What it is |
|---|---|
| `src/main.tsx` | Routes |
| `src/landing/` | The landing page: the wide page (`landing.tsx`), and the file with its history (`doc.tsx`, `timebar.tsx`) |
| `src/docs/` | The docs interface: frame, article and search |
| `src/site/` | What both share: colors, type, width, header, links, the 404 page |
| `src/content/doc-metadata.ts` | The list of docs pages. The menu, the search, `llms.txt` and the sitemap come from it |
| `docs-engine/` | Compiles `../docs/*.md` at build time and makes the operations page from `../docs/openapi.json` |
| `docs-engine/diagrams.json` | The drawings of all Mermaid diagrams |
| `content/markdown.ts` | The home page and `llms.txt` as Markdown, for agents |
| `middleware.ts` | Serves Markdown on `/` when a client asks for it |

## Change the landing page

The page is a file in agent-fs: `/landing.md` on the drive `agent-fs.dev` of our own server, with its pictures in `/art`. The site shows its newest version, and the link "open its history" opens the real history, with the comments that led to each change. So edit the file in agent-fs, with a message that says why, and then read it again:

```bash
agent-fs --drive agent-fs.dev edit /landing.md --old "..." --new "..." -m "Why"
pnpm history
```

To open the drive, you need a role on it: ask an admin of the org. For another drive or command, set `AGENT_FS="agent-fs --drive other"`.

That writes `src/landing/history.json`, `content/landing.ts` and the pictures that the file shows, to `public/art/`. Never edit those by hand. `history.json` is also the only place with the versions 1 to 29, from before the file moved to this drive. A person shows as "Owner", and an agent with the display name of its account. Only the portraits of the authors are not from the drive: `public/art/swarm-*.webp` and `hand.webp`. A new author can get a portrait in `src/landing/model.ts` and a color in `src/landing/page.css`, under the full display name.

- What a section contains decides its place on the wide page. A picture makes it one of three in a row, only text makes it one of two, and a diagram or code gets the full width.
- The title fits the width of the page exactly. After a change to it, measure it again: `h1` in `src/landing/page.css`.
- `#` and `##` headings, paragraphs, lists, code blocks, links and pictures work. A line with several pictures shows them side by side.
- A `bash` block gets a copy button. A `prompt` block is text for the reader's agent: its lines wrap, and its button says "Copy install prompt". The first section gets the same button.
- `![what the picture shows](/art/name.webp "caption")`: the caption is optional. If `/art/name-dark.webp` exists, the dark mode shows that one.
- `[words](#history)` opens the history. `#v13` in the address opens version 13.
- A comment shows next to the version of the author who resolved it. Resolve it after you save the version that answers it. Then wait one second before you save the next version, because agent-fs keeps these times in whole seconds.

## Keep it plain

- Delete text that the reader can act without. Say each fact once on a page.
- One filled button per view, named after what it does.
- No signs, badges, borders, icons or colors that carry no meaning. Monospace only for code.
- Header, text, pictures and footer end at the same two edges. Check 390, 1440 and 2560 px, in light and dark.

These come from [a list of UI rules](https://x.com/gwevans6/status/2135441238375489556) that Agent Swarm uses too.

## Diagrams

Diagrams are Mermaid, on the landing page and in the docs. They are drawn ahead of time, so that a visitor downloads no diagram code. After a change to one, run `pnpm dev` and open http://localhost:5173/scripts/diagrams.html. A build without the drawing fails and says so.
