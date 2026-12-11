---
date: 2026-12-10T18:39:55Z
topic: "Close the gaps of the macOS mount (NFS)"
author: Claude (with Taras)
planner: Claude
status: in-progress
autonomy: critical
last_updated: 2026-12-10
---

# Close the gaps of the macOS mount (NFS) Implementation Plan

## Overview

`agent-fs mount` on macOS runs a local NFSv3 server and mounts it with `mount_nfs` (PR #251). This plan makes its writes conflict-safe, makes multi-GB files work, closes four smaller limits, corrects the docs, and improves the look in Finder.

- **Motivation**: a save from the Mac overwrites a concurrent agent edit, and a file above about 100 MiB cannot be saved through the mount.
- **Related**: `packages/cli/src/nfs/{vfs,drive-api,server}.ts`, `packages/cli/src/commands/nfs-mount.ts`, `packages/cli/src/lib/macos-mount.ts`, `packages/server/src/routes/files.ts`, `packages/core/src/ops/mv.ts`, `TEST-ON-MAC.md`, `MOUNTING.md`.
- **Branch**: `taras/mac-mount-gaps` (from `e5a14b8`, v0.18.48).

## Current State Analysis

| Gap | Evidence |
|---|---|
| Last writer wins | `packages/cli/src/nfs/drive-api.ts:52` calls `putRaw` with no `ifMatch`. `vfs.ts` holds no version. `DriveApi.read` drops the `version` that `getRaw` returns. The route (`packages/server/src/routes/files.ts:141-164`) maps `If-Match: <n>` to `expectedVersion`, and `If-Match: 0` means "must not exist". A mismatch gives HTTP 409 `EDIT_CONFLICT` (`packages/server/src/middleware/error.ts:19`). |
| Atomic save | A Cocoa save writes a temp file and renames it over the target. `renameLocked` (`vfs.ts:558`) has two paths: a buffer that is memory-only moves with `rekey` and uploads through `putRaw`, and a stored file moves with `api.move`. Neither checks the target. The `mv` op checks only the source version (`packages/core/src/ops/mv.ts:40`). Versions are per path, and `mv` returns the new version of the target (`MvResult.version`). |
| Upload retry | A `putRaw` that times out is not retried by the client (`api-client.ts:258`), but `flushLocked` retries after 10 s (`vfs.ts:681`). The first attempt can have landed. |
| Large read | `files.ts:46` calls `s3.getObject(key)` whole. `AgentS3Client`, `LocalStorageAdapter` and `MockS3Client` (`packages/core/src/test-utils.ts:56`) take no range. `Vfs.fetch` keeps the whole file in RAM (256 MB cache). |
| Large write | `Dirty.buf` holds the whole file in RAM. `flushLocked` sends it through `putRaw`, which the body limit stops (`maxUploadBytes`, 100 MiB default). `packages/cli/src/lib/multipart-upload.ts` exists (5 GiB cap, takes `expectedVersion`), and the mount does not call it. `/health` reports `maxUploadBytes` but not whether storage has presigned uploads. |
| Large rename | `mv` reads the whole object into server RAM to hash it (`mv.ts:73`). `upload-finish` does not: it streams the hash and skips the read above `getMaxUploadBytes()` (`packages/core/src/ops/upload.ts:160-179`). |
| Smaller limits | `mkdirLocked` only adds to `virtualDirs` (`vfs.ts:503`). A stored folder rename throws `NFS3ERR_NOTSUPP` (`vfs.ts:581`). Unsaved bytes live in RAM until COMMIT or 2 s idle (`vfs.ts:142`). `nfs-mount.json` holds one mount. |
| Docs | `README.md:67-123` says "macOS and Windows are not supported". `MOUNTING.md:54` says "Preview". `TEST-ON-MAC.md` installs the merged branch `feat/macos-nfs-mount`. |
| Finder | The mount source is `127.0.0.1:/`, so Finder shows a server row "127.0.0.1" and a generic network disk icon. |
| Tests | `packages/cli/src/nfs/__tests__/nfs-server.test.ts` drives hand-built RPC calls against `MemDrive`. `scripts/e2e.ts` has no NFS scenario. `mount --serve-only` works on each OS (`packages/cli/src/commands/mount.ts:152`). |

## Decisions (Taras, 2026-12-10)

1. **Conflict behavior: conflict copy.** The mount keeps both versions.
2. **Unsaved writes: spool all to disk** in `~/.agent-fs/spool/`. This replaces the "no file contents on local disk" promise of PR #251 for writes. Reads stay in RAM.
3. **More than one drive: several mounts at once**, one drive each.
4. **Shipping: two PRs.** PR 1 holds Phases 1 and 2. PR 2 holds Phases 3, 4 and 5. Claude opens no PR until Taras asks.

## Desired End State

- A save from the Mac never replaces a drive version that the Mac did not see. The Mac bytes go to a conflict copy next to the file.
- A 2 GB file copies into the mount and out of it with identical bytes. The mount process stays below about 400 MB of RAM. The server never holds a whole large object in RAM for a read, a multipart write or a rename.
- An empty folder made in Finder is still there after a remount. A stored folder renames. Unsaved writes survive `kill -9` of the mount process. Two drives mount at the same time.
- `README.md`, `MOUNTING.md`, `TEST-ON-MAC.md` and `skills/agent-fs/SKILL.md` describe what the mount does.
- Finder shows the server row "agent-fs.localhost" and the agent-fs logo as the volume icon.

## What We're NOT Doing

- A release. Taras runs `./scripts/release.sh` once per PR, when agent-swarm can take a new agent-fs version.
- macFUSE, kernel extensions, sudo.
- A File Provider extension (a logo in the Finder sidebar, sync badges). It needs a signed and notarized app.
- A server-side folder move, `expectedTargetVersion` on `mv`, files above 5 GiB, symlinks, a LaunchAgent for more than one mount.

## Implementation Approach

- Phase 1 (gap 1): a base version per path in `Vfs`, `If-Match` on each upload, a conflict copy on 409.
- Phase 2 (gap 4): the docs say what the mount does after Phase 1.
- Phase 3 (gap 2): range reads on `GET /raw`, a block cache, a disk spool, multipart upload, and an `mv` that does not buffer large objects.
- Phase 4 (gap 3): stored folder rename, kept empty folders, spool recovery, several mounts.
- Phase 5: host name `agent-fs.localhost` and a volume icon.
- Each phase adds unit tests against `MemDrive`, and extends one e2e scenario that drives `mount --serve-only` through RPC, so CI covers the mount with no kernel NFS client.
- Old servers stay usable: a server that answers 200 to a range request gets today's whole-file path.

## Quick Verification Reference

```bash
bun run typecheck
bun test packages/cli/src/nfs packages/cli/src/lib/__tests__/macos-mount.test.ts
bun run test
bun run scripts/e2e.ts "bun run packages/cli/src/index.ts --" --local-only
bun run scripts/e2e.ts "bun run packages/cli/src/index.ts --"          # MinIO: presigned uploads
```

Key files: `packages/cli/src/nfs/vfs.ts`, `packages/cli/src/nfs/drive-api.ts`, `packages/cli/src/nfs/__tests__/nfs-server.test.ts`, `packages/server/src/routes/files.ts`, `packages/core/src/ops/mv.ts`, `scripts/e2e.ts`.

---

## Phase 1: Safe writes (gap 1, PR 1)

### Rule for the base version

The base version of a path is the drive version that the mount last showed to the Mac.

- A download sets it (the `X-Agent-FS-Version` header of `getRaw`).
- An upload by the mount sets it to the version that the upload returns.
- A file that the Mac creates has base 0 (create-only upload).
- A truncate of a file with no base reads it with the `stat` op. A truncate of a file that has a base keeps that base.
- A conflict does not change it. It moves only on a download or on an upload by the mount.
- Versions are per path, so the base does not travel with a rename:
  - Rename of a buffer over an existing target (the `rekey` path): the buffer takes the base of the target. If the target has no base, the mount reads it with `stat`.
  - Rename of a stored file (the `api.move` path): the base of the target becomes the version that `mv` returns. The base of the source is dropped.
- A remove drops it.

A save is a conflict when the drive head differs from the base.

Known limit, to state in the docs: NFSv3 does not tell the server which app reads. If Quick Look reads a file again after an agent edit, the base moves forward, and a later save from an editor that still shows the old text is not a conflict.

### Changes Required

1. `vfs.ts`: `DriveApi.read` returns `{ bytes, version, contentHash }`. `DriveApi.write(path, bytes, baseVersion)` returns the new version. `DriveApi.move` returns the new version of the target. New `DriveApi.version(path)`: the `stat` op, `currentVersion`, 0 when the file does not exist. New `ConflictError extends FsError`.
2. `drive-api.ts`: pass `ifMatch` to `putRaw`. Map `code === "EDIT_CONFLICT"` (HTTP 409) to `ConflictError`, before the regex in `toFsError`.
3. `vfs.ts`: a `base: Map<path, number>` that follows the rule above. `Dirty` gets a `base` field. `flushLocked` uploads with it.
4. On `ConflictError` in `flushLocked`:
   - Read the head. If its content hash equals the SHA-256 of the Mac bytes, there is no conflict: set the base to the head version and finish as a normal upload. This covers a retry after an upload that timed out but landed.
   - Else upload the Mac bytes create-only to `<stem> (conflict <YYYY-MM-DD HHMMSS>)<ext>` in the same folder (local time). If that name exists, add ` 2`, ` 3`. If the name is above 255 bytes, shorten the stem.
   - Only after the copy is on the drive: drop the buffer, the cached content and the folder listing, so the path shows the drive version. The base stays. If the copy upload fails, the buffer stays and the usual retry runs.
   - Log one line to `mount.log`. COMMIT succeeds, because the bytes are on the drive.
   - The same path covers a file that an agent deleted or moved: the head is a delete record, so the save is a conflict, and the Mac bytes land in the copy.
5. Atomic save in `renameLocked`, file over an existing file:
   - `rekey` path: set the base of the buffer by the rule, so the upload in `flushLocked` does the check.
   - `api.move` path: if the target has a base and `api.version(to)` differs, it is a conflict: move the source to the conflict name, not to the target. The check and the `mv` are two calls, so a window of a few ms stays.
6. Skill update: `skills/agent-fs/SKILL.md`, section "macOS mount (NFS)": one paragraph on conflict copies.
7. E2E coverage: move the RPC client of `nfs-server.test.ts` to `packages/cli/src/nfs/rpc-test-client.ts`, used by the unit test and by `scripts/e2e.ts`. Add a scenario to `scripts/e2e.ts` that starts `mount --serve-only` against the e2e daemon and runs write, read and a conflict through RPC.
8. Version bump: none in this branch. Taras runs `./scripts/release.sh <patch>` for PR 1.

### Success Criteria

#### Automated Verification

- [x] `bun run typecheck`
- [x] `bun test packages/cli/src/nfs packages/cli/src/lib/__tests__/macos-mount.test.ts`
- [x] Unit: a save with no concurrent edit sends the base and stores the new version.
- [x] Unit: an agent edit between read and COMMIT gives a conflict copy, and the path keeps the agent bytes. The same through the idle timer.
- [x] Unit: a second save after a conflict, with no read between, gives a second conflict copy.
- [x] Unit: a new file uploads create-only. A file that appeared on the drive meanwhile gives a conflict.
- [x] Unit: truncate plus write of a file with no base uses the `stat` version. With a base it keeps the base.
- [x] Unit: atomic save through a memory-only temp file over an unchanged target replaces it, with no conflict copy. Over a changed target it gives a conflict copy.
- [x] Unit: the same two cases through a stored temp file (`api.move`). After the move, the next save of the target sends the version that `mv` returned.
- [x] Unit: a 409 whose head hash equals the Mac bytes is not a conflict.
- [x] Unit: an agent delete before the save gives a conflict copy. A copy name that exists gets a suffix. A failed copy upload keeps the buffer.
- [x] Unit (`drive-api.test.ts`, fake `ApiClient`): `ifMatch` is passed, and 409 becomes `ConflictError`.

#### Automated QA

- [x] `bun run scripts/e2e.ts "bun run packages/cli/src/index.ts --" --local-only` passes with the new serve-only scenario.
- [x] Manual E2E step A on this Mac (shell only).

#### Manual Verification

- [x] Manual E2E step B (TextEdit atomic save), with its control run. Run by Claude through AppleScript on 2026-12-11, accepted by Taras.

### Step B result (2026-12-11): failed at first, passes after the safe-save change

Claude ran step B with TextEdit through AppleScript. The first save of an open document replaced the agent edit, with no conflict copy. The control run passed.

The plan says "a Cocoa save writes a temp file and renames it over the target". On this mount the first save of a document does this instead (NFS trace, `P` = the file):

```
MKDIR  P.sb-<hex>-<X>              CREATE + WRITE + COMMIT  P.sb-<hex>-<X>/P    (new bytes, stored on the drive)
RENAME P -> P.sb-<hex>-<Y>         (the original moves away: the agent version goes with it)
RENAME P.sb-<hex>-<X>/P -> P       (the target is absent now, so no check can fail)
RMDIR  P.sb-<hex>-<X>              REMOVE P.sb-<hex>-<Y> (not always: after "Save Anyway" the backup stayed on the drive)
```

A second save of the same document renames the temp file over the target, as the plan assumed. That path is protected.

More facts from the run:

- When macOS has noticed the changed mtime, TextEdit shows "The file has been changed by another application" (Save Anyway, Revert, Save As). "Save Anyway" then runs the sequence above. When the attribute cache of the NFS client is still fresh, TextEdit saves with no dialog.
- Each such save leaves a delete record and "Moved from" versions in the history of `P`, and `P.sb-*` names show on the drive during the save.
- Review round 3 (Opus) found the same root cause in a plain rename: `mv a.md b.md` after an agent edit, then a save of `b.md`, replaces the agent edit. The base of the target becomes the `mv` version, though the Mac never saw the source head.

Decision (Taras, 2026-12-11): both of these, implemented by Claude.

- **Safe-save names stay in memory.** `<name>.sb-<id>-<rand>` (file or folder) is a memory-only name, like `.TemporaryItems`. The rename of the original to such a name does not touch the drive: the Mac sees a stand-in there and nothing at the old name, and the base of the old name stays. The rename of the new file to the old name is then one upload against that base. A conflict gives a conflict copy. The drive gets one version per save and never shows a `.sb-` name. If the save stops halfway (the stand-in is removed, or renamed back), the drive file shows again.
- **Rename guard.** A rename of a stored file sends its base to `mv` as `expectedVersion`. If the drive head differs, the rename fails with `NFS3ERR_IO` and `mount.log` says why. This covers each editor that moves the original away before it writes a new file. A file that the Mac never read has no base and moves with no check.

Result on a real mount, TextEdit driven by AppleScript: a save after an agent edit keeps the agent bytes and makes a conflict copy with the TextEdit text. Three saves in a row with no agent edit make three plain versions, no conflict copy and no dialog. An agent edit before a later save of the same document also gives a conflict copy.

One more change came from that run: a memory-only buffer that a rename turns into a real file uploads before the rename replies. With an upload after the idle time, the file time changed after the save, and TextEdit then reported "changed by another application" at the next save.

### Implementation notes (2026-12-11)

Implemented by Gemini 4 Neon. Two review rounds (Neon, Opus) found data-loss paths in rename and truncate. Claude fixed them, each with a regression test. Rules that the code adds to "Rule for the base version":

- A rename target that the Mac never read and sees as absent has base 0. A file that an agent made there meanwhile gives a conflict copy. Cost: one `stat` call per rename of a stored file to a new name.
- A rename target that the Mac sees but never read has no base. The `api.move` path replaces it with no check.
- A conflict whose head is a delete record sets the base to 0 ("the Mac knows that the file is gone"), once no unsaved bytes wait at that path. The next save that creates the file, or renames a file there, makes it again. Without this, each later save of that path is a conflict copy.
- A truncate (SETATTR size 0) of a file that the Mac read and an agent deleted makes a buffer with the old base, so the save ends as a conflict copy. This holds only while the base is above 0: after that conflict copy, a second truncate through the same open handle returns `NFS3ERR_STALE`.
- A write with no truncate to a file that an agent deleted: `NFS3ERR_STALE` when the folder listing shows the delete. While the listing is still old, the write ends as a conflict copy if the bytes are cached, and as `NFS3ERR_STALE` if they are not.
- A file that the Mac creates at a name whose base is above 0 uploads against that base. Such a name has no file only after an agent delete or move (a remove or rename by the Mac drops the base), so the first create after an agent delete ends as a conflict copy, and the next one makes the file.
- A rename that lands a new file drops the folder listing again after its upload, and a listing load that started before a drop is not kept.
- A write that lands while the unsaved bytes of the original upload fails the first rename of a safe-save with `NFS3ERR_IO`: a stand-in never uploads.
- A safe-save file that an older mount left on the drive can be removed through the mount.
- Older defect of `main` (v0.18.48), fixed here at the wish of Taras (2026-12-11): after an agent deleted a file that the Mac opened, `echo x > file` failed with "No such file or directory" for good. GETATTR on the old handle returned `NFS3ERR_NOENT`, so the macOS client kept the name in its cache. The calls that take the handle of the object itself (GETATTR, SETATTR, ACCESS, READ, WRITE, READDIR, READDIRPLUS, FSSTAT, FSINFO, PATHCONF) now return `NFS3ERR_STALE` for an object that is gone. Control on `main`: three creates in 30 s all failed. With the fix: the first access fails once with "Stale NFS file handle", the second create goes to a conflict copy (the rule above), the third makes the file.
- A remove of a file that is gone on the drive (an agent delete, or a remove whose reply was lost) drops the base. It succeeds while the folder listing still shows the file, and returns `NFS3ERR_NOENT` when the listing shows the delete. The next create of that name is a plain new file. A base stays for a set-aside file and while unsaved bytes wait.
- A folder that is gone makes its handle stale (`NFS3ERR_STALE`) for a listing, a lookup and a create in it. A folder that still holds something in memory (unsaved bytes, the temp names of a save) stays a folder, so a save in a folder whose last file an agent deleted still ends, as a conflict copy. An rmdir drops the listing of the parent, so `rm -rf dir && mkdir dir` works. A folder cannot be renamed into itself.
- Each upload drops the listing of its folder, with each listing load in flight. An older listing cannot hide the saved file, and the file shows the time of the drive right after the save.
- `toFsError` maps only "File not found" and "File or folder not found" to `NFS3ERR_NOENT`, which reads as version 0 and as a stale handle. "Drive not found", a proxy page and each other error is an I/O error.
- The base lives only in `Vfs.base`. `Dirty` has no `base` field (item 3 of "Changes Required" asked for one): two copies of one value went out of step.
- A download whose content hash does not match its bytes sets no base and no cache. The raw route reads the bytes and the version in two steps.
- A rename of a file whose unsaved edit ends as a conflict copy fails with `NFS3ERR_IO`. The drive file at the source is the agent version and does not move.
- A download that ends after a remove, a rename or a conflict of its path sets no base and no cache. A download of a version older than the base does not move it back.
- Cached bytes do not follow a file through a rename.
- Only `code === "EDIT_CONFLICT"` is a conflict. A 409 with another body is an I/O error and retries.

Decided by Taras (2026-12-11): a write with no truncate, after the drive moved on and the old bytes left the cache, starts from the head bytes with the old base. The conflict copy then holds the head bytes plus the Mac patch.

Known and not fixed:

- `mv` cannot check the target version: a window of a few ms stays between the check and the move.
- A conflict-copy upload that timed out but landed gives a second copy on retry.
- An atomic save through a memory-only temp file drops unsaved in-place bytes of the target at the rename, also when the save later ends as a conflict copy.
- The rename guard also stops `mv` and a Finder rename of a file that an agent changed, until the Mac reads the file again.
- The safe-save rule depends on the temp name pattern of Foundation (`.sb-<hex>-<6 chars>`). An app with another "move away, then write" pattern gets the rename guard (an error), not a conflict copy.
- A remove (`rm`, Finder delete) does not check the version: it deletes a file that an agent changed. The history keeps the version.
- The bases live in the mount process. After a remount, a save from a document that was open before it uploads against the version of now.
- A stand-in that the app never removes (seen after "Save Anyway") stays in RAM and visible on the mount until the unmount.
- The rename that ends a save waits for the upload. The mount is `soft` with `timeo=600,retrans=2`: an upload above about 60 s makes the client send the RENAME again, and the second one returns NOENT though the save landed.
- A rename of a file with unsaved bytes to a memory-only name that is not a safe-save name returns `NFS3ERR_ACCES` (before this change it moved the buffer to memory and left the drive file visible).
- PR review (desplega-bot, 2026-12-11): after a conflict, the open handle of the Mac follows its bytes to the conflict copy (more chunks and later saves through it update the copy, an old handle of the copy name goes stale), and the name shows the drive version with a new handle. A torn download is read again, up to 3 times, then the READ fails. A name that the Mac looked up as absent counts as absent for a rename until the Mac sees it, so a file that an agent makes there later gives a conflict copy.
- Accepted by Taras (2026-12-11, PR review): a CREATE of the Mac that already waits on a folder listing at the exact conflict copy name can still take that name during the copy upload. The writing handle then stays on the original name, and its later chunks go to separate copies. A copy name never goes to a folder (skipped).
- Review round 7 took two things of round 6 out again, because under concurrency they did more harm than good. (1) A new file, a new folder and a conflict copy do not drop the old handle of their name: the drop could hit the handle of a live object. So the handle of a file that an agent deleted works again when a new file takes the name. (2) An rmdir and a folder rename do not drop the bases under the folder: the drop could remove the base of a live file. So after an agent emptied a folder and the Mac removed and re-made it, the first create of an old file name there ends as a conflict copy once.
- A stored folder that the Mac empties itself is gone after about 2 s (object storage has no folders). Older limit of `main`. Phase 4b (kept empty folders) covers it.
- A rename whose reply was lost (the drive took the `mv`, the client got a timeout) leaves the base of the old name. The next create of that name then ends as a conflict copy once, with no agent action.
- A download that races with an agent delete on the server can come back with the version of the delete record and no content hash. The mount takes it, and the next save then makes the file again with no conflict copy. A check here would stop the cache for each file that has no hash.
- The message of commit `434967f` says "the name works again after that". Exact: the next create goes to a conflict copy, and the one after it makes the file. Say this in the PR body.
- `renameLocked` has five branches in one closure. An extraction of the stored-to-stored branch is a follow-up.
- If an app stops after the first rename of a safe-save and never removes or renames the stand-in, the file stays hidden on the Mac until the unmount. The drive holds it.

For the PR body: `landing/public/docs/fuse-mount.md` also carries two older changes of `docs/fuse-mount.md` (drive naming bullets, 100 MiB). They come from the `pnpm build` sync, not from this work.
- A stored object with no version row reports version 0, so a rename can replace it.

---

## Phase 2: Docs (gap 4, PR 1)

### Changes Required

1. `README.md`: rename "FUSE mount (Linux)" to "Mount as a folder". Add a macOS part: `agent-fs mount`, `--install`, `unmount`, a link to `TEST-ON-MAC.md`. Line 82 becomes "Windows is not supported. macOS uses the NFS mount below". Lines 117-119: say that the note is about the FUSE helper only.
2. `MOUNTING.md`: title and intro cover both systems. The row at line 54 moves out of "known gaps" into a short macOS section. "Preview" stays until Phase 4.
3. `TEST-ON-MAC.md`: section 1 installs the released package (`bun install -g @desplega.ai/agent-fs`). "Known limits": the "last writer wins" line becomes the conflict rule and its Quick Look limit.
4. `docs/fuse-mount.md`, `docs/fuse-compat.md`: one line each that points macOS readers to `MOUNTING.md`. No new doc page, so `landing/content/markdown.ts` does not change.

### Success Criteria

#### Automated Verification

- [x] `grep -n -i "not supported" README.md MOUNTING.md` shows no line that says macOS has no mount.
- [x] `grep -rn "feat/macos-nfs-mount" . --include='*.md' | grep -v thoughts` is empty.
- [x] `cd landing && pnpm build`

#### Automated QA

- [ ] Each command in the new macOS part of `README.md` runs on this Mac as written.

#### Manual Verification

- [x] Taras reads the README macOS part. Approved on 2026-12-11.

---

## Phase 3: Large files (gap 2, PR 2)

### Changes Required

**3a. Server**

1. `packages/core/src/storage/adapter.ts`: `getObject(key, versionId, opts)` gets `opts.range?: { start: number; end: number }` (inclusive). `GetObjectResult` gets `totalSize`.
2. Implement the range in `packages/core/src/s3/client.ts` (`Range: bytes=a-b`, read `ContentRange`), in `packages/core/src/storage/local-adapter.ts` (the range option of `files-sdk/fs` if 3.1 has one, else read and slice: check its docs first), and in `MockS3Client` (`packages/core/src/test-utils.ts`).
3. `packages/server/src/routes/files.ts`: parse one `bytes=a-b` or `bytes=a-` range. Reply 206 with `Content-Range` and `Accept-Ranges: bytes`, 416 for a range outside the file, and 200 as today with no `Range` header. The version and hash headers stay on each reply. Document the header in `packages/core/src/openapi.ts` if `/raw` is there.
4. `packages/server/src/app.ts`: `/health` also returns `presignedUploads` (from `s3.capabilities`).
5. `packages/core/src/ops/mv.ts`: do not buffer a large object. Take the content hash from the head version row of the source. If the row has none, use `hashObject` when the adapter has it. Above `getMaxUploadBytes()`, skip the `getObject` and the text extraction, as `upload-finish` does (`upload.ts:172-179`). Check that `copyObject` works at the 5 GiB cap (the S3 single-call copy limit is 5 GB).

**3b. Mount: block reads**

1. `ApiClient.getRaw` takes `range` and returns `status`. `DriveApi.readRange(path, offset, length)` returns `{ bytes, version, contentHash }`.
2. `Vfs`: replace the whole-file cache by a block cache. Blocks of 8 MiB, LRU, 256 MB cap, keyed by path, size and mtime (the validity rule of today). Parallel READs of one block share one request.
3. If a block reply has a different version than the first block of that file, drop the blocks and the listing of that file, then read again.
4. A 200 reply to a range request means an old server: keep today's whole-file path for it.
5. The conflict check of Phase 1 reads the head hash with a 1-byte range, and no more with a whole download.

**3c. Mount: spool and large writes**

1. A buffer that uploads moves from a `Uint8Array` to a spool file in `~/.agent-fs/spool/<mount pid>/` (dir 0700, files 0600). WRITE is a `pwrite` at the offset. READ of a dirty file reads the spool file. Buffers of Finder metadata (`isLocalOnly`) stay in RAM.
2. No fsync. The spool protects against a dead mount process, not against a power loss.
3. A full local disk (`ENOSPC`) gives `NFS3ERR_NOSPC`. A 5 GiB write needs 5 GiB of free local disk.
4. At start the mount reads `/health`: the size limit is 5 GiB, or `maxUploadBytes` when `presignedUploads` is `false`. A WRITE or SETATTR past the limit fails at once with `NFS3ERR_FBIG`. FSINFO `maxfilesize` reports the limit. A server with no `presignedUploads` field gets 5 GiB: if `upload-start` then fails, the spool file stays and `mount.log` says why.
5. `flushLocked`: at or below `MULTIPART_THRESHOLD_BYTES` (100 MiB) it reads the spool file and calls `putRaw`. Above, it calls `uploadMultipart(client, org, drive, path, Bun.file(spool), { expectedVersion: base })`. A 409 from `upload-finish` follows the conflict path of Phase 1, and the conflict copy of a large file also goes through multipart.
6. A partial write into a large stored file downloads it to the spool through range reads first.
7. A spool file is deleted only after its upload landed, or after the Mac removed the file. A clean unmount whose last upload failed keeps it.

**3d. Docs, skill, e2e**

1. Remove the claim "file contents never touch local disk": `TEST-ON-MAC.md` line 6 and section 6, `skills/agent-fs/SKILL.md` (macOS mount paragraph), the header comments of `vfs.ts` and `nfs-mount.ts`. Say: reads stay in RAM, unsaved writes go to `~/.agent-fs/spool/` until the upload.
2. `TEST-ON-MAC.md` "Known limits": remove the whole-file download line, add the 5 GiB cap and the local disk need.
3. E2E coverage: the serve-only scenario gets a range read (both modes) and one write above the threshold (default mode only: local storage has no presigned uploads).
4. Version bump: Taras, for PR 2. The server change reaches prod on the merge to `main`.

### Success Criteria

#### Automated Verification

- [ ] `bun run typecheck`
- [ ] `bun run test`, which includes `packages/core/src/storage/__tests__/`
- [ ] Unit (route): 206 with the right bytes and `Content-Range`, an open-ended range, 416, and 200 with no header.
- [ ] Unit (adapters): `getObject` with a range on S3, local and mock.
- [ ] Unit (`mv`): a move of an object above the cap makes no `getObject` call, and the target version has the content hash of the source.
- [ ] Unit (`Vfs`): a sequential read of a 3-block file makes 3 range calls and holds at most the cap. A random READ fetches one block. A version change between blocks reads again. A 200 reply uses the whole-file path.
- [ ] Unit (`Vfs`): out-of-order WRITEs land at the right offsets in the spool. A flush above the threshold calls multipart with the base. The spool file is gone after the upload, and stays after a failed upload.
- [ ] Unit (`Vfs`): a WRITE past the limit returns `NFS3ERR_FBIG` with no spool growth. `ENOSPC` maps to `NFS3ERR_NOSPC`. Finder metadata makes no spool file.

#### Automated QA

- [ ] `bun run scripts/e2e.ts "bun run packages/cli/src/index.ts --" --local-only`
- [ ] `bun run scripts/e2e.ts "bun run packages/cli/src/index.ts --"` (MinIO)
- [ ] Manual E2E step C on this Mac (shell only), which includes a rename of the 2 GB file.

#### Manual Verification

- [ ] Taras opens a large video from the mount in QuickTime and seeks in it.

---

## Phase 4: Smaller limits (gap 3, PR 2)

### Changes Required

**4a. Rename of a stored folder.** Under the namespace lock: flush the buffers inside, list the folder recursively with `ls`, then call `mv` per file and move ids, buffers, cache entries and bases (each target base is the version that its `mv` returned). The first failed `mv` stops the loop and returns `NFS3ERR_IO`. The folder is then split over the two names, both parts stay visible, and `mount.log` names the first file that did not move. S3 has no atomic prefix move, so a server-side op has the same limit.

**4b. Empty folders are kept.** mkdir stays in memory at first, as today. A folder that still has no stored child after 2 s idle, and at unmount, gets `<folder>/.keep` create-only: the marker of the web app (`live/src/hooks/use-file-mutations.ts:10`). A temp folder of a save is gone before the timer, so it makes no marker. `rmdirLocked` removes a `.keep` that is the only entry. This step needs 4a first, because a kept folder is a stored folder.

**4c. `kill -9`.** Each spool file gets a sidecar JSON `{ path, base, orgId, driveId }`. On start, `serve` scans `~/.agent-fs/spool/` for dirs whose pid is dead and whose sidecars name the same org and drive. It uploads each file with its recorded base (a conflict gives a conflict copy), then deletes it. `mount status` reports spool dirs that belong to another drive.

**4d. Several mounts.** State moves from `nfs-mount.json` to one file per mountpoint in `~/.agent-fs/nfs-mounts/`. `mount` refuses only a mountpoint that is in use. `unmount <path>` stops one mount, and `unmount` with no path stops all. `mount status` lists all. `agent-fs open` and the Quick Action find the mount by the path. The dead-mount checks run per mount. `--install` stays single-mount. An old `nfs-mount.json` is read once and converted.

**4e. Docs, skill, e2e.** Remove "Preview" from `MOUNTING.md` if the manual steps passed. Update "Known limits" and "What was tested where" in `TEST-ON-MAC.md`, and the command table in `SKILL.md` (`mount`, `unmount`, `mount status`, `open`). E2E coverage: the serve-only scenario gets mkdir plus a folder rename.

### Success Criteria

#### Automated Verification

- [ ] `bun run typecheck`
- [ ] `bun run test`
- [ ] Unit: rename of a stored folder with nested files moves each file, and old handles follow. A failed `mv` in the middle returns IO and leaves both parts listed.
- [ ] Unit: an empty folder gets `.keep` after the idle time, and a new `Vfs` on the same drive lists the folder. A folder that is removed, or gets a file, before the timer makes no `.keep`. rmdir of a folder with only `.keep` removes it.
- [ ] Unit: a leftover spool file with a sidecar uploads on start. A leftover with a stale base becomes a conflict copy. A leftover of another drive stays.
- [ ] Unit: two mounts are recorded. `unmount <path>` clears one. `open` picks the mount by path. An old `nfs-mount.json` converts.

#### Automated QA

- [ ] `bun run scripts/e2e.ts "bun run packages/cli/src/index.ts --" --local-only`
- [ ] Manual E2E steps D to G on this Mac (shell only).

#### Manual Verification

- [ ] Taras makes a folder in Finder, renames it, and sees it after a remount.
- [ ] Taras saves a file from TextEdit and sees no `.keep` or temp folder left on the drive.

---

## Phase 5: Finder look (PR 2)

A throwaway test on this Mac (in-memory drive, macOS 27.2) confirmed both mechanisms with no sudo and no signed app:

- `mount_nfs -o inet,... agent-fs.localhost:/ <dir>` mounts. macOS resolves `*.localhost` to loopback. `inet` is necessary, because the name also resolves to `::1` and the server listens on IPv4.
- A `.VolumeIcon.icns` at the volume root plus the custom-icon flag in the root's `com.apple.FinderInfo` (macOS stores it in the AppleDouble file `._.`) changes the volume icon. `NSWorkspace.icon(forFile:)` returned the test icon.

Not confirmed: the look of the row in the Finder sidebar. No screenshot of Finder was taken.

**Prerequisite:** a logo file from Taras, 1024 px. `live/public/favicon.svg` is a floppy disk picture.

### Changes Required

1. `packages/cli/src/lib/macos-mount.ts`: mount source `agent-fs.localhost:/` and the `inet` option. If the name does not resolve to `127.0.0.1`, use `127.0.0.1:/` as today.
2. `vfs.ts`: serve `/.VolumeIcon.icns` and `/._.` from memory at the root, as `/.metadata_never_index` is served today. Add `.VolumeIcon.icns` to `LOCAL_ONLY`, so neither file reaches the drive.
3. An `agent-fs.icns` asset in the CLI package. Check that `bun run build` and the npm package `files` include it.
4. Docs: `TEST-ON-MAC.md` section 3 (and the sudo fallback line), `SKILL.md`.

### Success Criteria

#### Automated Verification

- [ ] `bun run typecheck`
- [ ] `bun test packages/cli/src/nfs packages/cli/src/lib/__tests__/macos-mount.test.ts`
- [ ] Unit: READDIR of the root lists `.VolumeIcon.icns`, READ returns the icns bytes, and no `write` reaches the drive.
- [ ] Unit: `/._.` parses as AppleDouble with the custom-icon bit in FinderInfo.
- [ ] Unit: `mountNfsOptions` has `inet`, and the source falls back to `127.0.0.1:/`.

#### Automated QA

- [ ] Manual E2E step H on this Mac: the mount source, the icon file on the mount and not on the drive, and the icon that `NSWorkspace.icon(forFile:)` returns.

#### Manual Verification

- [ ] Taras checks in Finder: the name of the sidebar row, and the logo on the Desktop and in the window title.

---

## Appendix

- **Conflict copy name**: `<stem> (conflict <YYYY-MM-DD HHMMSS>)<ext>`, local time, in the folder of the file.
- **Size numbers**: read block 8 MiB, read cache 256 MB, multipart threshold 100 MiB (`MULTIPART_THRESHOLD_BYTES`), file cap 5 GiB (`MAX_MULTIPART_UPLOAD_BYTES`).
- **Old server**: no range support gives a 200 reply and the whole-file path. No `presignedUploads` in `/health` gives the 5 GiB limit and a late failure.
- **Local facts**: the repo `.env` points S3 at R2. Taras has a live mount at `~/agent-fs`: no test step touches it. His Mac has little free disk: delete `/tmp/macmount-*` after each run.

## Review Errata

_Reviewed: 2026-12-10 by Claude (auto-apply mode)_

### Applied

- [x] Critical: the base version moved with the file on rename, so each atomic save became a conflict copy. Auto-applied: per-path rule in Phase 1, `DriveApi.move` returns the version.
- [x] Critical: a second save after a conflict overwrote the agent edit. Auto-applied: a conflict does not move the base, and a truncate keeps an existing base.
- [x] Critical: `mv` loads a whole object into server RAM, so a rename of a multi-GB file could exhaust prod. Auto-applied: step 3a.5.
- [x] Important: a retry after an upload that timed out but landed gave a false conflict. Auto-applied: head hash check in Phase 1.
- [x] Important: "deleted on a clean unmount" lost the bytes of a failed last upload. Auto-applied: step 3c.7.
- [x] Important: `.keep` at mkdir time made a marker for each temp folder. Auto-applied: idle timer in 4b, and 4a before 4b.
- [x] Important: spool rules were missing (Finder metadata, `ENOSPC`, fsync). Auto-applied: steps 3c.1 to 3c.3.
- [x] Important: the mount learned the size limit only at upload time. Auto-applied: `/health` `presignedUploads`, step 3c.4.
- [x] Important: the `raw-range` feature flag and `totalSize` on the client had no reader. Auto-applied: removed.
- [x] Important: the docs kept the "no file contents on local disk" claim. Auto-applied: step 3d.1.
- [x] Important: `open` and the Quick Action did not know several mounts. Auto-applied: 4d.
- [x] Important: `MockS3Client` and the storage tests were not in Phase 3. Auto-applied.
- [x] Important: conflict edge cases had no rule. Auto-applied: Phase 1 step 4.
- [x] Important: the shipping unit was not stated. Auto-applied: two PRs (decision 4).
- [x] Important: template sections and checkbox success criteria were missing, and phase numbers did not follow the order of work. Auto-applied.
- [x] Minor: manual step F, the pid lookup, the shell alias, the place of the RPC test client, the logo prerequisite. Auto-fixed.

### Remaining

None.

---

## Manual E2E

All on this Mac, no sudo. Each mount is unmounted at the end of its step.
The daemon uses its own `AGENT_FS_HOME`, so it does not see the live mount at `~/agent-fs`.
`scripts/e2e.ts:308` boots an isolated local daemon the same way: copy its env if `afs auth whoami` shows no user.

```bash
# Setup: isolated daemon and CLI from this worktree
export AGENT_FS_HOME=/tmp/macmount-home
afs() { bun run packages/cli/src/index.ts -- "$@"; }
mountpid() { afs mount status | awk '/PID/ {print $4; exit}'; }
env -u S3_ENDPOINT -u S3_BUCKET -u S3_ACCESS_KEY_ID -u S3_SECRET_ACCESS_KEY bun run packages/cli/src/index.ts -- daemon start
afs auth whoami
afs mount /tmp/macmount-m && afs mount status

# A. Conflict from an in-place save (Phase 1)
echo "v1" > /tmp/macmount-m/a.md; sleep 3; afs cat /a.md
cat /tmp/macmount-m/a.md                         # the Mac reads v1
afs write /a.md --content "agent edit"           # the drive moves on
echo "mac edit" > /tmp/macmount-m/a.md; sleep 6
afs ls / ; afs cat /a.md                         # "agent edit", plus "a (conflict ...).md" with "mac edit"
echo "mac edit 2" > /tmp/macmount-m/a.md; sleep 6
afs ls / ; afs cat /a.md                         # still "agent edit", and a second conflict copy

# B. Conflict from an atomic save (Phase 1)
open -e /tmp/macmount-m/a.md                     # TextEdit: change a line, do not save yet
afs write /a.md --content "agent edit 2"
# save in TextEdit, then:
afs ls / ; afs cat /a.md                         # "agent edit 2" stays, the TextEdit text is in a conflict copy
# Control: the same steps with no agent write give no conflict copy, and /a.md has the TextEdit text.

# C. Large file (Phase 3, daemon on MinIO: start agent-fs-minio and the daemon with S3_* set to it)
mkfile -n 2g /tmp/macmount-big.bin && dd if=/dev/urandom of=/tmp/macmount-big.bin bs=1m count=64 conv=notrunc
cp /tmp/macmount-big.bin /tmp/macmount-m/big.bin && sync
afs stat /big.bin                                # size 2147483648
cmp /tmp/macmount-big.bin /tmp/macmount-m/big.bin && echo same
ps -o rss= -p "$(mountpid)"                      # below about 400000 (KB)
ls "$AGENT_FS_HOME/spool"/*/ 2>/dev/null         # no file left after the upload
mv /tmp/macmount-m/big.bin /tmp/macmount-m/big2.bin && afs stat /big2.bin   # the daemon RSS does not grow by 2 GB
dd if=/dev/zero of=/tmp/macmount-m/toobig.bin bs=1m count=1 seek=6000       # fails with "File too large"

# D. Rename of a stored folder (Phase 4)
mkdir -p /tmp/macmount-m/dir/sub && echo x > /tmp/macmount-m/dir/sub/f.md; sleep 3
mv /tmp/macmount-m/dir /tmp/macmount-m/dir2 && afs cat /dir2/sub/f.md

# E. Empty folder is kept (Phase 4)
mkdir /tmp/macmount-m/empty; sleep 4; afs ls /empty          # .keep
afs unmount; afs mount /tmp/macmount-m; ls -d /tmp/macmount-m/empty
rmdir /tmp/macmount-m/empty && afs ls /                      # no "empty"

# F. kill -9 (Phase 4): the upload must fail first, so that bytes are unsaved
afs daemon stop
echo "unsaved" > /tmp/macmount-m/k.md            # reports an I/O error: the bytes stay in the spool
kill -9 "$(mountpid)"
env -u S3_ENDPOINT -u S3_BUCKET -u S3_ACCESS_KEY_ID -u S3_SECRET_ACCESS_KEY bun run packages/cli/src/index.ts -- daemon start
afs unmount; afs mount /tmp/macmount-m; sleep 3; afs cat /k.md   # "unsaved"

# G. Two mounts (Phase 4)
afs --drive <driveId2> mount /tmp/macmount-m2 && afs mount status   # two mounts listed
afs open --print /tmp/macmount-m2/x.md                              # URL with <driveId2>
afs unmount /tmp/macmount-m2

# H. Finder look (Phase 5)
/sbin/mount | grep macmount-m                    # source is agent-fs.localhost:/
ls -la /tmp/macmount-m/.VolumeIcon.icns && afs ls / | grep -c VolumeIcon   # present on the mount, 0 on the drive
open /tmp/macmount-m                             # Taras checks the sidebar row name and the logo

# Cleanup
afs unmount; afs daemon stop; rm -rf /tmp/macmount-*
```

Then steps 3 to 8 of `TEST-ON-MAC.md` once against the hosted server (`agent-fs-taras`), in a test folder that is deleted at the end.
