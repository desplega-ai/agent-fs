# Mount on macOS (preview)

Open one drive as a folder in Finder, and work on its files with your own apps, your shell or a coding agent. The CLI runs a small NFS server on your Mac, so the mount needs no kernel extension and no `sudo`.

This is a preview, tested on Apple Silicon with macOS 26 and 27. Read the [known limits](#known-limits) before you rely on it.

## Before you start

[Connect the CLI to your server](../getting-started.md). Then check which drive the mount will show:

```bash
agent-fs drive current
```

```text
org:    7bbe9288
drive:  300d1856  default
source: server default
```

To save files, you need the [editor role](../concepts.md#roles-viewer-editor-and-admin) on this drive. The mount uses the server and the key of the CLI, so the history shows you as the author of each save. As a viewer, your saves never reach the server. The options `--remote`, `--api-url` and `--api-key` are for the [Linux mount](../fuse-mount.md) and do nothing here.

> [!WARNING]
> Do not mount on a Mac that other people use. While the drive is mounted, other users of the Mac can read and change it with your access. The local NFS port asks for no key.

## Mount a drive in Finder

```bash
agent-fs mount
```

```text
Mounted drive 300d1856 at /Users/maya/agent-fs (PID 4312)
Logs: /Users/maya/.agent-fs/mount.log
Unmount with: agent-fs unmount
```

Open the folder in Finder, or use it from a terminal:

```bash
open ~/agent-fs
echo "Can I get a refund? Yes, within 30 days." >> ~/agent-fs/faq.md
```

To use another folder, name a new or empty one: `agent-fs mount ~/lumen`.

See what is mounted:

```bash
agent-fs mount status
```

```text
NFS mount PID: 4312
Mountpoint: /Users/maya/agent-fs
Drive: 300d1856 (org 7bbe9288)
```

Unmount when you are done:

```bash
agent-fs unmount
```

```text
Unmounted /Users/maya/agent-fs
```

`unmount` first uploads what is not on the server yet, for up to 30 seconds. After that, the rest is lost, and `~/.agent-fs/mount.log` names those files after `not uploaded`.

## When a save reaches the server

The mount uploads a file when the app closes it, or after 2 seconds without a new write. Each save that changes the content is a new version:

```bash
agent-fs log /faq.md
```

```text
v1  2026-12-25 23:17:59Z  d2062a39  [write]
  Saved from agent-fs mount
```

When someone else changes a file, the folder shows it within about 5 seconds.

> [!WARNING]
> Until the upload, your change is only in memory. The folder shows your change even if the upload failed. The mount tries again every 10 seconds. Before you unmount or restart the Mac, run `tail ~/.agent-fs/mount.log` and look for `failed`.

## Conflict copies

Say you open `announcement.md`, and an agent edits it before you save. The agent's version stays. Your text goes into a new file next to it, a conflict copy:

```bash
agent-fs ls /launch/
```

```text
NAME                                          TYPE   SIZE  MODIFIED
announcement (conflict 2026-12-26 001759).md  file  102 B  2026-12-25 23:17:59Z
announcement.md                               file   98 B  2026-12-25 23:17:59Z
```

The name has the local date and time of the save. To merge the two files:

1. Close the original in your editor, and open it again. Until you do, your saves go to conflict copies.
2. Add your changes from the copy, and save.
3. Delete the copy.

You also get a copy if an agent deleted a file that you had open. The file stays deleted, and your next save creates it again.

List every conflict copy on the drive:

```bash
agent-fs glob '**/*(conflict *'
```

> [!WARNING]
> In two cases you get no copy, and your save replaces the other change:
>
> - The mount has not read or saved the file since it started. For example, a script writes over it, or your editor was open before a restart.
> - Another app, such as Quick Look, already read the new version, but your editor still shows the old text.
>
> Get the other change back from the [version history](../versions.md#go-back-to-an-earlier-version), if your [storage keeps old content](../versions.md#which-storage-keeps-old-content).

## Mount at login

```bash
agent-fs mount --install
```

```text
Installed LaunchAgent /Users/maya/Library/LaunchAgents/dev.agent-fs.mount.plist (mounts /Users/maya/agent-fs at login)
Installed Finder Quick Action "Open in agent-fs" (right-click a file > Quick Actions)
Mounted drive 300d1856 at /Users/maya/agent-fs
```

This mounts the drive now and at each login. If a drive is already mounted, the command unmounts it first. If the mount process crashes, macOS starts it again within about 30 seconds.

- The login mount keeps this drive and this folder. Run the command again after you change the drive or the server.
- It does not start your server. If the server runs on this Mac, run `EMBEDDING_PROVIDER=local agent-fs daemon start` after each restart of the Mac, as in [Getting started](../getting-started.md#option-a-run-your-own-server). If your server uses OpenAI or another provider, leave out `EMBEDDING_PROVIDER=local`.
- `agent-fs unmount` stops the mount until your next login.
- `agent-fs mount --uninstall` unmounts, and removes the login mount and the Finder action.

## Open a file from Finder in the web app

`--install` also adds an action to Finder. Right-click a file in the folder, then choose **Quick Actions** and **Open in agent-fs**. The file opens in the [web app](../web-app.md), with its history and comments. Connect the web app to the same server first.

The same from a terminal, while the drive is mounted:

```bash
agent-fs open ~/agent-fs/faq.md
```

## Known limits

| Topic | Limit |
|---|---|
| Offline work | None. Files open only while your Mac can reach the server |
| Large files | The mount downloads each file whole, into memory. A download or upload that takes over 60 seconds fails. So does a save over 100 MB (the server's default limit). With S3 storage, upload large files with `agent-fs write <path> --file <local-file>` |
| Folders | You can rename or move only a new folder with nothing saved in it. The server does not see an empty folder, and it is gone after you unmount |
| Renames | If someone else changed a file since your Mac last read or saved it, the rename fails. Open the file, then rename it |
| Deletes | There is no Trash. A delete goes to the server at once, also if someone else changed the file. You can [restore it](../versions.md#restore-a-deleted-file) if your storage keeps old content |
| Links and permissions | Symbolic links and hard links do not work. `chmod` changes nothing |
| Finder tags | Tags and other extended attributes stay in memory, in `._` files. They are gone after you unmount |
| Spotlight | The mount tells Spotlight to skip the folder. Use [agent-fs search](../search.md) |

## Mount a second drive

The CLI runs one mount at a time. To change the drive, unmount first:

```bash
agent-fs unmount
agent-fs --drive launch mount
```

To use two drives at once, give the second one its own config folder and its own mount folder:

```bash
mkdir -p ~/.agent-fs-launch
cp ~/.agent-fs/config.json ~/.agent-fs-launch/
AGENT_FS_HOME=~/.agent-fs-launch agent-fs --drive launch mount ~/launch
```

Put the same variable before each later command for that drive, such as `AGENT_FS_HOME=~/.agent-fs-launch agent-fs unmount`. Only one drive can mount at login. A second `--install` replaces the first, and `--uninstall` removes it from either config folder.

## If the mount fails

When `agent-fs mount` prints `Mount failed`, the reason is in the log lines below it.

| Message | What to do |
|---|---|
| `agent-fs is already mounted` | Run `agent-fs unmount` first. But if `mount -t nfs` does not show the folder in the message, nothing is mounted, for example after a crash of the Mac. Then run `rm ~/.agent-fs/nfs-mount.json`, and mount again. Do not run `unmount`: it can stop another program that has the same process ID |
| `Mountpoint is not empty` | Name a new or empty folder |
| `mount_nfs failed` | macOS refused the mount. The message has two commands: one starts the NFS server, and one mounts it with `sudo` |
| `Dead mount` in `mount status` | The mount process was killed or crashed, and Finder can show an empty folder. Run `agent-fs unmount`, then `agent-fs mount` |
| `Stale NFS file handle` | Someone else deleted a file that your Mac had open. The error shows once: try again |
