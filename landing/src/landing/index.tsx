import { useRef } from "react"

import { Header } from "@/site/Header"
import { LINKS } from "@/site/links"

import { Doc } from "./doc"
import { Landing } from "./landing"
import { TimeBar } from "./timebar"
import { useTimeline } from "./timeline"
import "./page.css"

const FOOT = [
  { text: "Docs", href: LINKS.docs },
  { text: "GitHub", href: LINKS.github },
  { text: "npm", href: LINKS.npm },
  { text: "Discord", href: LINKS.discord },
  { text: "Agent Swarm", href: LINKS.swarm },
]

/** The landing page is a Markdown file in agent-fs. A reader sees its newest version as a page, and can open the file with its history. */
export function Component() {
  const tl = useTimeline()
  const main = useRef<HTMLElement>(null)
  return (
    <div className="page" data-open={tl.open ? "" : undefined}>
      <Header
        skip={{
          href: "#file",
          label: "Skip to the content",
          // The address stays: in the history, it names the version on screen.
          onClick: (event) => {
            event.preventDefault()
            const file = main.current!
            // Only until the focus goes on. With a lasting tabindex, a click on the text would send the next Tab to the top.
            file.tabIndex = -1
            file.addEventListener("blur", () => file.removeAttribute("tabindex"), { once: true })
            file.focus({ preventScroll: true })
            file.scrollIntoView()
          },
        }}
        links={
          <>
            <a className="head-link" href={LINKS.docs}>
              Docs
            </a>
            <a className="head-link" href="#install">
              Install
            </a>
          </>
        }
      />
      <main id="file" ref={main}>{tl.open ? <Doc tl={tl} /> : <Landing />}</main>
      <footer className="foot">
        <ul>
          {FOOT.map((link) => (
            <li key={link.text}>
              <a href={link.href} {...(link.href.startsWith("/") ? {} : { target: "_blank", rel: "noopener" })}>
                {link.text}
              </a>
            </li>
          ))}
        </ul>
        <p>
          MIT license. Built by{" "}
          <a href={LINKS.labs} target="_blank" rel="noopener">
            Desplega Labs
          </a>
          .
        </p>
      </footer>
      {tl.open && <TimeBar tl={tl} />}
    </div>
  )
}
