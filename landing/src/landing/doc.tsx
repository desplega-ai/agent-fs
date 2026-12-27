import { useEffect, useMemo, useRef, useState } from "react"

import { useReducedMotion } from "@/site/hooks"

import { Content } from "./blocks"
import { authorOf, blocksOf, reasonsFor, slug, VERSIONS, type Block, type Comment } from "./model"
import type { Timeline } from "./timeline"
import { Prose } from "./words"

/** The comments that asked for a version, next to what changed. One is enough to say why, the others open on request. */
function Reasons({ comments }: { comments: Comment[] }) {
  const [all, setAll] = useState(false)
  const rest = comments.length - 1
  return (
    <aside className="reasons" aria-label="Why this changed">
      {comments.slice(0, all ? undefined : 1).map((comment) => (
        <div className="reason" key={comment.id}>
          {[comment, ...comment.replies].map((entry) => {
            const author = authorOf(entry.author)
            return (
              <div className="said" data-who={author.id} key={entry.createdAt}>
                <span className="face" aria-hidden="true">
                  {author.portrait ? <img src={author.portrait} alt="" width={240} height={240} /> : [...author.name][0]}
                </span>
                <b>{author.name}</b>
                <Prose text={entry.body} />
              </div>
            )
          })}
        </div>
      ))}
      {rest > 0 && !all && (
        <button type="button" className="more" onClick={() => setAll(true)}>
          {rest === 1 ? "1 more comment" : `${rest} more comments`}
        </button>
      )}
    </aside>
  )
}

/** The file as one version has it, with what that version changed, and who asked for it. */
export function Doc({ tl }: { tl: Timeline }) {
  const reduced = useReducedMotion()
  const box = useRef<HTMLDivElement>(null)
  const { index, changes } = tl
  const marked = changes !== null && !changes.rewrite
  const blocks = useMemo(() => blocksOf(VERSIONS[index].lines, changes?.rewrite ? null : changes), [index, changes])
  const comments = reasonsFor(index)
  // The comments stand beside the change that is nearest to the line of the first one. A rewrite and the first version
  // have no marks. Their place is the top of the page.
  const line = comments[0]?.line ?? 1
  const distance = (block: Block) => {
    const at = VERSIONS[index].lines.indexOf(block.kind === "code" ? block.lines[0].line : block.line) + 1
    return at === 0 ? Infinity : Math.abs(at - line)
  }
  const change = blocks.reduce((best, block, at) => (block.state && (!blocks[best].state || distance(block) < distance(blocks[best])) ? at : best), 0)

  // The change of the version comes on screen.
  useEffect(() => {
    if (!changes) return
    const target = box.current?.querySelector(".row[data-change]")
    if (!target) return
    const { top, bottom } = target.getBoundingClientRect()
    // The bar covers the rest of the window.
    const free = window.innerHeight - parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom)
    // When the change is on screen, the page can still be on its way to the one of the version before: stop it there.
    if (top > 80 && (bottom < free || top < free * 0.45)) window.scrollTo({ top: window.scrollY, behavior: "instant" })
    else window.scrollTo({ top: Math.max(0, window.scrollY + top - Math.max(110, free * 0.22)), behavior: reduced ? "instant" : "smooth" })
  }, [changes, reduced])

  // Page translation puts its own elements in place of the text. React then cannot change that text, and the page fails.
  return (
    <div className="doc" ref={box} data-marked={marked ? "" : undefined} translate="no">
      {blocks.map((block, at) => (
        <div
          className="row"
          key={block.key}
          id={block.kind === "h2" && block.state !== "gone" ? slug(block.line.text.slice(3)) : undefined}
          data-kind={block.kind}
          data-state={block.state}
          data-change={at === change ? "" : undefined}
        >
          <Content block={block} />
          {at === change && comments.length > 0 && <Reasons key={index} comments={comments} />}
        </div>
      ))}
    </div>
  )
}
