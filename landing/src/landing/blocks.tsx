import { Check, Copy, X } from "lucide-react"
import diagrams from "virtual:landing-diagrams"

import { useCopy } from "@/site/hooks"

import { codeOf, PICTURES, type Block, type CodeLine, type Picture } from "./model"
import { Words } from "./words"

function Pictures({ list, first }: { list: Picture[]; first?: boolean }) {
  return (
    <div className="pics" data-n={list.length}>
      {list.map(({ alt, src, caption }) => {
        const file = PICTURES[src]
        const props = {
          width: file?.width,
          height: file?.height,
          loading: first ? undefined : ("lazy" as const),
          fetchPriority: first ? ("high" as const) : undefined,
          decoding: "async" as const,
        }
        return (
          <figure key={src}>
            <img src={src} alt={alt} className={file?.dark ? "on-light" : undefined} {...props} />
            {file?.dark && <img src={file.dark} alt={alt} className="on-dark" {...props} />}
            {caption && <figcaption>{caption}</figcaption>}
          </figure>
        )
      })}
    </div>
  )
}

const COPY_ICON = { idle: Copy, copied: Check, failed: X }
const COPY_ANSWER = { idle: "", copied: "Copied", failed: "Copy failed" }

function CopyCommands({ text }: { text: string }) {
  const [state, copy] = useCopy(text)
  const Icon = COPY_ICON[state]
  return (
    <button type="button" className="copy-icon" onClick={copy} aria-label={state === "idle" ? "Copy the commands" : undefined} aria-live="polite" data-state={state}>
      <Icon aria-hidden="true" />
      <span className="unseen">{COPY_ANSWER[state]}</span>
    </button>
  )
}

export function CopyPrompt({ text }: { text: string }) {
  const [state, copy] = useCopy(text)
  const Icon = COPY_ICON[state]
  return (
    <button type="button" className="btn" onClick={copy} data-state={state}>
      <Icon aria-hidden="true" />
      {/* The label stays in its place, so that the button keeps its width. */}
      <span className="label">Copy install prompt</span>
      <span className="answer" aria-live="polite">
        {COPY_ANSWER[state]}
      </span>
    </button>
  )
}

function Code({ lang, lines }: { lang: string; lines: CodeLine[] }) {
  const now = codeOf(lines)
  const drawing = lang === "mermaid" ? diagrams[now] : undefined
  if (drawing) return <div className="code drawing" dangerouslySetInnerHTML={{ __html: drawing }} />
  // A prompt is text for an agent, so its lines wrap. Code scrolls sideways, also with the keys.
  const prompt = lang === "prompt"
  return (
    <div className={prompt ? "code prompt" : "code"}>
      <pre tabIndex={prompt ? undefined : 0}>
        <code>
          {lines.map(({ line, state }) => (
            <span key={line.id} data-state={state}>
              {line.text || "\u00a0"}
              {"\n"}
            </span>
          ))}
        </code>
      </pre>
      {now && lang === "bash" && <CopyCommands text={now} />}
      {now && prompt && <CopyPrompt text={now} />}
    </div>
  )
}

/** One block of the file: a heading, a paragraph, a line of pictures, or code. */
export function Content({ block, first }: { block: Block; first?: boolean }) {
  if (block.kind === "code") return <Code lang={block.lang} lines={block.lines} />
  const { kind, line, change } = block
  if (line.pictures) return <Pictures list={line.pictures} first={first} />
  const words = <Words line={line.text} at={line.text.match(/^(#+|-) /)?.[0].length ?? 0} change={change} />
  return kind === "h1" ? <h1>{words}</h1> : kind === "h2" ? <h2>{words}</h2> : <p className={kind === "li" ? "item" : undefined}>{words}</p>
}
