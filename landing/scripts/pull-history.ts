// The landing page is a file in agent-fs: /landing.md on the drive agent-fs.dev. This script reads it, with its
// versions, its comments and its pictures, and writes what the site needs: src/landing/history.json, content/landing.ts
// and public/art/. So to change the page, change the file in agent-fs, then run:
//
//   pnpm history
//   AGENT_FS="agent-fs --drive other" pnpm history    # another drive, or another command
//
// After a change to a Mermaid diagram, also open scripts/diagrams.html (see docs-engine/diagrams.ts).

import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const FILE = "/landing.md"
const landing = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const historyFile = path.join(landing, "src/landing/history.json")
const [command, ...options] = (process.env.AGENT_FS ?? "agent-fs --drive agent-fs.dev").split(" ")

const run = (...args: string[]) => execFileSync(command, [...options, ...args], { encoding: "utf8", maxBuffer: 1 << 26 })
const json = <T>(...args: string[]) => JSON.parse(run("--json", ...args)) as T

type Member = { userId: string; displayName: string | null; email: string }
type Entry = { version: number; author: string; createdAt: string; operation: string; message: string | null }
type Reply = { author: string; body: string; createdAt: string; mentions?: Member[] }
type Comment = Reply & { id: string; lineStart: number | null; resolvedBy: string | null; resolvedAt: string | null; replies?: Reply[] }
type History = {
  authors: Record<string, string>
  pictures: Record<string, { width: number; height: number; dark?: string }>
  versions: { version: number; author: string; message: string; createdAt: string; text: string }[]
  comments: (Reply & { id: string; line: number | null; answeredIn: number | null; replies: Reply[] })[]
}

/**
 * The file moved to this drive with version 29, which is version 1 here. The versions up to 29 and their comments are
 * only in history.json, so this script keeps them.
 */
const MOVED = 29
const before = JSON.parse(readFileSync(historyFile, "utf8")) as History

/** The page is public. A person shows as "Owner", never with their name. The accounts of agents end with @swarm.local. */
const nameOf = ({ email, displayName }: Member) => (email.endsWith("@swarm.local") ? (displayName ?? "Agent") : "Owner")
const members = json<{ members: Member[] }>("members").members
const names = new Map(members.map((member) => [member.userId, nameOf(member)]))
// "Fact checker" is `checker` in the CSS and in the names of the portraits.
const ids = new Map(Object.entries(before.authors).map(([id, name]) => [name, id]))
const idOf = (user: string) => {
  const name = names.get(user) ?? "Agent"
  return ids.get(name) ?? name
}

const log = json<{ versions: Entry[] }>("log", FILE, "--limit", "100000").versions.filter(({ operation }) => operation !== "delete").sort((a, b) => a.version - b.version)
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

const versions = [
  ...before.versions.filter(({ version }) => version <= MOVED),
  ...log
    .filter(({ version }) => version > 1)
    .map(({ version, author, createdAt, message }) => ({ version: version + MOVED - 1, author: names.has(author) ? idOf(author) : (before.versions.find((old) => old.version === version + MOVED - 1)?.author ?? "Former member"), message: (message ?? "").replace(/^Reverted to version (\d+)$/, (_, to) => `Reverted to version ${Number(to) + MOVED - 1}`), createdAt, text: `${textOf(version).trimEnd()}\n` })),
]

/** A comment belongs to the version that answered it: the last one that its resolver saved before resolving it. */
function answeredIn({ createdAt, resolvedBy, resolvedAt }: Comment) {
  if (!resolvedBy || !resolvedAt) return null
  const version = log.findLast((entry) => entry.author === resolvedBy && entry.createdAt >= createdAt && entry.createdAt <= resolvedAt)?.version ?? 1
  return version > 1 ? version + MOVED - 1 : null
}

const saidBefore = before.comments.flatMap((comment) => [comment, ...comment.replies])
/** The web app writes a mention as "@" and the name of the person, or the email address when there is no name. */
const hide = (body: string, mentions: Member[] = []) =>
  [...members, ...mentions]
    .filter(({ email }) => !email.endsWith("@swarm.local"))
    .flatMap(({ email, displayName }) => [email, displayName?.trim() || email])
    .sort((a, b) => b.length - a.length)
    .reduce((text, label) => text.replaceAll(`@${label}`, "@Owner"), body)
const said = ({ author, body: full, createdAt, mentions }: Reply) => {
  const body = hide(full, mentions)
  // Two comments can have the same second.
  const then = saidBefore.filter((old) => old.createdAt === createdAt)
  const same = then.find((old) => old.body === body)
  // When a person has a new name, the text still has the old one. It then mentions somebody that this script does not know.
  const stranger = [...names.values()].reduce((text, name) => text.replaceAll(`@${name}`, ""), body).includes("@")
  if (!same && stranger && then.some((old) => old.body.includes("@Owner")))
    throw new Error(`The comment of ${createdAt} has the old name of a person. Edit the comment, then run this again.`)
  return { author: names.has(author) ? idOf(author) : (same?.author ?? "Former member"), body, createdAt }
}
const threads = json<{ comments: Comment[] }>("comment", "list", FILE, "--resolved", "--limit", "100000").comments
const comments = [
  ...before.comments.filter((comment) => comment.answeredIn !== null && comment.answeredIn <= MOVED),
  ...threads
    .sort((a, b) => (a.lineStart ?? 0) - (b.lineStart ?? 0) || a.createdAt.localeCompare(b.createdAt))
    .map((comment) => ({ id: comment.id.slice(0, 8), line: comment.lineStart, ...said(comment), answeredIn: answeredIn(comment), replies: (comment.replies ?? []).map(said) })),
]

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
const picturesIn = (text: string) => [...text.matchAll(/!\[[^\]]*\]\((\/art\/[^)\s]+)/g)].map((match) => match[1])
const shown = new Set(versions.flatMap(({ text }) => picturesIn(text)))
const pictures = Object.fromEntries(
  [...shown].flatMap((file) => {
    const dark = file.replace(/(\.\w+)$/, "-dark$1")
    try {
      const size = sizeOf(download(file))
      if (onDrive.has(dark)) download(dark)
      return [[file, { ...size, ...(onDrive.has(dark) && { dark }) }]]
    } catch (error) {
      // Only the newest version needs all its pictures. An old one can have a mistake, or a picture that is gone.
      if (picturesIn(newest).includes(file)) throw error
      return before.pictures[file] ? [[file, before.pictures[file]]] : []
    }
  }),
)

const people = [...versions, ...comments, ...comments.flatMap((comment) => comment.replies)].map((item) => item.author)
const authors = { ...before.authors, ...Object.fromEntries([...names].flatMap(([user, name]) => (people.includes(idOf(user)) ? [[idOf(user), name]] : []))) }

writeFileSync(historyFile, `${JSON.stringify({ authors, pictures, versions, comments }, null, 1)}\n`)
// The newest text again as a module, because middleware.ts can not read JSON on Vercel.
writeFileSync(
  path.join(landing, "content/landing.ts"),
  `// Written by \`pnpm history\`: the newest version of /landing.md.\nexport const LANDING = ${JSON.stringify({ updated: versions[versions.length - 1].createdAt.slice(0, 10), text: versions[versions.length - 1].text }, null, 2)}\n`,
)
const open = threads.filter((comment) => !comment.resolvedAt).length
console.log(`${versions.length} versions, ${comments.length} comments (${open} open), ${shown.size} pictures`)
