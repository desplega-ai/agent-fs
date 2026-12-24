import { memo, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { useVirtualizer } from "@tanstack/react-virtual"
import type { LsEntry } from "@/api/types"

/** Up to this many entries the views mount every one, so the browser's find-in-page sees every name. */
export const RENDER_ALL_ENTRIES = 100
const OVERSCAN_PX = 400

export const remToPx = (rem: number) => rem * parseFloat(getComputedStyle(document.documentElement).fontSize)

interface VirtualEntriesProps {
  entries: LsEntry[]
  /** Height of every row in px, without `gap`. Rows are not measured, so nothing shifts while scrolling. */
  rowHeight: number
  gap?: number
  /** As many columns of at least this width as fit. One column when omitted. */
  minColumnWidth?: number
  /** The scrolling ancestor. It must be positioned. */
  scrollRef: RefObject<HTMLElement | null>
  children: (entry: LsEntry) => ReactNode
}

/** Mounts only the entries near the viewport of `scrollRef`. */
export function VirtualEntries({ entries, rowHeight, gap = 0, minColumnWidth, scrollRef, children }: VirtualEntriesProps) {
  const listRef = useRef<HTMLDivElement>(null)
  const anchorRef = useRef<{ index: number; offset: number } | null>(null)
  const [columns, setColumns] = useState(1)
  const [scrollMargin, setScrollMargin] = useState(0)
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const pitch = rowHeight + gap

  // "Recently changed" above the list loads and collapses on its own. It is
  // shorter than the overscan, so re-reading the offset on each render is enough.
  useLayoutEffect(() => setScrollMargin(listRef.current?.offsetTop ?? 0))

  useLayoutEffect(() => {
    const list = listRef.current
    const scroller = scrollRef.current
    if (!list || !scroller || !minColumnWidth) return
    const fit = () => Math.max(1, Math.floor((list.clientWidth + gap) / (minColumnWidth + gap)))
    setColumns(fit())
    if (anchorRef.current) {
      const { index, offset } = anchorRef.current
      scroller.scrollTop = list.offsetTop + Math.floor(index / columns) * pitch + offset
      anchorRef.current = null
    }
    const observer = new ResizeObserver(() => {
      if (fit() === columns) return
      // Keep the same entries in view when the column count changes.
      const top = scroller.scrollTop - list.offsetTop
      if (top > 0) anchorRef.current = { index: Math.floor(top / pitch) * columns, offset: top % pitch }
      setColumns(fit())
    })
    observer.observe(list)
    return () => observer.disconnect()
  }, [columns, gap, minColumnWidth, pitch, scrollRef])

  const virtualizer = useVirtualizer({
    count: Math.ceil(entries.length / columns),
    getScrollElement: () => scrollRef.current,
    // The virtualizer scrolls to this on mount: keep the position when list and grid swap.
    initialOffset: () => scrollRef.current?.scrollTop ?? 0,
    estimateSize: () => pitch,
    scrollMargin,
    overscan: Math.ceil(OVERSCAN_PX / pitch),
  })

  // The focused entry and its neighbours stay mounted, so scrolling away does
  // not drop focus and Tab moves one entry on. The ends are where Tab enters.
  const focused = focusedKey === null ? -1 : entries.findIndex((entry) => keyOf(entry) === focusedKey)
  const mounted = new Set([0, entries.length - 1])
  if (focused >= 0) for (const index of [focused - 1, focused, focused + 1]) mounted.add(index)
  for (const row of virtualizer.getVirtualIndexes()) {
    for (let column = 0; column < columns; column++) mounted.add(row * columns + column)
  }

  return (
    <div ref={listRef} className="relative" style={{ height: virtualizer.getTotalSize() - gap }}>
      {[...mounted]
        .filter((index) => index >= 0 && index < entries.length)
        .sort((a, b) => a - b)
        .map((index) => (
          <div
            key={keyOf(entries[index])}
            data-index={index}
            className="absolute"
            style={{
              top: Math.floor(index / columns) * pitch,
              left: `calc((100% + ${gap}px) / ${columns} * ${index % columns})`,
              width: `calc((100% + ${gap}px) / ${columns} - ${gap}px)`,
            }}
            onFocus={() => setFocusedKey(keyOf(entries[index]))}
          >
            <Entry entry={entries[index]} render={children} />
          </div>
        ))}
    </div>
  )
}

/** A folder can hold a file and a folder with the same name. */
const keyOf = (entry: LsEntry) => `${entry.type}/${entry.name}`

/** A scroll re-renders only VirtualEntries, so `render` is unchanged and mounted entries are skipped. */
const Entry = memo(function Entry({ entry, render }: { entry: LsEntry; render: (entry: LsEntry) => ReactNode }) {
  return render(entry)
})
