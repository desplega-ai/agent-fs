# agent-fs FUSE Mount

Use all your drives as folders on Linux, with your shell, your editor or a coding agent. When a program closes a file, the mount saves it as a new version.

On a Mac, see [macOS](./mounting/macos.md). In a container or a sandbox, first check [if a mount works there](./fuse-compat.md).

## Quickstart

You need Linux on x64 or arm64, [Bun](https://bun.sh), and [your own server](./getting-started.md#option-a-run-your-own-server) running on this machine. For any other server, see [the next section](#mount-from-a-remote-server).

```bash
# As root. Another user: read the note below first
apt-get install -y fuse3
bun add -g @desplega.ai/agent-fs

mkdir -p /mnt/agent-fs
agent-fs mount /mnt/agent-fs
```

```text
Mount started (PID: 4312, subpackage, socket: ...)
Mountpoint: /mnt/agent-fs
Logs: /root/.agent-fs/mount.log
```

> [!NOTE]
> If you are not root, install `fuse3` with `sudo`, and run `echo user_allow_other | sudo tee -a /etc/fuse.conf` once. Then mount at an empty folder that you own, such as `~/agent-fs`.

`Mount started` appears even if the mount then fails. Wait a second, and look into the folder:

```bash
ls /mnt/agent-fs
# current  default
```

If it is empty, [find out why](./fuse-troubleshooting.md#see-why-the-mount-did-not-start). If not, work in `current`, your default drive:

```bash
echo "Ship the Team plan in January." > /mnt/agent-fs/current/plan.md
grep -r "Team plan" /mnt/agent-fs/current/
# /mnt/agent-fs/current/plan.md:Ship the Team plan in January.
mv /mnt/agent-fs/current/plan.md /mnt/agent-fs/current/team-plan.md
```

Unmount when you are done:

```bash
agent-fs umount /mnt/agent-fs
```

A restart of the machine also ends the mount. If `agent-fs mount` then says `A mount is already running`, delete `~/.agent-fs/mount.pid`, and mount again. Do not run `agent-fs umount`: it can stop another program that has the same process ID. You can also [mount at boot](./mounting/hetzner.md#auto-mount-on-boot-systemd).

## Mount from a remote server

You need the address of the server and [your API key](./getting-started.md#option-b-connect-to-a-server-that-exists):

```bash
export AGENT_FS_API_URL=https://agent-fs.example.com
export AGENT_FS_API_KEY=YOUR_API_KEY
agent-fs mount /mnt/agent-fs --remote
```

- If you saved both with `agent-fs config set`, leave out the `export` lines.
- Use `--remote` also for a server in a container on this machine.
- Before you mount a local server again, unset both variables. Otherwise the mount uses the remote server, also without `--remote`.

## Mount layout

```text
/mnt/agent-fs/
  current -> ./default      your default drive
  default/                  one folder for each drive
    launch/
      announcement.md
  interviews/
    acme.md
```

- You see each drive that you can open, from all your orgs.
- `current` is the drive `default` of your personal org. `agent-fs drive switch` does not change it.
- If two drives have the same name, both get a longer one, such as `default-9a19a1c7`. With `--remote`, your default drive keeps its name, and each other one becomes `default@<drive id>`.
- So a name can change when you join an org. In scripts, use `current`.
- You cannot make files or folders at the top. `agent-fs drive create` makes a [drive](./concepts.md#drives). With `--remote`, mount again to see it.

## Open-to-close consistency

Programs work on a copy of the file. The server gets it at the close:

| When a program | The mount |
|---|---|
| opens a file | downloads the newest version |
| writes | changes only the copy. `fsync` reports success, but saves nothing |
| closes the file | uploads the copy as one new version, or nothing if the content is the same |
| closes it, but the save fails | returns an error, and keeps the copy in `~/.agent-fs/unsaved/` |

A script that logs to one open file makes one version, when it ends. With `>>` inside a loop, each line is a version.

> [!WARNING]
> The shell does not tell you when a save of `echo` or `printf` fails. `echo done > status.md` still returns 0, and the text is only in `~/.agent-fs/unsaved/`. When a script must know, use `agent-fs write`.

### If someone else saves the same file

If another writer saves between your open and your close, their version stays. Your program gets `Input/output error`, and you can [get your text back](./fuse-troubleshooting.md#get-back-a-file-that-was-not-saved).

> [!WARNING]
> In three cases there is no check, and the last save replaces the other one:
>
> - Two programs make the same new file.
> - An editor reads a file, closes it, and opens it again to save. The mount checks only from the second open on.
> - A program writes a second file and renames it over the first, such as `sed -i`.
>
> [Go back to the earlier version](./versions.md#go-back-to-an-earlier-version), if your [storage keeps old content](./versions.md#which-storage-keeps-old-content).

For files that others change too, use `agent-fs edit`, or [name the version that you read](./versions.md#stop-two-writers-from-overwriting-each-other).

## What you can and can't do

| What | Works? | Good to know |
|---|---|---|
| Read, list, search: `cat plan.md`, `ls -l`, `grep -r` | Yes | Each open downloads the whole file. `agent-fs grep` searches on the server instead |
| Write, append, copy: `>`, `>>`, `tee` | Yes | One version for each close |
| Rename or move a file | Yes | The [history stays at the old path](./versions.md#what-a-move-does-to-the-history) |
| Rename or move a folder with files | No | `No such file or directory`. Move the files instead |
| Delete a file | Yes | You can [restore it](./versions.md#restore-a-deleted-file), if your storage keeps old content |
| Make a folder with `mkdir` | In part | An empty folder is not stored. It is gone after about a second |
| Run a script from the mount | No | Files are never executable. Use `bash script.sh` |
| Permissions, links, extended attributes | No | `chmod` and `chown` change nothing. `ln` fails |
| File locks: `flock`, `fcntl` | In part | Only programs on this machine see them |
| `tail -f` on a file that others write | No | A program sees the content from when it opened the file |

Large files have limits:

- **Without `--remote`:** a save over 32 MiB can fail, and over 64 MiB it always fails. Do not open a file over 64 MiB: [the mount can hang](./fuse-troubleshooting.md#the-mount-hangs).
- **With `--remote`:** each download or upload must finish in 30 seconds. A save can have 100 MiB, unless the server has another limit.

For larger files, use `agent-fs download` and `agent-fs write <path> --file <local-file>`. If the server keeps its files on local disk, `write --file` also fails over 100 MiB, with `Unexpected response from daemon (413): empty`. Then set a higher [`AGENT_FS_MAX_UPLOAD_BYTES`](./errors-and-limits.md#file-size-limits) on the server, and restart it.

### Write permissions

To save, rename or delete, you need the [editor role](./concepts.md#roles-viewer-editor-and-admin) on the drive. A viewer can still open a file and write to it, but closing it fails with `Permission denied`.

On this machine, only you and root can open the folder. With `--allow-other`, other users can read it, but not change it.

## Feedback surfaces

After an error, look here, and in [Mount problems](./fuse-troubleshooting.md):

| Where | What you find |
|---|---|
| `agent-fs mount status` | The process ID and the folder, or `Mount is not running` |
| `~/.agent-fs/unsaved/` | The content of each failed save. A new mount deletes copies older than 30 days |
| `~/.agent-fs/mount.log` | A line `save failed` for each of them, with the drive, the path and the name of the copy |
| `~/.agent-fs/agent-fs.log` | The log of your own server, with a line `conflict` for each save that came too late |

## Architecture

```text
program -> Linux (FUSE) -> agent-fs-fuse -> server -> storage
```

- `agent-fs mount` checks and starts `agent-fs-fuse`, a small program that comes with the CLI on Linux.
- It talks to your server over the socket `~/.agent-fs/agent-fs.sock`, or over HTTP with `--remote`.
- It does one thing at a time. During a large download, other programs wait.
- It keeps the list of a folder for 15 seconds, so a new file from someone else can show up late.
- If the server stops, the mount stays. Files fail with `Input/output error` until the server is back.

## See also

- [Containers and sandboxes](./fuse-compat.md)
- [Mount problems](./fuse-troubleshooting.md)
- [Versions and conflicts](./versions.md)
