// The filesystem the NFS server exposes: one agent-fs drive, held in memory.
//
// Nothing touches local disk. Reads fetch the whole file into a bounded RAM
// cache (the newest downloaded or uploaded file stays even when it is larger); writes collect in a RAM buffer per file and upload on NFS COMMIT
// (the client sends it on close) or after FLUSH_IDLE_MS of quiet.
// Each upload names the drive version that the Mac last saw (If-Match). If the drive
// moved on, the Mac bytes go to a "(conflict <time>)" copy next to the file.
// macOS metadata files (.DS_Store, ._*) stay in memory and never upload.

import { createHash, randomBytes } from "node:crypto";

export const NFS3_OK = 0;
export const NFS3ERR_NOENT = 2;
export const NFS3ERR_IO = 5;
export const NFS3ERR_ACCES = 13;
export const NFS3ERR_EXIST = 17;
export const NFS3ERR_NOTDIR = 20;
export const NFS3ERR_ISDIR = 21;
export const NFS3ERR_INVAL = 22;
export const NFS3ERR_NAMETOOLONG = 63;
export const NFS3ERR_NOTEMPTY = 66;
export const NFS3ERR_STALE = 70;
export const NFS3ERR_BADHANDLE = 10001;
export const NFS3ERR_NOTSUPP = 10004;
/** "Try later": the macOS client waits and sends the call again. */
export const NFS3ERR_JUKEBOX = 10008;

export class FsError extends Error {
  constructor(public status: number, message = `NFS status ${status}`) {
    super(message);
  }
}

export class ConflictError extends FsError {
  constructor(message = "conflict") {
    super(NFS3ERR_IO, message);
  }
}

export interface DriveReadResult {
  bytes: Uint8Array;
  version: number;
  contentHash: string | null;
}

export interface DriveEntry {
  name: string;
  type: "file" | "directory";
  size: number;
  mtimeMs: number;
}

/** The agent-fs calls the filesystem needs. Paths are absolute ("/a/b.md"). */
export interface DriveApi {
  /** Immediate children; [] when the folder does not exist. */
  list(path: string): Promise<DriveEntry[]>;
  /** With `early`, no READ waits for the bytes yet: over the rate limit, fail at once. */
  read(path: string, early?: boolean): Promise<DriveReadResult>;
  write(path: string, bytes: Uint8Array, baseVersion: number): Promise<number>;
  remove(path: string): Promise<void>;
  /** Returns the new version of `to`. With `expectedVersion`, a conflict when the head of `from` differs. */
  move(from: string, to: string, expectedVersion?: number): Promise<number>;
  /** Current head version of path, or 0 when the file does not exist. */
  version(path: string): Promise<number>;
}

export interface Attr {
  id: number;
  type: "file" | "directory";
  size: number;
  mtimeMs: number;
}

export interface VfsOptions {
  listTtlMs?: number;
  flushIdleMs?: number;
  retryMs?: number;
  cacheBytes?: number;
  log?: (msg: string) => void;
  now?: () => Date;
}

interface Dirty {
  /** Where the buffer lives now; its timer flushes this path, so a rename retargets it. */
  path: string;
  buf: Uint8Array;
  len: number;
  gen: number;
  flushedGen: number;
  mtimeMs: number;
  localOnly: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

interface Listing {
  at: number;
  entries: Map<string, DriveEntry>;
  /** Entries on the drive that NFS cannot name. Not listed, but the folder is not empty. */
  hidden: number;
  /** Names in readdir order per type, made when a walk needs them (see upcoming). */
  order?: Record<DriveEntry["type"], string[]>;
}

interface Cached {
  bytes: Uint8Array;
  size: number;
  mtimeMs: number;
  /** The drive version these bytes are. */
  version: number;
}

// Read-ahead for a walk (grep -r, cp -R, find): the client asks for one file or folder at a time, so
// each one costs a round trip to the server. After AHEAD_RUN in order, the next AHEAD_COUNT load early.
const AHEAD_RUN = 3;
const AHEAD_COUNT = 8;
// For all files of one step: on a slow link they share the line with the READ that the client waits for.
const AHEAD_MAX_BYTES = 256 * 1024;
const AHEAD_PAUSE_MS = 60_000;
// Half of the default rate limit of the API. READs need calls too, and so do other clients with the same key.
const AHEAD_PER_MINUTE = 1_500;
// The drive keeps the time of a file in seconds: a file that just changed can change again under the
// same time and size, and early bytes would then pass for the new ones. Such a file is not read early.
const AHEAD_MIN_AGE_MS = 60_000;
const ROOT_ID = 1;
const MAX_NAME_BYTES = 255;
const utf8 = new TextEncoder();
// The first save of an open document (NSDocument safe-save) does not rename a temp file over
// the target. It writes the new bytes to `<name>.sb-<id>-<rand>/<name>`, renames the original to
// `<name>.sb-<id>-<rand>`, renames the new file to `<name>`, then usually deletes the original.
// These names stay off the drive, so that such a save is one upload of the file, checked against its base.
const SAFE_SAVE = /^.+\.sb-[0-9a-f]+-[0-9A-Za-z]{6}$/;
// Finder and Spotlight litter every volume with these; keep them off the drive.
const LOCAL_ONLY = /^(\._.*|\.DS_Store|\.Spotlight-V100|\.fseventsd|\.TemporaryItems|\.metadata_never_index)$/;
// Refusing .Trashes makes Finder offer "delete immediately" instead of
// moving files into a hidden folder that would never reach agent-fs.
const REFUSED = /^\.Trashes$/;

export function isLocalOnly(path: string): boolean {
  return path.split("/").some((seg) => LOCAL_ONLY.test(seg) || SAFE_SAVE.test(seg));
}

/** NFS3_OK, or the status for a name that cannot be one path segment. */
function nameStatus(name: string): number {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) return NFS3ERR_INVAL;
  if (utf8.encode(name).length > MAX_NAME_BYTES) return NFS3ERR_NAMETOOLONG;
  return NFS3_OK;
}

function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** One version of a file, as its listing shows it. */
function fetchKey(path: string, e: { size: number; mtimeMs: number }): string {
  return `${path}\0${e.size}\0${e.mtimeMs}`;
}

