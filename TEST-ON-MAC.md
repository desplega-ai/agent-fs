# Testing the macOS mount

`agent-fs mount` mounts one agent-fs drive as a normal folder (`~/agent-fs`) on a Mac.
The CLI runs a small NFS server on `127.0.0.1` and mounts it with the `mount_nfs` that ships with macOS.
There is no kext, no macFUSE, and no app signing.
File contents never touch local disk: reads and unsaved writes live in the CLI's memory.

Copy-paste each block into Terminal, top to bottom. About 10 minutes.

## 0. Prerequisites

- A Mac with [Bun](https://bun.sh) 1.4.0 or newer. To install it, run `curl -fsSL https://bun.sh/install | bash`, then open a new terminal tab.
- An agent-fs server and an API key for it (the one you use with the web app).

## 1. Install the CLI

```bash
bun install -g @desplega.ai/agent-fs
```

Check that the binary is on your `PATH`:

```bash
which agent-fs
agent-fs --version
```

## 2. Connect the CLI to your server

Skip if `agent-fs auth whoami` already prints your user.

```bash
agent-fs config set apiUrl https://YOUR-AGENT-FS-SERVER
agent-fs config set apiKey YOUR_API_KEY
agent-fs auth whoami
agent-fs ls /          # the drive you will see in Finder
```

The mount uses the same org and drive as `agent-fs ls`. Pick another with `agent-fs --drive <driveId> mount`.

## 3. Mount and read

```bash
agent-fs mount              # mounts at ~/agent-fs
agent-fs mount status
ls ~/agent-fs
open ~/agent-fs             # Finder window
```

In Finder: select a `.md` or `.csv` file and press Space (Quick Look), then double-click to open it in its app.

If `mount` prints `mount_nfs failed`, macOS refused a mount without root. Use this instead and tell us:

```bash
agent-fs mount --serve-only --port 20490 &
mkdir -p ~/agent-fs
sudo /sbin/mount_nfs -o vers=3,tcp,port=20490,mountport=20490,locallocks,nfc,soft,intr,timeo=600,retrans=2,actimeo=3,rsize=1048576,wsize=1048576 127.0.0.1:/ ~/agent-fs
```

## 4. Write

```bash
echo "# hello from the mac mount" > ~/agent-fs/mac-test.md
agent-fs cat /mac-test.md
printf 'a,b\n1,2\n' > ~/agent-fs/mac-test.csv
agent-fs cat /mac-test.csv
```

Then open `mac-test.md` in TextEdit (or VS Code), change a line, save, and run `agent-fs cat /mac-test.md` again.
The upload happens when the app closes the file (NFS COMMIT), or after 2 s without writes.

## 5. Agent changes show up in Finder

```bash
agent-fs write /from-agent.md --content "written by an agent"
sleep 6; ls ~/agent-fs/from-agent.md && cat ~/agent-fs/from-agent.md
```

Expect a delay of up to about 5 s (2 s server listing cache plus 3 s macOS attribute cache).

## 6. No file contents on local disk

```bash
du -sh ~/.agent-fs
cat ~/agent-fs/some-big-file.pdf > /dev/null     # any large file on the drive
du -sh ~/.agent-fs                                 # same size as before
```

`~/.agent-fs` holds only config, the mount state file and `mount.log`.

## 7. Open in the web app

```bash
agent-fs open ~/agent-fs/mac-test.md          # opens live.agent-fs.dev on that file
agent-fs open --print ~/agent-fs/mac-test.md  # prints the URL only
```

The web app must already be connected to the same server in your browser.
Set `appUrl` (`agent-fs config set appUrl https://...`) to use a different web app.

## 8. Mount at login, plus Finder right-click

```bash
agent-fs unmount
agent-fs mount --install
```

This writes `~/Library/LaunchAgents/dev.agent-fs.mount.plist` (mounts at every login) and the Quick Action `~/Library/Services/Open in agent-fs.workflow`, then starts the mount.

In Finder, right-click a file in `~/agent-fs` and pick **Quick Actions > Open in agent-fs** (on some macOS versions it is under **Services**).
Not listed? Open System Settings > Privacy & Security > Extensions > Finder, and turn on **Open in agent-fs**.

Check the login mount without logging out:

```bash
launchctl kickstart -k gui/$(id -u)/dev.agent-fs.mount
sleep 3; agent-fs mount status
```

## 9. Clean up

```bash
agent-fs mount --uninstall          # removes the LaunchAgent and Quick Action, unmounts
bun remove -g @desplega.ai/agent-fs # optional: remove the CLI
```

## When something breaks

- Logs: `tail -50 ~/.agent-fs/mount.log`
- A dead mount (the server was killed: Finder shows an empty folder, then error 100060): `agent-fs mount status` reports it. Run `agent-fs unmount`, then `agent-fs mount`. With `--install`, launchd remounts it within about 30 s.
- Run attached to see every error: `agent-fs mount --foreground` (Ctrl-C unmounts).

## Known limits

- A file is downloaded whole, once, and held in memory, because the server has no range reads yet. The read cache is 256 MB; a larger file stays in memory until another file is downloaded or saved. Large files (multi-GB video) are slow and use that much RAM.
- Unsaved writes are held in RAM. If the CLI is killed with `kill -9` before an upload, those bytes are lost. A clean `agent-fs unmount` uploads first.
- The mount remembers, for each file, the version that the Mac last read or wrote. If an agent changed the file after that, a save from the Mac does not replace the agent version. The mount saves your edit as a conflict copy in the same folder: `<name> (conflict YYYY-MM-DD HHMMSS)<ext>`, where `<name>` is the file name without its extension and the time is local. If that name exists, the mount adds ` 2`, then ` 3`, before the extension. The mount writes one line per conflict copy to `~/.agent-fs/mount.log`.
- An app that keeps the file open goes on writing into its conflict copy: more chunks and later saves through the same open file update the copy, not the agent file.
- A file that an agent deleted follows the same rule. The next save or create of that name from the Mac goes to a conflict copy, and the file stays deleted. The one after that makes a new file.
- A rename onto a file that an agent changed or deleted since the Mac last read it does not replace that file. The renamed file gets a conflict copy name. The same holds for a file that an agent created at a name that the Mac saw as free.
- One gap of the conflict rule: NFSv3 does not tell the server which app reads a file. When any app, such as Quick Look, reads a file after an agent edit, the mount treats that version as seen. A later save from an editor that still shows the older text then replaces the agent edit, with no conflict copy.
- A second gap: the mount knows only the reads of the mount process that runs now. After a remount, or for a file that the Mac never opened, a save replaces the current drive version.
- After "Save Anyway" in a document app, a `<name>.sb-...` file can stay visible in the folder until the unmount. It is in memory only, not on the drive.
- If a document app stops in the middle of a save, the file can stay hidden on the Mac until the unmount. The drive still holds it.
- After an agent deletes a file that the Mac opened, the next access from the Mac fails once with "Stale NFS file handle". After that the name works again, under the rule for a deleted file above.
- Deleting a file (`rm`, Finder) makes no version check: it also deletes a file that an agent changed. The version history on the drive keeps it.
- Renaming or moving a file that an agent changed since the Mac last read it fails with an I/O error. Open the file (or `cat` it), then rename again. The reason is in `~/.agent-fs/mount.log`.
- Renaming a folder that already exists on the drive fails. Renaming files works, and so does renaming a new empty folder.
- An empty folder created in Finder exists only until the mount stops. It becomes real once a file is saved in it. A folder on the drive goes away about 2 s after its last file is removed.
- Finder's `.DS_Store` and `._*` files stay in memory and are never uploaded.
- Trash is disabled on the mount, so Finder offers "Delete Immediately", and the delete goes straight to the drive.
- One drive per mount. Symlinks and hard links are not supported.

## What was tested where

Tested on Linux (no root, so no kernel mount): the NFS server end to end with the independent libnfs client (`nfs-ls`, `nfs-cat`, `nfs-cp`, `nfs-stat`) against a real agent-fs daemon. That covers listing 300 files, reading md and csv, writing new files, a 3 MB binary round trip, and unicode, `#` and space file names.

Tested on a Mac (macOS 26.6, Apple Silicon, Bun 1.4.4), against a hosted server and a local daemon:

- `mount_nfs` without sudo, with the mount options above.
- From the shell: read, write, overwrite, append, truncate, rename, delete, `mkdir`, `rm -rf`, `cp`, `ditto`, extended attributes, an atomic save (temp file, then rename), and names with a space and `#`.
- A folder with 1,200 entries, and a drive root that holds an entry named `.`.
- A 30 MB binary round trip. One sequential read downloads the file once.
- Agent-side create, overwrite and delete show up on the mount within seconds.
- Finder: browsing, copying a file in, Get Info, and saving from an editor.
- `--install`: the LaunchAgent mounts, launchd remounts after `kill -9` of the server, a clean `agent-fs unmount` is not restarted, and `--uninstall` removes the LaunchAgent and the Quick Action.

Not tested yet:

- A real logout and login with the LaunchAgent installed.
- The Quick Action in the Finder menu.
- A file larger than the 256 MB read cache on a real mount (covered by a unit test only).
- Spotlight on the mount.
