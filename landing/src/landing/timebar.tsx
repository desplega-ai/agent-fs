import { useEffect, useRef, useState } from "react"
import { ChevronLeft, ChevronRight, Pause, Play, X } from "lucide-react"

import { authorOf, VERSIONS } from "./model"
import type { Timeline } from "./timeline"
import { Words } from "./words"

const LAST = VERSIONS.length - 1

/** The history of the page: one tick for each version, in the color of its author, and why that version was made. */
export function TimeBar({ tl }: { tl: Timeline }) {
  const { index, changes, playing, linked, pick, play, stop, close } = tl
  const rail = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState(false)
  const version = VERSIONS[index]
  const author = authorOf(version.author)

  // A reader who opened the history with the keyboard goes on in it, and goes back to the same link after it.
  useEffect(() => {
    if (!linked.current) return
    rail.current?.focus({ preventScroll: true })
    // The landing is not back yet, so its link comes with the next frame.
    return () => void window.requestAnimationFrame(() => document.querySelector<HTMLElement>('.landing a[href="#history"]')?.focus({ preventScroll: true }))
  }, [linked])

  // The arrow keys go through the versions from anywhere on the page, and Escape closes the history.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      // A long line of code scrolls with the same keys.
      if (event.key !== "Escape" && event.target instanceof Element && event.target.closest("pre")) return
      const target: Partial<Record<string, number>> = { ArrowLeft: index - 1, ArrowRight: index + 1 }
      const to = target[event.key]
      if (event.key === "Escape") close()
      else if (to !== undefined) pick(to)
      else return
      event.preventDefault()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [index, pick, close])

  const at = (clientX: number) => {
    const { left, width } = rail.current!.getBoundingClientRect()
    return Math.max(0, Math.min(LAST, Math.floor(((clientX - left) / width) * VERSIONS.length)))
  }

  return (
    <section className="bar" aria-label="History of this page">
      <div className="bar-in">
        <div
          className="rail"
          ref={rail}
          role="slider"
          tabIndex={0}
          aria-label="Version"
          aria-valuemin={1}
          aria-valuemax={VERSIONS[LAST].version}
          aria-valuenow={version.version}
          aria-valuetext={`Version ${version.version} of ${VERSIONS[LAST].version}, by ${author.name}: ${version.message}`}
          onKeyDown={(event) => {
            const target: Partial<Record<string, number>> = { Home: 0, End: LAST, ArrowUp: index + 1, ArrowDown: index - 1 }
            const to = target[event.key]
            if (to === undefined) return
            event.preventDefault()
            pick(to)
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            event.currentTarget.setPointerCapture(event.pointerId)
            setDrag(true)
            pick(at(event.clientX))
          }}
          onPointerMove={(event) => {
            const to = at(event.clientX)
            if (drag && to !== index) pick(to)
          }}
          onPointerUp={() => setDrag(false)}
          onPointerCancel={() => setDrag(false)}
        >
          {VERSIONS.map((item, k) => (
            <span className="tick" key={item.version} data-who={item.author} data-on={k === index ? "" : undefined} data-v={item.version} title={`v${item.version}, ${authorOf(item.author).name}`} />
          ))}
        </div>
        <div className="bar-row">
          <div className="bar-keys">
            <button type="button" className="square" aria-disabled={index === 0} aria-label="Older version" onClick={() => pick(index - 1)}>
              <ChevronLeft aria-hidden="true" />
            </button>
            <button type="button" className="square" aria-disabled={index === LAST} aria-label="Newer version" onClick={() => pick(index + 1)}>
              <ChevronRight aria-hidden="true" />
            </button>
            <button type="button" className="square" aria-label={playing ? "Pause" : "Play the versions one after the other"} onClick={() => (playing ? stop() : play(index))}>
              {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
            </button>
          </div>
          <p className="bar-text" aria-live={playing ? "off" : "polite"}>
            <b data-who={author.id}>
              Version {version.version}, {author.name}
            </b>
            <span>
              {changes?.rewrite && "A rewrite. "}
              <Words line={version.message} />
            </span>
          </p>
          <button type="button" className="square bar-close" aria-label="Close the history" onClick={close}>
            <X aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
  )
}