const MAX_CONFLICT_ATTEMPTS = 100;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function formatConflictStamp(date: Date): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function truncateUtf8(s: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let out = "";
  let used = 0;
  for (const ch of s) {
    const len = utf8.encode(ch).length;
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

/** Build `<stem> (conflict <stamp>)<ext>` (with ` 2`, ` 3` on collision), staying within MAX_NAME_BYTES of UTF-8. */
export function conflictCopyName(name: string, stamp: string, attempt: number): string {
  const dot = name.lastIndexOf(".");
  const hasExt = dot > 0 && dot < name.length - 1;
  let stem = hasExt ? name.slice(0, dot) : name;
  let ext = hasExt ? name.slice(dot) : "";
  const tag = attempt === 1 ? ` (conflict ${stamp})` : ` (conflict ${stamp}) ${attempt}`;
  const tagBytes = utf8.encode(tag).length;
  const extBytes = utf8.encode(ext).length;
  if (tagBytes + extBytes >= MAX_NAME_BYTES) {
    stem = name;
    ext = "";
  }
  const maxStemBytes = MAX_NAME_BYTES - tagBytes - utf8.encode(ext).length;
  const shortStem = utf8.encode(stem).length > maxStemBytes ? truncateUtf8(stem, maxStemBytes) : stem;
  return `${shortStem}${tag}${ext}`;
}

export class Vfs {
  /** 8 random bytes per server run: handles from an earlier run are STALE, never mis-mapped. */
  readonly boot = randomBytes(8);
  private readonly startedMs = Date.now();
  private paths = new Map<number, string>([[ROOT_ID, "/"]]);
  private ids = new Map<string, number>([["/", ROOT_ID]]);
  private nextId = ROOT_ID + 1;
  private listings = new Map<string, Listing>();
  private listingLoads = new Map<string, Promise<Listing>>();
  private content = new Map<string, Cached>();
  private fetches = new Map<string, Promise<Uint8Array>>();
  private contentBytes = 0;
  // Downloads that no READ asked for yet, by the key of `fetches`. They set no base: the Mac did not see them.
  private ahead = new Map<string, Promise<DriveReadResult | null>>();
  private aheadPausedUntil = 0;
  private aheadMinute = { from: 0, steps: 0 };
  private walkAt = new Map<string, { i: number; ms: number }>();
  private walkRun = { file: 0, directory: 0 };
  private dirty = new Map<string, Dirty>();
  // The drive version that the Mac last saw, per path: each upload sends it as If-Match.
  // 0 means "must not exist". A path with no entry uploads create-only as well.
  private base = new Map<string, number>();
  // Stored files that a safe-save set aside: drive path -> the memory-only name of its stand-in.
  // The drive file does not move. The Mac does not see it under its own name, and its base stays,
  // so the file that the save puts there uploads against that base.
  private setAside = new Map<string, string>();
  // Names that the Mac looked up and found absent, and has not seen since. A rename onto such a
  // name must find it still absent, also when the listing got old and now shows an agent file.
  private seenAbsent = new Set<string>();
  // Conflict copy names in upload (see resolveConflictLocked).
  private reserved = new Map<string, Promise<void>>();
  // Folder -> last time this mount changed it (see dropListing).
  private dirTimes = new Map<string, number>();
  // Per-path queue: uploads, buffer loads, remove and rename of a path run one at a time.
  private locks = new Map<string, Promise<void>>();
  private virtualDirs = new Set<string>();
  // create, mkdir, remove, rmdir and rename run one at a time, so their outcome is always that of some serial order.
  private namespace: Promise<void> = Promise.resolve();
  // Bumped when a folder moves or goes away, so a buffer load that looked at the tree before it looks again.
  private treeEpoch = 0;
  private listTtlMs: number;
  private flushIdleMs: number;
  private retryMs: number;
  private cacheBytes: number;
  private log: (msg: string) => void;
  private now: () => Date;

  constructor(private api: DriveApi, opts: VfsOptions = {}) {
    this.listTtlMs = opts.listTtlMs ?? 2_000;
    this.flushIdleMs = opts.flushIdleMs ?? 2_000;
    this.retryMs = opts.retryMs ?? 10_000;
    this.cacheBytes = opts.cacheBytes ?? 256 * 1024 * 1024;
    this.log = opts.log ?? ((m) => console.error(m));
    this.now = opts.now ?? (() => new Date());
    // Spotlight skips a volume with this file at its root; indexing would download the whole drive.
    this.dirty.set("/.metadata_never_index", {
      path: "/.metadata_never_index",
      buf: new Uint8Array(0),
      len: 0,
      gen: 0,
      flushedGen: 0,
      mtimeMs: Date.now(),
      localOnly: true,
    });
  }

  // ---- handles -----------------------------------------------------------

  idFor(path: string): number {
    let id = this.ids.get(path);
    if (id === undefined) {
      id = this.nextId++;
      this.ids.set(path, id);
      this.paths.set(id, path);
    }
    return id;
  }

  handle(path: string): Uint8Array {
    const fh = new Uint8Array(16);
    fh.set(this.boot, 0);
    new DataView(fh.buffer).setBigUint64(8, BigInt(this.idFor(path)));
    return fh;
  }

  pathOf(fh: Uint8Array): string {
    if (fh.length !== 16) throw new FsError(NFS3ERR_BADHANDLE);
    for (let i = 0; i < 8; i++) if (fh[i] !== this.boot[i]) throw new FsError(NFS3ERR_STALE);
    const id = Number(new DataView(fh.buffer, fh.byteOffset, 16).getBigUint64(8));
    const path = this.paths.get(id);
    if (path === undefined) throw new FsError(NFS3ERR_STALE);
    return path;
  }

  child(dir: string, name: string): string {
    const status = nameStatus(name);
    if (status !== NFS3_OK) throw new FsError(status, `bad name: ${name}`);
    return dir === "/" ? `/${name}` : `${dir}/${name}`;
  }

  // ---- metadata ----------------------------------------------------------

  private async listing(dir: string): Promise<Listing> {
    const cached = this.listings.get(dir);
    if (cached && Date.now() - cached.at < this.listTtlMs) return cached;
    let load = this.listingLoads.get(dir);
    if (!load) {
      load = (async () => {
        // A drive can hold a key with a "." segment, which ls reports as an entry named ".".
        // NFS cannot address such a name, so hide it: one bad entry must not fail the whole folder.
        const all = isLocalOnly(dir) ? [] : await this.api.list(dir);
        const entries = all.filter((e) => nameStatus(e.name) === NFS3_OK);
        const listing = { at: Date.now(), entries: new Map(entries.map((e) => [e.name, e])), hidden: all.length - entries.length };
        // A load that dropListing unregistered is older than a change of the folder: do not keep it.
        if (this.listingLoads.get(dir) === load) this.listings.set(dir, listing);
        return listing;
      })().finally(() => {
        if (this.listingLoads.get(dir) === load) this.listingLoads.delete(dir);
      });
      this.listingLoads.set(dir, load);
    }
    return load;
  }

  /** The folder changed: forget its listing, and let no load in flight bring the old one back. */
  private dropListing(dir: string): void {
    this.listings.delete(dir);
    this.listingLoads.delete(dir);
    // The folder time moves too: the macOS client keeps name -> handle while the folder time stays.
    // A name that now has a new handle (after a conflict, a rename, a remove) needs a new lookup.
    this.dirTimes.set(dir, Date.now());
  }

  /**
   * The next entries of a walk, or none while the last ones were not taken in order. In order means
   * the first of its type in a folder, or a few places after the last one taken there.
   */
  private upcoming(path: string, type: DriveEntry["type"]): DriveEntry[] {
    const dir = parentOf(path);
    const listing = this.listings.get(dir);
    if (path === "/" || !listing) return [];
    if (!listing.order) {
      listing.order = { file: [], directory: [] };
      for (const name of [...listing.entries.keys()].sort()) listing.order[listing.entries.get(name)!.type].push(name);
    }
    const names = listing.order[type];
    const at = `${type} ${dir}`;
    const last = this.walkAt.get(at);
    // The next one is near the last one: look there first, a search through a big folder costs more.
    let i = last ? names.indexOf(baseName(path), last.i) : -1;
    if (i < 0) i = names.indexOf(baseName(path));
    if (i < 0 || i === last?.i) return [];
    const now = Date.now();
    this.walkAt.delete(at);
    this.walkAt.set(at, { i, ms: now });
    if (this.walkAt.size > 64) this.walkAt.delete(this.walkAt.keys().next().value!);
    const inOrder = i === 0 || (!!last && i > last.i && i - last.i <= AHEAD_COUNT);
    this.walkRun[type] = inOrder ? this.walkRun[type] + 1 : 0;
    if (this.walkRun[type] < AHEAD_RUN || now < this.aheadPausedUntil) return [];
    if (now - this.aheadMinute.from >= 60_000) this.aheadMinute = { from: now, steps: 0 };
    if (++this.aheadMinute.steps > AHEAD_PER_MINUTE) return [];
    // A listing is good for listTtlMs: load only as many folders as the walk takes in that time.
    const count = type === "directory" && last ? Math.min(AHEAD_COUNT, this.listTtlMs / (now - last.ms)) : AHEAD_COUNT;
    return names.slice(i + 1, i + 1 + count).flatMap((name) => listing.entries.get(name) ?? []);
  }

  /** Early loads are a guess: one that fails (offline, rate limit) stops them for a while and reports nothing. */
  private pauseAhead = (): null => {
    this.aheadPausedUntil = Date.now() + AHEAD_PAUSE_MS;
    return null;
  };

  private readAhead(path: string): void {
    let bytes = 0;
    for (const e of this.upcoming(path, "file")) {
      const next = this.child(parentOf(path), e.name);
      const key = fetchKey(next, e);
      const hit = this.content.get(next);
      if (e.size === 0 || e.size > AHEAD_MAX_BYTES || !e.mtimeMs || Date.now() - e.mtimeMs < AHEAD_MIN_AGE_MS) continue;
      if ((bytes += e.size) > AHEAD_MAX_BYTES) break;
      if (hit?.size === e.size && hit.mtimeMs === e.mtimeMs) continue;
      if (this.dirty.has(next) || this.setAside.has(next) || this.fetches.has(key) || this.ahead.has(key)) continue;
      this.ahead.set(key, this.readIntact(next, true).catch(this.pauseAhead));
    }
    // Nobody takes them: this walk does not read each file.
    if (this.ahead.size > 4 * AHEAD_COUNT) {
      this.ahead.clear();
      this.pauseAhead();
    }
  }

  /** The time of a folder: the drive stores none, so the mount time, or the last change seen here. */
  private dirTime(path: string, stored = 0): number {
    return Math.max(stored || this.startedMs, this.dirTimes.get(path) ?? 0);
  }

  async attr(path: string): Promise<Attr> {
    // The drive stores no time for a folder. Use the mount time: 0 shows in Finder as 1 Jan 1970.
    if (path === "/") return { id: ROOT_ID, type: "directory", size: 0, mtimeMs: this.dirTime(path) };
    const d = this.dirty.get(path);
    if (d) return { id: this.idFor(path), type: "file", size: d.len, mtimeMs: d.mtimeMs };
    if (this.virtualDirs.has(path)) return { id: this.idFor(path), type: "directory", size: 0, mtimeMs: this.dirTime(path) };
    if (this.setAside.has(path)) throw new FsError(NFS3ERR_NOENT);
    const e = (await this.listing(parentOf(path))).entries.get(baseName(path));
    if (!e) {
      // A stored folder is gone with its last file. While the Mac still holds something under it
      // in memory (unsaved bytes, the temp names of a save), it is a folder: that save must end.
      const inside = `${path}/`;
      const held = [...this.dirty.keys(), ...this.virtualDirs].some((p) => p.startsWith(inside));
      if (held) return { id: this.idFor(path), type: "directory", size: 0, mtimeMs: this.dirTime(path) };
      throw new FsError(NFS3ERR_NOENT);
    }
    const mtimeMs = e.type === "directory" ? this.dirTime(path, e.mtimeMs) : e.mtimeMs;
    return { id: this.idFor(path), type: e.type, size: e.size, mtimeMs };
  }

  private async exists(path: string): Promise<Attr | null> {
    try {
      return await this.attr(path);
    } catch (err) {
      if (err instanceof FsError && err.status === NFS3ERR_NOENT) return null;
      throw err;
    }
  }

  /** `path` is the folder of a handle. A folder that is gone makes that handle stale. */
  private async requireDir(path: string): Promise<void> {
    const attr = await this.exists(path);
    if (!attr) throw new FsError(NFS3ERR_STALE);
    if (attr.type !== "directory") throw new FsError(NFS3ERR_NOTDIR);
  }

  async lookup(dir: string, name: string): Promise<{ path: string; attr: Attr }> {
    await this.requireDir(dir);
    const path = this.child(dir, name);
    try {
      const attr = await this.attr(path);
      this.seenAbsent.delete(path);
      return { path, attr };
    } catch (err) {
      if (err instanceof FsError && err.status === NFS3ERR_NOENT && !isLocalOnly(path)) this.seenAbsent.add(path);
      throw err;
    }
  }

  async readdir(dir: string): Promise<Array<{ name: string; attr: Attr }>> {
    await this.requireDir(dir);
    for (const e of this.upcoming(dir, "directory")) this.listing(this.child(parentOf(dir), e.name)).catch(this.pauseAhead);
    const names = new Set((await this.listing(dir)).entries.keys());
    const prefix = dir === "/" ? "/" : `${dir}/`;
    for (const p of [...this.dirty.keys(), ...this.virtualDirs]) {
      if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) names.add(p.slice(prefix.length));
    }
    const out: Array<{ name: string; attr: Attr }> = [];
    for (const name of [...names].sort()) {
      const attr = await this.exists(this.child(dir, name));
      if (attr) out.push({ name, attr });
    }
    return out;
  }

  // ---- data --------------------------------------------------------------

  private async fetch(path: string, attr: Attr): Promise<Uint8Array> {
    const hit = this.content.get(path);
    // A cached copy stays valid while the drive still reports the same size + mtime.
    if (hit && hit.size === attr.size && hit.mtimeMs === attr.mtimeMs) {
      this.content.delete(path);
      this.content.set(path, hit);
      return hit.bytes;
    }
    // The macOS client reads ahead with up to 16 READs at once; they share one download.
    const key = fetchKey(path, attr);
    let load = this.fetches.get(key);
    if (!load) {
      const early = this.ahead.get(key);
      this.ahead.delete(key);
      load = (early ? early.then((res) => res ?? this.readIntact(path)) : this.readIntact(path))
        .then((res) => {
          // A download sets the base and the cache only if nothing happened to the path meanwhile:
          // a remove, a rename or a conflict unregisters it (forget), a buffer is from an older view,
          // and a download of a version older than the base (a save landed meanwhile) must not move it back.
          const current = this.fetches.get(key) === load;
          if (current && !this.dirty.has(path) && res.version >= (this.base.get(path) ?? 0)) {
            this.base.set(path, res.version);
            this.remember(path, res.bytes, attr.mtimeMs, res.version);
          }
          return res.bytes;
        })
        .finally(() => {
          if (this.fetches.get(key) === load) this.fetches.delete(key);
        });
      this.fetches.set(key, load);
    }
    return load;
  }

  /**
   * The server reads the bytes and the version in two steps: a write between them gives old bytes
   * under the new version. The hash is of that version, so it shows the mismatch. Such a reply is
   * read again: the Mac must not see bytes of one version while the mount records another.
   */
  private async readIntact(path: string, early = false): Promise<DriveReadResult> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await this.api.read(path, early);
      if (res.contentHash === null || res.contentHash === sha256(res.bytes)) return res;
    }
    throw new FsError(NFS3ERR_IO, `${path} changed during each read`);
  }

  private remember(path: string, bytes: Uint8Array, mtimeMs: number, version: number): void {
    this.uncache(path);
    this.content.set(path, { bytes, size: bytes.length, mtimeMs, version });
    this.contentBytes += bytes.length;
    // Oldest first, but the newest stays even above the cap: without it every
    // READ of a file larger than the cache would download the whole file again.
    for (const [p, c] of this.content) {
      if (this.contentBytes <= this.cacheBytes || p === path) break;
      this.content.delete(p);
      this.contentBytes -= c.bytes.length;
    }
  }

  private uncache(path: string): void {
    const c = this.content.get(path);
    if (c) {
      this.content.delete(path);
      this.contentBytes -= c.bytes.length;
    }
  }

  /** The file at this path changed or went away: drop its cached bytes, and unregister its downloads in flight. */
  private forget(path: string): void {
    this.uncache(path);
    for (const downloads of [this.fetches, this.ahead]) {
      for (const key of [...downloads.keys()]) {
        if (key.startsWith(`${path}\0`)) downloads.delete(key);
      }
    }
  }

  async read(path: string, offset: number, count: number): Promise<{ data: Uint8Array; eof: boolean; attr: Attr }> {
    const attr = await this.attr(path);
    if (attr.type === "directory") throw new FsError(NFS3ERR_ISDIR);
    const d = this.dirty.get(path);
    const load = d ? d.buf.subarray(0, d.len) : this.fetch(path, attr);
    if (!d && offset === 0) this.readAhead(path);
    const bytes = await load;
    const end = Math.min(bytes.length, offset + count);
    const data = offset >= bytes.length ? new Uint8Array(0) : bytes.slice(offset, end);
    return { data, eof: end >= bytes.length, attr };
  }

  /**
   * The RAM write buffer for a file. "load" keeps its current bytes, "truncate" starts empty,
   * and both need the file to exist: one that lost the race with a remove must not bring it back.
   * One exception: a truncate of a file that the Mac read and an agent deleted (see agentDeleted).
   * Only "create" and "exclusive" may make a new file, and only in a folder that still exists.
   */
  private async dirtyFor(path: string, mode: "load" | "truncate" | "create" | "exclusive"): Promise<Dirty> {
    const existing = this.dirty.get(path);
    if (existing && mode === "exclusive") throw new FsError(NFS3ERR_EXIST);
    if (existing) return existing;
    return this.withPaths([path], async () => {
      let attr: Attr | null;
      let bytes: Uint8Array;
      let base: number;
      const localOnly = isLocalOnly(path);
      for (;;) {
        const raced = this.dirty.get(path);
        if (raced && mode === "exclusive") throw new FsError(NFS3ERR_EXIST);
        if (raced) return raced;
        const epoch = this.treeEpoch;
        const creating = mode === "create" || mode === "exclusive";
        if (creating) await this.requireDir(parentOf(path));
        attr = await this.exists(path);
        if (attr?.type === "directory") throw new FsError(creating ? NFS3ERR_EXIST : NFS3ERR_ISDIR);
        if (attr && mode === "exclusive") throw new FsError(NFS3ERR_EXIST);
        const known = this.base.get(path);
        // A file that is gone stays gone, with one exception: the Mac read it, did not remove it
        // (a remove drops the base), and now saves it again from empty. An agent deleted it, so the
        // old base makes that upload a conflict, and the bytes go to a conflict copy.
        // Base 0 is not such a case: the Mac knows that the file is gone.
        const agentDeleted = !attr && mode === "truncate" && (known ?? 0) > 0 && !localOnly;
        if (!attr && !creating && !agentDeleted) throw new FsError(NFS3ERR_STALE);

        if (!attr) {
          // A file that the Mac creates uploads create-only (base 0). A base above 0 with no file
          // means that an agent deleted or moved it, or that a safe-save set it aside: a remove or
          // a rename by the Mac drops the base. The new file then uploads against that base, so
          // after an agent delete its bytes go to a conflict copy.
          bytes = new Uint8Array(0);
          base = known ?? 0;
        } else if (mode === "truncate") {
          bytes = new Uint8Array(0);
          base = known ?? (localOnly ? 0 : await this.api.version(path));
        } else if (known === undefined) {
          // A create that finds the file keeps its bytes; only an explicit truncate empties it.
          // The download sets the base. With none, the upload is create-only and ends as a conflict copy.
          bytes = await this.fetch(path, attr);
          base = this.base.get(path) ?? 0;
        } else {
          // A write into a file that the Mac saw at `known`: start from those bytes and keep that base.
          // This load is not a read by the Mac, so it does not move the base. If the bytes left the
          // cache and the drive moved on, the buffer starts from the head bytes, and the old base
          // then sends the result to a conflict copy, not over the head.
          const hit = this.content.get(path);
          bytes = hit?.version === known ? hit.bytes : (await this.api.read(path)).bytes;
          base = known;
        }
        // No await from here on: a folder that moved while we looked means look again.
        if (epoch === this.treeEpoch) break;
      }
      if (!localOnly) this.base.set(path, base);
      const d: Dirty = {
        path,
        buf: bytes.slice(),
        len: bytes.length,
        gen: 0,
        flushedGen: 0,
        mtimeMs: Date.now(),
        localOnly,
      };
      this.dirty.set(path, d);
      this.setAside.delete(path);
      return d;
    });
  }

  /** Run fn holding every path's lock, taken in sorted order so two callers never deadlock. */
  private async withPaths<T>(paths: string[], fn: () => Promise<T>): Promise<T> {
    const releases: Array<() => void> = [];
    try {
      for (const p of [...new Set(paths)].sort()) {
        const prev = this.locks.get(p) ?? Promise.resolve();
        let release!: () => void;
        const tail = prev.then(() => new Promise<void>((r) => (release = r)));
        this.locks.set(p, tail);
        await prev;
        releases.push(() => {
          release();
          if (this.locks.get(p) === tail) this.locks.delete(p);
        });
      }
      return await fn();
    } finally {
      for (const r of releases) r();
    }
  }

  /**
   * Run a namespace change after every earlier one. A folder path given by the client stands for
   * its handle, so a folder that an earlier change moved is followed to its new path.
   */
  private async serial<T>(dirs: string[], fn: (...dirs: string[]) => Promise<T>): Promise<T> {
    const ids = dirs.map((d) => this.ids.get(d));
    const prev = this.namespace;
    let release!: () => void;
    this.namespace = new Promise<void>((r) => (release = r));
    await prev;
    try {
      const now = dirs.map((d, i) => {
        const id = ids[i];
        if (id === undefined) return d;
        const path = this.paths.get(id);
        if (path === undefined) throw new FsError(NFS3ERR_STALE);
        return path;
      });
      return await fn(...now);
    } finally {
      release();
    }
  }

  private resize(d: Dirty, len: number): void {
    if (len > d.buf.length) {
      const next = new Uint8Array(Math.max(len, d.buf.length * 2, 4096));
      next.set(d.buf.subarray(0, d.len));
      d.buf = next;
    } else if (len < d.len) {
      d.buf.fill(0, len, d.len);
    }
    d.len = len;
  }

  private touched(d: Dirty): void {
    d.gen++;
    d.mtimeMs = Date.now();
    if (!d.localOnly) this.schedule(d, this.flushIdleMs);
  }

  private schedule(d: Dirty, delayMs: number): void {
    this.stopTimer(d);
    d.timer = setTimeout(() => {
      d.timer = undefined;
      this.flush(d.path).catch(() => {});
    }, delayMs);
  }

  private stopTimer(d: Dirty | undefined): void {
    if (d?.timer) clearTimeout(d.timer);
    if (d) d.timer = undefined;
  }

  /** Re-arm the idle upload of a buffer whose remote mutation failed, so its bytes still land. */
  private keep(d: Dirty | undefined): void {
    if (d && this.dirty.get(d.path) === d && !d.localOnly && d.gen !== d.flushedGen) {
      this.schedule(d, this.flushIdleMs);
    }
  }

  /** Move a buffer to a new path. It uploads there if it became a real file, and stops if it became Finder metadata. */
  private rekey(d: Dirty, to: string): void {
    if (this.dirty.get(d.path) === d) this.dirty.delete(d.path);
    const wasLocal = d.localOnly;
    d.path = to;
    d.localOnly = isLocalOnly(to);
    this.dirty.set(to, d);
    if (d.localOnly) this.stopTimer(d);
    else if (wasLocal) {
      d.flushedGen = -1;
      this.touched(d);
    } else if (d.gen !== d.flushedGen) this.schedule(d, this.flushIdleMs);
  }

  async write(path: string, offset: number, data: Uint8Array): Promise<Attr> {
    const d = await this.dirtyFor(path, "load");
    if (offset + data.length > d.len) this.resize(d, offset + data.length);
    d.buf.set(data, offset);
    this.touched(d);
    return this.attr(path);
  }

  async setSize(path: string, size: number): Promise<Attr> {
    // No file is not an error yet: dirtyFor decides (see its agentDeleted case).
    const attr = await this.exists(path);
    if (attr?.type === "directory") throw new FsError(NFS3ERR_ISDIR);
    // A truncate to 0 always makes a buffer: the listing can be up to listTtlMs old, and a write
    // after a skipped truncate would patch bytes that the Mac meant to drop.
    if (attr && size > 0 && attr.size === size && !this.dirty.has(path)) return attr;
    const d = await this.dirtyFor(path, size > 0 ? "load" : "truncate");
    this.resize(d, size);
    this.touched(d);
    return this.attr(path);
  }

  create(dir: string, name: string, exclusive: boolean): Promise<{ path: string; attr: Attr }> {
    return this.serial([dir], (d) => this.createLocked(d, name, exclusive));
  }

  /** Wait while a conflict copy uploads to this name. */
  private async waitReserved(path: string): Promise<void> {
    while (this.reserved.has(path)) await this.reserved.get(path);
  }

  private async createLocked(dir: string, name: string, exclusive: boolean): Promise<{ path: string; attr: Attr }> {
    await this.requireDir(dir);
    const path = this.child(dir, name);
    await this.waitReserved(path);
    if (REFUSED.test(name)) throw new FsError(NFS3ERR_ACCES);
    const found = await this.exists(path);
    if (found) {
      if (exclusive || found.type === "directory") throw new FsError(NFS3ERR_EXIST);
      return { path, attr: found };
    }
    const d = await this.dirtyFor(path, exclusive ? "exclusive" : "create");
    this.touched(d);
    return { path, attr: await this.attr(path) };
  }

  mkdir(dir: string, name: string): Promise<{ path: string; attr: Attr }> {
    return this.serial([dir], (d) => this.mkdirLocked(d, name));
  }

  private async mkdirLocked(dir: string, name: string): Promise<{ path: string; attr: Attr }> {
    await this.requireDir(dir);
    const path = this.child(dir, name);
    if (REFUSED.test(name)) throw new FsError(NFS3ERR_ACCES);
    await this.waitReserved(path);
    if (await this.exists(path)) throw new FsError(NFS3ERR_EXIST);
    // shortcut: object storage has no folders, so an empty one lives only in
    // this process until a file lands in it; upgrade with a server-side marker.
    this.virtualDirs.add(path);
    return { path, attr: await this.attr(path) };
  }

  remove(dir: string, name: string): Promise<void> {
    return this.serial([dir], (d) => this.removeLocked(d, name));
  }

  private async removeLocked(dir: string, name: string): Promise<void> {
    const path = this.child(dir, name);
    const attr = await this.exists(path);
    if (!attr) {
      // The file is gone already, and the Mac wants it gone: it knows that now. A base that stayed
      // would send the next file of that name to a conflict copy. Not for a set-aside file (it
      // is not gone), and not while unsaved bytes wait there (their upload needs the base).
      if (!this.setAside.has(path) && !this.dirty.has(path)) {
        this.base.delete(path);
        this.forget(path);
      }
      throw new FsError(NFS3ERR_NOENT);
    }
    if (attr.type === "directory") throw new FsError(NFS3ERR_ISDIR);
    // The lock waits out a running upload of this path, so its bytes cannot land after the delete.
    await this.withPaths([path], async () => {
      const d = this.dirty.get(path);
      this.stopTimer(d);
      // A memory-only buffer is never on the drive: its remove must work with the server away.
      // Finder metadata that some other client stored stays there. A safe-save file on the
      // drive is a leftover of a mount before these names were memory-only: it can go.
      try {
        const onServer = !d?.localOnly && (!isLocalOnly(path) || SAFE_SAVE.test(name)) && (await this.listing(dir)).entries.has(name);
        if (onServer) await this.api.remove(path);
      } catch (err) {
        // NOENT: an agent deleted the file, or an earlier remove landed and its reply was lost.
        // The Mac wants the file gone, and it is.
        if (!(err instanceof FsError && err.status === NFS3ERR_NOENT)) {
          this.keep(d);
          throw err;
        }
      }
      this.dirty.delete(path);
      this.base.delete(path);
      this.forget(path);
      this.dropListing(dir);
      this.dropId(path);
      this.standInMoved(path);
    });
  }

  /**
   * The stand-in at `path` moved to `to` or went away. Unless it is still a memory-only stand-in,
   * the drive file that it stood for shows again: a save that stopped halfway loses nothing.
   */
  private standInMoved(path: string, to?: string): void {
    for (const [origin, standIn] of this.setAside) {
      if (standIn !== path) continue;
      if (to !== undefined && isLocalOnly(to)) this.setAside.set(origin, to);
      else this.setAside.delete(origin);
    }
  }

  rmdir(dir: string, name: string): Promise<void> {
    return this.serial([dir], (d) => this.rmdirLocked(d, name));
  }

  private async rmdirLocked(dir: string, name: string): Promise<void> {
    const path = this.child(dir, name);
    const attr = await this.attr(path);
    if (attr.type !== "directory") throw new FsError(NFS3ERR_NOTDIR);
    let names: Array<{ name: string }>;
    try {
      names = await this.readdir(path);
    } catch (err) {
      // The folder went away since the check above. STALE would be about the handle of `dir`.
      if (err instanceof FsError && err.status === NFS3ERR_STALE) throw new FsError(NFS3ERR_NOENT);
      throw err;
    }
    if (names.length > 0 || (await this.listing(path)).hidden > 0) throw new FsError(NFS3ERR_NOTEMPTY);
    // A child made while readdir ran keeps the folder.
    const inside = `${path}/`;
    if ([...this.dirty.keys(), ...this.virtualDirs].some((p) => p.startsWith(inside))) {
      throw new FsError(NFS3ERR_NOTEMPTY);
    }
    this.virtualDirs.delete(path);
    // A stored folder goes with its last file, but a cached listing of the parent still has it:
    // a mkdir of the same name would then fail with EXIST.
    this.dropListing(dir);
    this.treeEpoch++;
    this.dropId(path);
  }

  rename(fromDir: string, fromName: string, toDir: string, toName: string): Promise<void> {
    return this.serial([fromDir, toDir], (f, t) => this.renameLocked(f, fromName, t, toName));
  }

  private async renameLocked(fromDir: string, fromName: string, toDir: string, toName: string): Promise<void> {
    const from = this.child(fromDir, fromName);
    const to = this.child(toDir, toName);
    if (from === to) return;
    await this.waitReserved(to);
    // A folder that moves or goes away before the move commits sends us back to re-check both sides.
    const epoch = this.treeEpoch;
    await this.requireDir(toDir);
    if (REFUSED.test(toName)) throw new FsError(NFS3ERR_ACCES);
    const attr = await this.attr(from);
    const target = await this.exists(to);
    if (target?.type === "directory" && attr.type !== "directory") throw new FsError(NFS3ERR_ISDIR);

    if (attr.type === "directory") {
      if (to.startsWith(`${from}/`)) throw new FsError(NFS3ERR_INVAL); // a folder cannot move into itself
      if (target) throw new FsError(NFS3ERR_EXIST);
      const under = (p: string) => p === from || p.startsWith(`${from}/`);
      for (;;) {
        // Lock every buffer inside the folder, so none is mid-upload while it moves.
        const inside = [...this.dirty.keys()].filter(under);
        const moved = await this.withPaths([from, to, ...inside], async () => {
          this.dropListing(from);
          // shortcut: only folders that exist solely in memory can move; moving a
          // stored folder needs a server-side prefix move.
          const stored = await this.listing(from);
          if (!this.virtualDirs.has(from) || stored.entries.size > 0 || stored.hidden > 0) {
            throw new FsError(NFS3ERR_NOTSUPP, "renaming a stored folder is not supported yet");
          }
          // Checked after the last await: a buffer made meanwhile is not locked yet, so lock it and retry.
          // From here to the return nothing awaits, so no new buffer can slip in under the old path.
          if (this.treeEpoch !== epoch) return "again";
          if ([...this.dirty.keys()].filter(under).join("\0") !== inside.join("\0")) return false;
          this.treeEpoch++;
          for (const p of [...this.virtualDirs]) {
            if (under(p)) {
              this.virtualDirs.delete(p);
              this.virtualDirs.add(to + p.slice(from.length));
            }
          }
          for (const p of inside) {
            const np = to + p.slice(from.length);
            // The folder is memory-only, so each buffer in it is a new file: it uploads create-only.
            this.base.delete(p);
            this.forget(p);
            this.forget(np);
            this.standInMoved(p, np);
            if (!isLocalOnly(np)) this.base.set(np, 0);
            this.rekey(this.dirty.get(p)!, np);
          }
          this.moveId(from, to);
          return true;
        });
        if (moved === "again") return this.renameLocked(fromDir, fromName, toDir, toName);
        if (moved) return;
      }
    }

    // Both locks: an upload of either path finishes before the move, and a buffer
    // is dropped only once the drive has taken the move.
    const again = await this.withPaths([from, to], async () => {
      if (this.treeEpoch !== epoch) return true;
      const d = this.dirty.get(from);
      const td = this.dirty.get(to);
      // The version of `to` that this rename may replace. Versions are per path, so the base does
      // not travel with the file. A target that the Mac never read and sees as absent must still
      // be absent (0). One that it sees but never read has no base: the rename replaces it unchecked.
      const targetBase = this.base.get(to) ?? (target && !this.seenAbsent.has(to) ? undefined : 0);
      let dest = to;
      let uploadNow = false;
      if (d && d.gen === 0 && this.setAside.get(to) === from) {
        // A save that failed puts the original back. The drive file never moved: show it again.
        // This comes before the memory-only branch: a stand-in is a memory-only buffer too.
        this.dirty.delete(from);
      } else if (d?.localOnly) {
        // A memory-only buffer: move it, and upload it if it became a real file.
        // That upload does the conflict check, with the base of the target.
        // shortcut: unsaved bytes of the target go now, also when that upload later ends as a
        // conflict copy. Keeping them needs the conflict check here, before the rename replies.
        const nextBase = isLocalOnly(to) ? undefined : (targetBase ?? (await this.api.version(to)));
        // Nothing can fail from here on. A buffer that lands on a stand-in replaces it: the drive
        // file that it stood for shows again.
        this.standInMoved(to);
        this.stopTimer(td);
        this.dirty.delete(to);
        this.base.delete(from);
        if (nextBase !== undefined) this.base.set(to, nextBase);
        this.rekey(d, to);
        uploadNow = !d.localOnly;
      } else if (isLocalOnly(to)) {
        // Only a safe-save moves a real file to a memory-only name. Unsaved bytes of that file
        // upload first, so that the drive holds what the Mac sets aside.
        if (!SAFE_SAVE.test(toName)) throw new FsError(NFS3ERR_ACCES);
        if (d && (await this.flushLocked(from))) {
          throw new FsError(NFS3ERR_IO, `${from} changed on the drive; its bytes are in a conflict copy`);
        }
        // A write that landed during that upload is not on the drive, and a stand-in never uploads.
        if (this.dirty.has(from)) throw new FsError(NFS3ERR_IO, `${from} was written during its save`);
        this.stopTimer(td);
        await this.setAsideLocked(from, to, attr.mtimeMs);
      } else {
        // If the upload of `from` ended as a conflict copy, the drive file at `from` is not the
        // Mac's file: do not move it.
        if (d && (await this.flushLocked(from))) {
          throw new FsError(NFS3ERR_IO, `${from} changed on the drive; its bytes are in a conflict copy`);
        }
        this.stopTimer(td);
        let movedVersion: number;
        let head: number | undefined;
        try {
          // `mv` cannot check the target version, so an agent write to `to` between this check
          // and the move is still replaced: a window of a few ms.
          if (targetBase !== undefined) head = await this.api.version(to);
          if (head !== targetBase) {
            for (const copyPath of this.conflictCopyPaths(to)) {
              if (copyPath === from || copyPath === to || this.dirty.has(copyPath)) continue;
              // A folder has this name: the moved file cannot become it (as in resolveConflictLocked).
              if ((await this.exists(copyPath))?.type === "directory") continue;
              if ((await this.api.version(copyPath)) !== 0) continue;
              dest = copyPath;
              break;
            }
            if (dest === to) throw new FsError(NFS3ERR_IO, `no free conflict copy name for ${to}`);
          }
          // The source must be the version that the Mac saw: `mv` checks that itself. An editor
          // that moves the original away and then writes a new file would else take an agent
          // edit with it. A file that the Mac never read has no base and moves unchecked.
          movedVersion = await this.api.move(from, dest, this.base.get(from));
          if (dest !== to) this.log(`agent-fs nfs: conflict on ${to} (base v${targetBase}), moved ${from} to ${dest}`);
        } catch (err) {
          this.keep(td);
          if (err instanceof ConflictError) {
            this.log(`agent-fs nfs: rename of ${from} refused: it changed on the drive (base v${this.base.get(from)}). Read the file, then rename again`);
            // The next read by the Mac must show the drive version, not cached bytes.
            this.forget(from);
            this.dropListing(fromDir);
          }
          throw err;
        }
        this.base.delete(from);
        this.base.set(dest, movedVersion);
        // A target that is gone: the Mac knows that from now on (base 0), so its next save makes
        // the file again. Not while unsaved bytes wait there: their upload is still a conflict.
        if (dest !== to && head === 0 && !this.dirty.has(to)) this.base.set(to, 0);
        // The target was replaced, so its unsaved bytes go with it. After a conflict it was not: keep them.
        if (dest !== to) this.keep(td);
        else if (this.dirty.get(to) === td) this.dirty.delete(to);
        // A write that landed during the upload follows the file to its new name.
        const raced = this.dirty.get(from);
        if (raced) this.rekey(raced, dest);
      }
      // Cached bytes do not follow the file: the version at the new path can hold other bytes.
      this.forget(from);
      this.forget(to);
      this.forget(dest);
      this.dropListing(fromDir);
      this.dropListing(toDir);
      // The Mac put a file at `to` (after a conflict it is at `dest`), so a drive file that was
      // set aside at either name shows again. (No effect when `to` is a stand-in name.)
      this.setAside.delete(to);
      this.setAside.delete(dest);
      this.standInMoved(from, dest);
      // An old handle of the name that the file takes must not point at the new file.
      this.dropId(dest);
      this.moveId(from, dest);
      // A memory-only buffer that became a real file uploads before the rename replies: the save
      // of the app is then on the drive, and the file shows the time of the drive from the start.
      // A time that changes after the save makes NSDocument report "changed by another
      // application". The handles moved first, so a lookup during the upload gets the final one.
      // A failed upload does not fail the rename: retryLater logged it, and its timer has the bytes.
      if (uploadNow) {
        await this.flushLocked(to).catch(() => {});
        // A listing that was loaded during the upload holds the time of the Mac for this file.
        this.dropListing(toDir);
      }
      return false;
    });
    if (again) return this.renameLocked(fromDir, fromName, toDir, toName);
  }

  /**
   * A safe-save moves the stored file `from` to the memory-only name `to`. The drive file stays:
   * the Mac sees a stand-in at `to` and nothing at `from`, until the save puts the new file there.
   */
  private async setAsideLocked(from: string, to: string, mtimeMs: number): Promise<void> {
    // The save that follows replaces a file that the Mac sees. If the Mac never read it, the
    // version of now is the base, as for a truncate.
    const base = this.base.get(from) ?? (await this.api.version(from));
    let bytes = this.content.get(from)?.bytes;
    if (!bytes) {
      try {
        bytes = (await this.api.read(from)).bytes;
      } catch (err) {
        // An agent deleted the file. If the Mac had read it, its base stays above 0, so the
        // save ends as a conflict copy.
        if (!(err instanceof FsError && err.status === NFS3ERR_NOENT)) throw err;
        bytes = new Uint8Array(0);
      }
    }
    // Nothing can fail from here on. A stand-in that this one replaces releases its drive file.
    this.base.set(from, base);
    this.standInMoved(to);
    this.dirty.set(to, { path: to, buf: bytes.slice(), len: bytes.length, gen: 0, flushedGen: 0, mtimeMs, localOnly: true });
    this.setAside.set(from, to);
  }

  private moveId(from: string, to: string): void {
    for (const [p, id] of [...this.ids]) {
      if (p === from || p.startsWith(`${from}/`)) {
        const np = to + p.slice(from.length);
        this.ids.delete(p);
        this.ids.set(np, id);
        this.paths.set(id, np);
      }
    }
  }

  private dropId(path: string): void {
    const id = this.ids.get(path);
    if (id !== undefined && id !== ROOT_ID) {
      this.ids.delete(path);
      this.paths.delete(id);
    }
  }

  // ---- durability --------------------------------------------------------

  /** Upload a file's RAM buffer now. Resolves once the drive holds those bytes. */
  async flush(path: string): Promise<void> {
    await this.withPaths([path], () => this.flushLocked(path));
  }

  /** True when the drive had moved on and the bytes went to a conflict copy, not to `path`. */
  private async flushLocked(path: string): Promise<boolean> {
    const d = this.dirty.get(path);
    if (!d || d.localOnly || d.gen === d.flushedGen) return false;
    this.stopTimer(d);
    const gen = d.gen;
    const snapshot = d.buf.slice(0, d.len);
    let version: number;
    try {
      version = await this.api.write(path, snapshot, this.base.get(path) ?? 0);
    } catch (err) {
      if (err instanceof ConflictError) return this.resolveConflictLocked(path, d, gen, snapshot);
      return this.retryLater(d, `upload of ${path}`, err);
    }
    this.finishUploadLocked(path, d, gen, snapshot, version);
    return false;
  }

  /** Keep the bytes and retry; COMMIT still reports the failure to the client. */
  private retryLater(d: Dirty, what: string, err: unknown): never {
    this.log(`agent-fs nfs: ${what} failed, retrying in ${this.retryMs / 1000}s: ${(err as Error)?.message ?? err}`);
    if (this.dirty.get(d.path) === d) this.schedule(d, this.retryMs);
    throw err;
  }

  private finishUploadLocked(path: string, d: Dirty, gen: number, snapshot: Uint8Array, version: number): void {
    this.base.set(path, version);
    d.flushedGen = gen;
    this.remember(path, snapshot, d.mtimeMs, version);
    // The folder changed: its listing goes, with each load in flight (it started before this
    // upload landed, and would hide the file). The next one shows the file with the time of the
    // drive. A patched entry would hold the time of the Mac until the listing got old.
    this.dropListing(parentOf(path));
    if (d.gen === gen && this.dirty.get(path) === d) this.dirty.delete(path);
  }

  /**
   * The upload of `path` got a 409. False when the head already holds these bytes (a retry of an
   * upload that timed out but landed). Else the bytes go to a conflict copy, the path shows the
   * drive version again, and the base stays: only a read by the Mac moves it. A path with no
   * head (an agent deleted it) gets base 0, so that the next save makes the file again.
   */
  private async resolveConflictLocked(path: string, d: Dirty, gen: number, snapshot: Uint8Array): Promise<boolean> {
    let head: DriveReadResult | null = null;
    try {
      head = await this.api.read(path);
    } catch (err) {
      // No head: an agent deleted or moved the file. That is a conflict too.
      if (!(err instanceof FsError && err.status === NFS3ERR_NOENT)) return this.retryLater(d, `conflict check for ${path}`, err);
    }
    if (head && (head.contentHash ?? sha256(head.bytes)) === sha256(snapshot)) {
      this.finishUploadLocked(path, d, gen, snapshot, head.version);
      return false;
    }
    // The copy name is reserved from its upload until the handle has moved there: a create or a
    // rename of the Mac onto it waits, and then finds the copy.
    let release: (() => void) | undefined;
    const reserve = (name: string) => {
      let done!: () => void;
      this.reserved.set(name, new Promise<void>((r) => (done = r)));
      release = () => {
        this.reserved.delete(name);
        done();
      };
    };
    try {
      let copyPath: string | undefined;
      let copyVersion = 0;
      try {
        for (const candidate of this.conflictCopyPaths(path)) {
          // An unsaved file of the Mac has this name: its own upload must stay create-only.
          if (this.dirty.has(candidate)) continue;
          // A folder has this name (an empty one exists only in memory): the handle cannot become it.
          if ((await this.exists(candidate))?.type === "directory") continue;
          reserve(candidate);
          try {
            copyVersion = await this.api.write(candidate, snapshot, 0);
            // The upload was create-only, so cached bytes of this name are of a file that is gone.
            this.forget(candidate);
            copyPath = candidate;
            break;
          } catch (err) {
            // The name is taken: try the next one.
            release?.();
            release = undefined;
            if (!(err instanceof ConflictError)) throw err;
          }
        }
        if (!copyPath) throw new FsError(NFS3ERR_IO, `no free conflict copy name for ${path}`);
      } catch (err) {
        return this.retryLater(d, `conflict copy for ${path}`, err);
      }
      this.log(`agent-fs nfs: conflict on ${path} (base v${this.base.get(path) ?? 0}), saved Mac version to ${copyPath}`);
      this.forget(path);
      this.dropListing(parentOf(path));
      // The open handle of the Mac follows its bytes to the copy: an app that writes on (more chunks,
      // a later save through the same handle) writes into its copy, not into the agent file. The
      // name shows the drive version, with a new handle. An old handle of the copy name is of a file
      // that is gone, so it goes.
      d.flushedGen = gen;
      if (this.dirty.has(copyPath)) {
        // The Mac made a file of that name while the copy uploaded. That file keeps the name and its
        // handle: its create-only upload then ends as a conflict copy of its own. This handle stays.
        if (this.dirty.get(path) === d && d.gen === gen) this.dirty.delete(path);
        else if (this.dirty.get(path) === d) this.schedule(d, this.flushIdleMs);
        return true;
      }
      this.base.set(copyPath, copyVersion);
      if (this.dirty.get(path) === d) {
        if (d.gen === gen) this.dirty.delete(path);
        else this.rekey(d, copyPath);
      }
      this.dropId(copyPath);
      this.moveId(path, copyPath);
      // No head: the Mac knows from now on that the file is gone (base 0).
      if (!head && !this.dirty.has(path)) this.base.set(path, 0);
      return true;
    } finally {
      release?.();
    }
  }

  /** Candidate paths for a conflict copy of `path`: the plain name, then ` 2`, ` 3`. */
  private *conflictCopyPaths(path: string): Generator<string> {
    const dir = parentOf(path);
    const stamp = formatConflictStamp(this.now());
    for (let n = 1; n <= MAX_CONFLICT_ATTEMPTS; n++) {
      yield this.child(dir, conflictCopyName(baseName(path), stamp, n));
    }
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.dirty.keys()].map((p) => this.flush(p)));
  }

  /** Paths with bytes not yet on the drive (for shutdown warnings). */
  pending(): string[] {
    return [...this.dirty].filter(([, d]) => !d.localOnly && d.gen !== d.flushedGen).map(([p]) => p);
  }
}
