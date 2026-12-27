import { useEffect, useRef, useState } from "react"

import { SearchPanel } from "./SearchPanel"

function isTyping(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
}

/** Cmd+K, Ctrl+K or `/` opens the search from every docs page. */
export function SearchDialog({ onReady }: { onReady: (open: () => void) => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  // A new key gives each opening a fresh panel.
  const [opened, setOpened] = useState(0)
  const pressedBeside = useRef(false)

  useEffect(() => {
    const open = () => {
      if (ref.current?.open) return
      setOpened((count) => count + 1)
      ref.current?.showModal()
    }
    onReady(open)
    const onKey = (event: KeyboardEvent) => {
      const shortcut = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k"
      if (!shortcut && !(event.key === "/" && !isTyping(event.target))) return
      event.preventDefault()
      // The docs home has the search on the page.
      const field = document.querySelector<HTMLInputElement>(".docs-home .search-field input")
      if (field) {
        field.focus()
        field.select()
      } else open()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onReady])

  return (
    <dialog
      ref={ref}
      className="search-dialog"
      aria-label="Search the docs"
      onPointerDown={(event) => {
        pressedBeside.current = event.target === event.currentTarget
      }}
      onClick={(event) => {
        // A reader who selects the text of the field can let go beside the dialog. That does not close it.
        if (pressedBeside.current && event.target === event.currentTarget) event.currentTarget.close()
      }}
    >
      {opened > 0 && <SearchPanel key={opened} autoFocus onLeave={() => ref.current?.close()} />}
    </dialog>
  )
}
