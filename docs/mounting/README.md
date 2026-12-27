# Mounting agent-fs

Use your drives as folders, so that your shell, your editor and your coding agent can open the files directly. First [install the CLI and connect it to a server](../getting-started.md). Then mount:

```bash
# On a Mac: one drive, in ~/agent-fs
agent-fs mount

# On Linux: all your drives, in an empty folder that you name
mkdir -p ~/drives
agent-fs mount ~/drives
```

**On a Mac, continue with [Mount on macOS](./macos.md).** The mount works in another way there, and the rest of this page is about Linux. In short:

| | macOS (preview) | Linux |
|---|---|---|
| You get | One drive | All your drives, one folder each |
| It uses | A small NFS server that the CLI runs on your Mac | FUSE, which lets a program show its files as a folder |
| You need | Only the CLI | [The package `fuse3` and some settings](#prerequisites-common-to-all-environments) |
| If someone else saves the file first | Your text goes into a [conflict copy](./macos.md#conflict-copies) | The save fails, and [your text is kept](../fuse-troubleshooting.md#get-back-a-file-that-was-not-saved) |
| After a restart | [Mount at login](./macos.md#mount-at-login) | [Mount at boot](./hetzner.md#auto-mount-on-boot-systemd) |

## Per-environment guides

| Where you mount | Guide | Tested |
|---|---|---|
| Mac | [Mount on macOS](./macos.md) | macOS 26 and 27, on Apple Silicon |
| Linux machine | [Linux](../fuse-mount.md) | Ubuntu 24.04 |
| Docker, Kubernetes and other containers | [Containers and sandboxes](../fuse-compat.md) | Docker, on each change to agent-fs |
| Linux server, with a mount at boot | [Hetzner](./hetzner.md) | The mount, in May 2026. Not the start at boot |
| Sprite | [Sprite](./sprite.md) | In May 2026 |
| E2B | [E2B](./e2b.md) | No |

If your sandbox does not allow a mount, use the CLI or the [HTTP API](../api-reference.md). They reach the same files.

## Topologies

On Linux, the mount uses an agent-fs server on the same machine, or one somewhere else:

| | Server on this machine | Server somewhere else |
|---|---|---|
| Command | `agent-fs mount <folder>` | `agent-fs mount <folder> --remote` |
| Do first | `EMBEDDING_PROVIDER=local agent-fs daemon start`, or only `agent-fs daemon start` if your server uses OpenAI or another provider | [Save the address and your key](#auth-remote-mode) |
| Connection | The socket `~/.agent-fs/agent-fs.sock` | HTTP or HTTPS |
| A new drive | Shows up by itself | Shows up when you mount again |
| Good for | Your own machine | Sandboxes, containers and CI jobs |

Use `--remote` also for a server in a container on this machine.

In both cases, the server keeps the files on local disk or in S3 storage. The mount never talks to the storage, so a sandbox needs no S3 keys.

## Prerequisites (common to all environments)

This list is for Linux. A Mac needs none of it.

| You need | Why | Check |
|---|---|---|
| Linux on x86_64 or arm64 | The mount helper exists only for these two | `uname -sm` |
| The package `fuse3` | The helper mounts with its program `fusermount3` | `command -v fusermount3` |
| `/dev/fuse`, which your user can read and write | Each FUSE mount goes through this device | `ls -l /dev/fuse` |
| `user_allow_other` in `/etc/fuse.conf`, if you are not root | `fusermount3` refuses the mount without it | `grep '^user_allow_other' /etc/fuse.conf` |
| `/etc/mtab`, if you are not root | `fusermount3` reads it when you unmount | `ls -l /etc/mtab` |

In a container, the platform must also allow mounts. [Containers and sandboxes](../fuse-compat.md) has the settings.

## Mount command

```bash
agent-fs mount ~/drives
agent-fs mount status
agent-fs umount ~/drives
```

The folder must exist and be empty. You can have one mount at a time. It shows your drives, and `current`, a link to your default drive.

These options are for Linux:

| Option | What it does |
|---|---|
| `--remote` | Uses the [saved address and key](#auth-remote-mode), not the server on this machine |
| `--api-url <url>` | Uses this address, and turns on `--remote` |
| `--allow-other` | Lets other users of the machine read the files. They cannot change them |
| `--foreground` | Keeps the command running until you unmount. If the mount fails, it prints the reason |

## Auth (remote mode)

Save the address of the server and your key once. `drive list` then shows the drives that the mount will have:

```bash
agent-fs config set apiUrl https://agent-fs.example.com
agent-fs config set apiKey YOUR_API_KEY
agent-fs drive list
```

```text
...
researcher [admin]  (personal)
  b7f86adc  default  (default)
```

- In a sandbox or a CI job, set `AGENT_FS_API_URL` and `AGENT_FS_API_KEY` instead. They win over the saved values.
- Keep `--remote` in the command. Without it, the CLI asks for a server on this machine. If one runs, the mount still uses the address in the variables.
- The options `--api-url` and `--api-key` win over both. `--api-key` is deprecated, and the CLI prints a warning.

## Troubleshooting (top errors observed on fresh sandboxes)

`Mount started` does not prove that the mount works. If the folder stays empty, run the same command with `--foreground` to see the reason. The most common ones are below. [Mount problems](../fuse-troubleshooting.md) has all of them, and the errors that can come later.

### `mountpoint is not a directory`

The CLI needs an empty folder that exists. If not, it prints `Mountpoint does not exist`, `Mountpoint is not a directory` or `Mountpoint is not empty`, with the path. Make a new folder:

```bash
mkdir -p ~/drives
```

### `fusermount3: command not found`

The package `fuse3` is missing. The mount itself then fails with `No such file or directory (os error 2)`.

```bash
# Debian and Ubuntu
sudo apt-get install -y fuse3

# Alpine
sudo apk add fuse3

# Fedora and RHEL
sudo dnf install -y fuse3
```

### `fuse: device not found` or `/dev/fuse: Permission denied`

These are two different problems:

- `fuse device not found`: there is no `/dev/fuse`. In a container, [add the device](../fuse-compat.md). On a machine, run `sudo modprobe fuse`.
- `failed to open /dev/fuse: Permission denied`: your user cannot use the device. This command opens it to all users, until the next restart:

```bash
sudo chmod 666 /dev/fuse
```

### `option allow_other only allowed if 'user_allow_other' is set in /etc/fuse.conf`

A user who is not root needs this setting for every mount, also without `--allow-other`:

```bash
echo user_allow_other | sudo tee -a /etc/fuse.conf
```

It does not show your files to others. Without `--allow-other`, only you and root can open the folder.

### `fusermount3: failed to update /etc/mtab`

Some small images have no `/etc/mtab`. Then you see `failed to open /etc/mtab`, and only root can unmount. Add a link:

```bash
sudo ln -sf /proc/mounts /etc/mtab
```

## See also

- [Linux](../fuse-mount.md): folder names, and when a save reaches the server
- [Containers and sandboxes](../fuse-compat.md): where a mount works
- [Mount problems](../fuse-troubleshooting.md): error messages and what to do
- [Versions and conflicts](../versions.md): go back to an earlier version
