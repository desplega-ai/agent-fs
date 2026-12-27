import type { MouseEventHandler, ReactNode } from "react"
import { Moon, Sun } from "lucide-react"

import { LINKS } from "./links"
import { GitHubLogo } from "./logos"
import { Mark } from "./Mark"
import { useTheme } from "./theme"

type Props = {
  /** Next to the name, for example a link to the start of the docs. */
  part?: ReactNode
  /** Where "Skip" goes, and what it says. */
  skip: { href: string; label: string; onClick?: MouseEventHandler }
  children?: ReactNode
  links?: ReactNode
  /** After the links, at the right edge. */
  end?: ReactNode
}

/** The line at the top of every page. It has the width of the page below it. */
export function Header({ part, skip, children, links, end }: Props) {
  const { theme, toggle } = useTheme()
  return (
    <header className="head">
      <a className="head-skip" href={skip.href} onClick={skip.onClick}>
        {skip.label}
      </a>
      <div className="head-in">
        <div className="head-name">
          <a className="head-brand" href="/" aria-label="agent-fs, home">
            <Mark />
            agent-fs
          </a>
          {part}
        </div>
        {children}
        <nav className="head-links" aria-label="Main">
          {links}
          <a className="head-icon" href={LINKS.github} target="_blank" rel="noopener" aria-label="agent-fs on GitHub">
            <GitHubLogo />
          </a>
          <button type="button" className="head-icon" onClick={toggle} aria-label={theme === "dark" ? "Use light colors" : "Use dark colors"}>
            {theme === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
          </button>
          {end}
        </nav>
      </div>
    </header>
  )
}
