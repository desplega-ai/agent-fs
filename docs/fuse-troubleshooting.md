# agent-fs FUSE Troubleshooting

Find your error message from the Linux mount, what it means, and what to type. For a Mac, see [If the mount fails](./mounting/macos.md#if-the-mount-fails).

## See why the mount did not start

`agent-fs mount` can stop with one of these messages:

| Message | What to do |
|---|---|
| `Mountpoint does not exist` | Make the folder: `mkdir -p /mnt/agent-fs` |
| `Mountpoint is not empty` | Mount at an empty folder |
| `A mount is already running` | One mount shows all your drives. To use another folder, run `agent-fs umount <path>` first. If the folder in the message is empty, nothing is mounted, for example after a restart. Then run `rm ~/.agent-fs/mount.pid`, and mount again. Do not run `umount`: it can stop another program that has the same process ID |
| `Daemon socket not found` | Run `EMBEDDING_PROVIDER=local agent-fs daemon start`. If your server uses OpenAI or another provider, leave out `EMBEDDING_PROVIDER=local`. If the server is in a container or on another machine, [use `--remote`](./fuse-mount.md#mount-from-a-remote-server) |
| `--remote requires both an API URL and an API key` | Set `AGENT_FS_API_URL` and `AGENT_FS_API_KEY` |
| `FUSE helper not found` | [Install the helper](#agent-fs-fuse-command-not-found) |

`Mount started` does not mean that the mount works. If it stopped at once, start it in the foreground, with `--remote` if you use it. This prints the reason, which is not in the log:

```bash
agent-fs mount status
# Mount is not running
agent-fs mount /mnt/agent-fs --foreground
```

| Reason | What to do |
|---|---|
| `mount failed: Operation not permitted` | [Give the container more rights](#fusermount-mount-failed-operation-not-permitted) |
| `fuse device not found` | There is no `/dev/fuse`. In a container, add `--device /dev/fuse`. On a machine, run `sudo modprobe fuse` |
| `failed to open /dev/fuse: Permission denied` | `sudo chmod 666 /dev/fuse` |
| `No such file or directory (os error 2)` | `fusermount3` is missing: `sudo apt-get install -y fuse3` |
| `option allow_other only allowed if 'user_allow_other' is set` | `echo user_allow_other \| sudo tee -a /etc/fuse.conf` |
| `user has no write access to mountpoint` | Mount at a folder that you own |
| `failed to open /etc/mtab` | `sudo ln -sf /proc/mounts /etc/mtab` |
| `remote mode requires both --api-url and --api-key` | Only one of the two `AGENT_FS_API_...` variables is set. Set both, or none |

## `Input/output error` (`EIO`)

This message has several causes. Check them in this order:

1. **The server does not answer.** Then every file fails, and `agent-fs org list` prints `Cannot connect`. Start your own server with `EMBEDDING_PROVIDER=local agent-fs daemon start`. If your server uses OpenAI or another provider, leave out `EMBEDDING_PROVIDER=local`. You do not need to mount again.
2. **With `--remote`, the key was already wrong when you mounted.** Then `agent-fs org list` prints `Invalid API key`. Set the right key, unmount, and mount again.
3. **Someone else saved the file first.** Then only this save fails. Their version stays, and [your text is kept](#get-back-a-file-that-was-not-saved).
4. **The file is too large, or the network too slow.** See the [limits for large files](./fuse-mount.md#what-you-can-and-cant-do).
5. **Something else.** For your own server, read `tail -20 ~/.agent-fs/agent-fs.log`.

## Get back a file that was not saved

When a save fails, the mount keeps the content on your machine for at least 30 days:

```bash
ls -t ~/.agent-fs/unsaved/ | head -3
# 1798245070-7-announcement.md

grep 'save failed' ~/.agent-fs/mount.log | tail -1
```

The log line has the drive and the full path. Compare the copy with the file that is on the drive now:

```bash
diff ~/.agent-fs/unsaved/1798245070-7-announcement.md \
  /mnt/agent-fs/current/launch/announcement.md
```

Add what is missing to the file on the drive, and delete the copy. `agent-fs log /launch/announcement.md` shows who changed the file in between.

## `Permission denied`

- **On a save, a delete or a rename:** you are a viewer on this drive. Ask an admin for the [editor role](./concepts.md#roles-viewer-editor-and-admin).
- **On every folder:** the server refuses your key. With `--remote`, the mount keeps the key that it started with. If that key was reset or revoked, save the new key with `agent-fs config set apiKey` or in `AGENT_FS_API_KEY`, unmount, and mount again. Without `--remote`, correct `auth.apiKey` in `~/.agent-fs/config.json`. Then you do not need to mount again.
- **As another user of this machine:** only the user who mounted, and root, can open the folder. Mount with `--allow-other` to let others read it.
- **For a script on the mount:** run it with `bash script.sh`.

## Other messages

| Message | Meaning |
|---|---|
| `Resource temporarily unavailable` | The storage of the server did not answer in time. Try again in a few seconds. After a failed save, read the file first: your change [can still arrive late](./errors-and-limits.md#after-storage_unavailable-or-a-timeout) |
| `File too large` | With `--remote`, the file is over the upload limit of the server. Without it, the drive is full |
| `No such file or directory`, soon after `mkdir` | An empty folder is not stored. Make the folder again, and put a file in it at once |
| `Invalid argument` from `rmdir` | The folder is not empty |

## The mount hangs

- **With `--remote`:** the server or the network does not answer. Each request can block the mount for up to 90 seconds, and then gives `Input/output error`.
- **Without `--remote`:** a program opened a file over 64 MiB. The last line of `~/.agent-fs/mount.log` has `implausible frame length`. This mount does not recover.

In the second case, stop the mount process. Its process ID is the first line of `~/.agent-fs/mount.pid`. Do not run `agent-fs mount status` here: it looks into the folder, so it hangs too. Then mount over HTTP, which also works for your own server:

```bash
kill -9 $(head -1 ~/.agent-fs/mount.pid)

# Only if a file was open: the next mount deletes this folder
cp -r ~/.agent-fs/mount ~/agent-fs-open-files

agent-fs umount /mnt/agent-fs
agent-fs mount /mnt/agent-fs --api-url http://127.0.0.1:7433
```

The copy has the content of the files that were open, without their names.

## `fusermount: mount failed: Operation not permitted`

The container or sandbox does not let you mount. Docker needs three more options:

```bash
docker run --cap-add SYS_ADMIN --device /dev/fuse \
  --security-opt apparmor=unconfined ...
```

[Containers and sandboxes](./fuse-compat.md) has the settings for other platforms.

## `Transport endpoint is not connected`

The program behind the mount crashed or was killed. A restart of the server does not help: unmount, then mount again.

```bash
# Only if a file was open: the next mount deletes this folder
cp -r ~/.agent-fs/mount ~/agent-fs-open-files

agent-fs umount /mnt/agent-fs
agent-fs mount /mnt/agent-fs
```

The copy has the content of the files that were open, without their names. If the error stays, a program can still use the folder. Run `fusermount3 -uz /mnt/agent-fs`, and mount again.

## `agent-fs-fuse: command not found`

`agent-fs mount` does not look for this program on your `PATH`. It comes in its own npm package, for Linux on x64 and arm64. If the package is missing, you get `FUSE helper not found.`

Install the CLI again, and look for the package:

```bash
uname -sm
# Linux x86_64
bun add -g @desplega.ai/agent-fs
ls ~/.bun/install/global/node_modules/@desplega.ai/
# agent-fs  agent-fs-fuse-linux-x64
```

If it is not there, your installer skipped optional dependencies.

To use a helper in another place, set `AGENT_FS_FUSE_BIN` to its full path. It must be from the same release as the CLI, or you get `Refusing to spawn helper: binary hash mismatch`.

## Mount succeeds but `ls /mnt/agent-fs/` is empty

Nothing is mounted there: a mount always shows at least `current`. [See why it did not start](#see-why-the-mount-did-not-start).

If you see only `current`, your account has no drive. Check it with `agent-fs drive list`.

## `EROFS: Read-only file system` when creating a directory at the mount root

The top folder shows only your drives. Work inside a drive, such as `current`, or [make a drive](./concepts.md#drives):

```bash
agent-fs --org lumen drive create launch
```

With `--remote`, mount again to see it.

## `Function not implemented` from `flock` or `fcntl`

File locks work only between programs on this machine. They do not stop the CLI, an MCP client or another machine. To be safe from those, [name the version that you read](./versions.md#stop-two-writers-from-overwriting-each-other):

```bash
agent-fs write /config.json --file config.json --expected-version 3
```

You get this message when a program makes a named pipe or a socket on the mount. Put those in `/tmp`.

## Mount works, but `mv` across drives fails

Two drives are like two disks. The shell command copies the file and then deletes the original, so the history stays in the old drive. A program that can only rename gets `Invalid cross-device link`.

## Performance: large directory listings are slow

- The mount keeps the list of a folder for 15 seconds. A file from someone else can take that long to show up, but you can open it by name at once.
- Each open downloads the whole file, one at a time. So `grep -r` on a large drive takes long, and other programs wait.

Search on the server instead:

```bash
agent-fs grep "Team plan" /launch/
# /launch/announcement.md:1: Lumen now has a Team plan.
```

## Reporting bugs

[Open an issue](https://github.com/desplega-ai/agent-fs/issues) with:

1. The command and the full message
2. `agent-fs --version`, `uname -a` and `cat /etc/os-release`
3. The container platform and its settings, such as your `docker run` line without keys
4. `tail -50 ~/.agent-fs/mount.log`. It has names of your drives and files, so remove what is private

## See also

- [Mount on Linux](./fuse-mount.md)
- [Containers and sandboxes](./fuse-compat.md)
