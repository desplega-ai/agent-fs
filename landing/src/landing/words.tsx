import { Fragment, type ReactNode } from "react"

import { tokenize, type Change } from "./model"

function linkProps(href: string) {
  return /^https?:/.test(href) ? { href, target: "_blank", rel: "noopener" } : { href }
}

/** Text in which a word never breaks at its hyphen: agent-fs, self-hosted. */
function whole(text: string): ReactNode {
  return text.split(/(\w+-\w+)/).map((part, index) =>
    index % 2 === 1 ? (
      <span key={index} className="nb">
        {part}
      </span>
    ) : (
      part
    ),
  )
}

/** Words that left can hold a piece of a link. Only its text shows. */
function plain(text: string) {
  return text.replace(/\]\([^)\s]*\)/g, "").replace(/\[|`|\*\*/g, "")
}

/** One line of Markdown, from the character `at`. With a change, the new words are marked and the old ones stand struck through. */
export function Words({ line, at = 0, change }: { line: string; at?: number; change?: Change }) {
  const { came, cuts } = change && change !== "new" ? change : { came: [], cuts: [] }
  const parts: ReactNode[] = []
  const cut = (from: number, to: number) => {
    for (const { at: place, text } of cuts) if (place > from && place <= to) parts.push(" ", <del key={`-${place}`}>{plain(text)}</del>)
  }
  for (const token of tokenize(line, at)) {
    if (token.type === "text") {
      // Text splits at the edges of the new words and at the places of the old ones.
      const inside = (point: number) => point > token.start && point < token.end
      const points = [token.start, ...new Set([...came.flat(), ...cuts.map((item) => item.at)].filter(inside)), token.end].sort((a, b) => a - b)
      points.slice(1).forEach((end, index) => {
        const start = points[index]
        const text = whole(line.slice(start, end))
        parts.push(came.some(([a, b]) => start >= a && end <= b) ? <ins key={start}>{text}</ins> : <span key={start}>{text}</span>)
        cut(start, end)
      })
      continue
    }
    const isNew = came.some(([a, b]) => a < token.end && b > token.start)
    const inner =
      token.type === "link" ? <a {...linkProps(token.href)}>{whole(token.text)}</a> : token.type === "code" ? <code>{token.text}</code> : <strong>{whole(token.text)}</strong>
    parts.push(isNew ? <ins key={token.start}>{inner}</ins> : <span key={token.start}>{inner}</span>)
    cut(token.start, token.end)
  }
  const early = cuts.filter((item) => item.at <= at)
  return (
    <>
      {early.map((item) => (
        <Fragment key={item.text}>
          <del>{plain(item.text)}</del>{" "}
        </Fragment>
      ))}
      {parts}
    </>
  )
}

/** The text of a comment: paragraphs, inline code and code blocks. */
export function Prose({ text }: { text: string }) {
  return text.split(/```[a-z]*\n([\s\S]*?)```/g).map((part, index) =>
    index % 2 === 1 ? (
      <pre key={index} tabIndex={0}>
        {part.replace(/\n$/, "")}
      </pre>
    ) : (
      part
        .split(/\n{2,}/)
        .filter((block) => block.trim())
        .map((block) => (
          <p key={block}>
            <Words line={block.trim()} />
          </p>
        ))
    ),
  )
}
