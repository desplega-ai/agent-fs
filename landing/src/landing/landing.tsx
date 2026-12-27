import { Content, CopyPrompt } from "./blocks"
import { blocksOf, codeOf, slug, VERSIONS, type Block } from "./model"

type Section = { title: Block; columns: Block[][]; layout: "hero" | "card" | "media" | "code" | "text" }

const isDrawing = (block: Block) => block.kind === "code" && block.lang === "mermaid"

/** What stands side by side in a section: the words and their picture, or each block of code with the words around it. */
function columnsOf(blocks: Block[]) {
  const media = blocks.filter((block) => block.kind === "img" || isDrawing(block))
  if (media.length) return [blocks.filter((block) => !media.includes(block)), media]
  const columns: Block[][] = [[]]
  blocks.forEach((block, at) => {
    columns[columns.length - 1].push(block)
    if (block.kind === "code" && blocks.slice(at + 1).some((later) => later.kind === "code")) columns.push([])
  })
  return columns
}

/** The file has headings, text, pictures and code. What a section contains decides its place on the wide page. */
function sectionsOf(blocks: Block[]) {
  const starts = blocks.flatMap((block, at) => (block.kind === "h1" || block.kind === "h2" ? [at] : []))
  return starts.map((start, n): Section => {
    const inside = blocks.slice(start + 1, starts[n + 1])
    const has = (kind: Block["kind"]) => inside.some((block) => block.kind === kind)
    const layout = n === 0 ? "hero" : has("img") ? "card" : inside.some(isDrawing) ? "media" : has("code") ? "code" : "text"
    return { title: blocks[start], columns: columnsOf(inside), layout }
  })
}

const BLOCKS = blocksOf(VERSIONS[VERSIONS.length - 1].lines, null)
const SECTIONS = sectionsOf(BLOCKS)
const PROMPT = BLOCKS.flatMap((block) => (block.kind === "code" && block.lang === "prompt" ? [codeOf(block.lines)] : [])).at(0)

/** The newest version of the file as a landing page, as wide as the docs. */
export function Landing() {
  return (
    <div className="landing">
      {SECTIONS.map(({ title, columns, layout }) => (
        <section key={title.key} data-layout={layout} id={title.kind === "h2" ? slug(title.line.text.slice(3)) : undefined}>
          <Content block={title} />
          {columns.map((blocks, at) => (
            <div className="part" key={at}>
              {blocks.map((block) => (
                <Content key={block.key} block={block} first={layout === "hero"} />
              ))}
              {layout === "hero" && at === 0 && PROMPT && <CopyPrompt text={PROMPT} />}
            </div>
          ))}
        </section>
      ))}
    </div>
  )
}
