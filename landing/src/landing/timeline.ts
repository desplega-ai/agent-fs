import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { changesOf, VERSIONS } from "./model"

const LAST = VERSIONS.length - 1
/** How long the replay stays on one version, in milliseconds. */
const STAY = 1900

/** "#v13" opens version 13, and "#history" opens the newest one. */
function fromHash(hash: string) {
  if (hash === "#history") return LAST
  const index = VERSIONS.findIndex((version) => `#v${version.version}` === hash)
  return index < 0 ? null : index
}

/** Changes the address, and adds no step for the back button. */
function setAddress(url: string, state: unknown = window.history.state) {
  try {
    window.history.replaceState(state, "", url)
  } catch {
    // Safari allows 100 changes in 10 seconds. The page goes on, and a later change writes the address.
  }
}

export type Timeline = ReturnType<typeof useTimeline>

/** The page shows its newest version. When the reader opens the history, it shows any version, with what that version changed. */
export function useTimeline() {
  /** Index of the version the reader looks at, or null while the history is closed. */
  const [picked, setPicked] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)
  const timer = useRef(0)
  /** Where the reader was on the page when the history opened, and null while it is closed. */
  const place = useRef<number | null>(null)
  /** True when a link on this page opened the history. Then the back button closes it. */
  const linked = useRef(false)

  const stop = useCallback(() => {
    window.clearTimeout(timer.current)
    setPlaying(false)
  }, [])

  const show = useCallback((index: number) => {
    const target = Math.max(0, Math.min(LAST, index))
    place.current ??= window.scrollY
    setPicked(target)
    setAddress(`#v${VERSIONS[target].version}`)
    return target
  }, [])

  const pick = useCallback(
    (index: number) => {
      stop()
      show(index)
    },
    [show, stop],
  )

  /** Closes the history and brings the reader back to the place, and to the link, where it opened. */
  const leave = useCallback(() => {
    stop()
    setPicked(null)
    const top = place.current
    const byLink = linked.current
    place.current = null
    linked.current = false
    if (top === null) return
    window.requestAnimationFrame(() => {
      window.scrollTo({ top, behavior: "instant" })
      const link = document.querySelector<HTMLElement>('.landing a[href="#history"]')
      if (!byLink || !link) return
      // The bar that had the focus is gone. Without a new starting point, the next Tab in Firefox goes to the end of the page.
      window.getSelection()?.collapse(link, 0)
      link.focus({ preventScroll: true })
    })
  }, [stop])

  const close = useCallback(() => {
    if (linked.current) return window.history.back()
    setAddress(window.location.pathname + window.location.search)
    leave()
  }, [leave])

  /** Goes from one version to the next until the newest. From the newest, it starts again at the first. */
  const play = useCallback(
    (from: number) => {
      window.clearTimeout(timer.current)
      setPlaying(true)
      const step = (index: number) => {
        show(index)
        timer.current = window.setTimeout(() => (index < LAST ? step(index + 1) : stop()), STAY)
      }
      step(from >= LAST ? 0 : from + 1)
    },
    [show, stop],
  )

  // The address can name a version: on load, after a click on a link to one, and with the back button.
  useEffect(() => {
    const read = () => {
      const { hash, href } = window.location
      const index = fromHash(hash)
      // A click on a link adds a step, and only a new step has no state. The back button opens an old one.
      const clicked = window.history.state === null
      if (clicked) setAddress(href, { linked: index !== null && place.current === null })
      if (index !== null) {
        linked.current = window.history.state?.linked === true
        return pick(index)
      }
      if (!clicked || !hash) return leave()
      // Another link of the page, for example "Get started". Its section may not exist in the version that was on screen.
      place.current = null
      leave()
      window.requestAnimationFrame(() => document.getElementById(hash.slice(1))?.scrollIntoView())
    }
    const first = window.requestAnimationFrame(() => {
      const index = fromHash(window.location.hash)
      if (index !== null) pick(index)
    })
    window.addEventListener("hashchange", read)
    return () => {
      window.cancelAnimationFrame(first)
      window.removeEventListener("hashchange", read)
      window.clearTimeout(timer.current)
    }
  }, [pick, leave])

  const index = picked ?? LAST
  const changes = useMemo(() => (picked === null ? null : changesOf(VERSIONS, picked)), [picked])
  return { open: picked !== null, index, changes, playing, linked, pick, play, stop, close }
}
