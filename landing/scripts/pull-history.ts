// The landing page is a file in agent-fs, /landing.md. This script reads it, with its versions, its comments and its
// pictures, and writes what the site needs: src/landing/history.json, content/landing.ts and public/art/. So to change the page, change the
// file in agent-fs, then run:
//
//   pnpm history
//   AGENT_FS="agent-fs --drive agent-fs.dev" pnpm history    # another drive, or another command
//
// After a change to a Mermaid diagram, also open scripts/diagrams.html (see docs-engine/diagrams.ts).

import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const FILE = "/landing.md"
const landing = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const [command, ...options] = (process.env.AGENT_FS ?? "agent-fs").split(" ")

const run = (...args: string[]) => execFileSync(command, [...options, ...args], { encoding: "utf8", maxBuffer: 1 << 26 })
const json = <T>(...args: string[]) => JSON.parse(run("--json", ...args)) as T

type Member = { userId: string; displayName: string | null; email: string }
type Entry = { version: number; author: string; createdAt: string; message: string | null }
type Reply = { author: string; body: string; createdAt: string }
type Comment = Reply & { id: string; lineStart: number | null; resolvedBy: string | null; resolvedAt: string | null; replies?: Reply[] }

// "Fact checker" is `checker` in the CSS and in the names of the portraits.
const names = new Map(json<{ members: Member[] }>("members").members.map((member) => [member.userId, member.displayName ?? member.email]))
const idOf = (user: string) => (names.get(user) ?? user).toLowerCase().split(" ").at(-1)!

const log = json<{ versions: Entry[] }>("log", FILE, "--limit", "500").versions.sort((a, b) => a.version - b.version)
const newest = run("cat", "--raw", FILE)

type Change = { type: "add" | "remove" | "context"; content: string; newLine?: number; oldLine?: number }

/** agent-fs prints no old version, but its diff to the newest one has every line that changed. The rest is the same. */
function textOf(version: number) {
  const last = log[log.length - 1].version
  if (version === last) return newest
  const now = newest.split("\n")
  const then: string[] = []
  let next = 0
  const { changes, source } = json<{ changes: Change[]; source: string }>("diff", FILE, "--v1", String(version), "--v2", String(last))
  if (source !== "content") throw new Error(`agent-fs could not compare version ${version}: its storage does not keep the content of old versions`)
  for (const { type, content, newLine, oldLine } of changes) {
    if (newLine !== undefined) {
      then.push(...now.slice(next, newLine - 1))
      next = newLine
    }
    if (type !== "add" && oldLine !== undefined) then.push(content)
  }
  return [...then, ...now.slice(next)].join("\n")
}

const versions = log.map(({ version, author, createdAt, message }) => ({ version, author: idOf(author), message: message ?? "", createdAt, text: `${textOf(version).trimEnd()}\n` }))

/** A comment belongs to the version that answered it: the last one that its resolver saved before resolving it. */
function answeredIn({ resolvedBy, resolvedAt }: Comment) {
  if (!resolvedBy || !resolvedAt) return null
  return log.findLast((entry) => entry.author === resolvedBy && entry.createdAt <= resolvedAt)?.version ?? null
}

const said = ({ author, body, createdAt }: Reply) => ({ author: idOf(author), body, createdAt })
const comments = json<{ comments: Comment[] }>("comment", "list", FILE, "--resolved", "--limit", "200")
  .comments.sort((a, b) => (a.lineStart ?? 0) - (b.lineStart ?? 0) || a.createdAt.localeCompare(b.createdAt))
  .map((comment) => ({ id: comment.id.slice(0, 8), line: comment.lineStart, ...said(comment), answeredIn: answeredIn(comment), replies: (comment.replies ?? []).map(said) }))

/** Width and height, from the header of a WebP file. */
function sizeOf(file: string) {
  const data = readFileSync(file)
  const kind = data.toString("latin1", 12, 16)
  if (kind === "VP8X") return { width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) }
  if (kind === "VP8 ") return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
  throw new Error(`${file}: save the picture as a WebP file with alpha, or as a lossy one`)
}

const onDrive = new Set(json<{ matches: { path: string }[] }>("glob", "art/*").matches.map((match) => match.path))
const download = (file: string) => {
  const target = path.join(landing, "public", file)
  mkdirSync(path.dirname(target), { recursive: true })
  run("download", file, "-o", target)
  return target
}
const shown = new Set(versions.flatMap(({ text }) => [...text.matchAll(/!\[[^\]]*\]\((\/art\/[^)\s]+)/g)].map((match) => match[1])))
const pictures = Object.fromEntries(
  [...shown].map((file) => {
    const dark = file.replace(/(\.\w+)$/, "-dark$1")
    if (onDrive.has(dark)) download(dark)
    return [file, { ...sizeOf(download(file)), ...(onDrive.has(dark) && { dark }) }]
  }),
)

const people = [...versions, ...comments, ...comments.flatMap((comment) => comment.replies)].map((item) => item.author)
const authors = Object.fromEntries([...names].flatMap(([user, name]) => (people.includes(idOf(user)) ? [[idOf(user), name]] : [])))

writeFileSync(path.join(landing, "src/landing/history.json"), `${JSON.stringify({ authors, pictures, versions, comments }, null, 1)}\n`)
// The newest text again as a module, because middleware.ts can not read JSON on Vercel.
writeFileSync(
  path.join(landing, "content/landing.ts"),
  `// Written by \`pnpm history\`: the newest version of /landing.md.\nexport const LANDING = ${JSON.stringify({ updated: versions[versions.length - 1].createdAt.slice(0, 10), text: versions[versions.length - 1].text }, null, 2)}\n`,
)
const open = comments.filter((comment) => comment.answeredIn === null).length
console.log(`${versions.length} versions, ${comments.length} comments (${open} open), ${shown.size} pictures`)
