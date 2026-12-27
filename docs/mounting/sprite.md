# Mounting agent-fs on Sprite

Use your drives as folders in a [Sprite](https://docs.fly.io/sprites), a Linux sandbox from Fly.io that keeps its files. You need the address and the API key of an agent-fs server that the Sprite can reach.

> [!NOTE]
> Tested in May 2026, with agent-fs 0.7.0 in a Sprite with Ubuntu 25.10. New Sprites have a newer Ubuntu.

## Prerequisites

The base image that we tested lacks four things that a mount needs:

| What | Why |
|---|---|
| The package `fuse3` | The mount uses its program `fusermount3` |
| Rights to `/dev/fuse` | The user `sprite` cannot open this device |
| `/etc/mtab` | Without it, a user who is not root cannot unmount |
| `user_allow_other` in `/etc/fuse.conf` | A user who is not root needs it for every mount |

### One-liner idempotent script

This script adds all four. Save it as `prereqs.sh`, and run `bash prereqs.sh` in each new Sprite. You can run it again at any time.

```bash title="prereqs.sh"
set -euo pipefail

sudo apt-get update -qq
sudo apt-get install -y fuse3
sudo chmod 666 /dev/fuse
[ -e /etc/mtab ] || sudo ln -sf /proc/mounts /etc/mtab
grep -q '^user_allow_other' /etc/fuse.conf 2>/dev/null \
  || echo user_allow_other | sudo tee -a /etc/fuse.conf
echo "Ready to mount."
```

## Install + mount

agent-fs needs Bun 1.4.0 or newer. Check the Bun in your Sprite with `bun --version`. If it is older, [install Bun](https://bun.sh) first.

```bash
bun add -g @desplega.ai/agent-fs

agent-fs config set apiUrl https://agent-fs.example.com
agent-fs config set apiKey YOUR_API_KEY
agent-fs drive list

mkdir -p ~/mnt
agent-fs mount ~/mnt --remote
```

`drive list` shows the drives that the mount will have. If it prints `Invalid API key` or `Cannot connect`, correct that first.

## Verify

```bash
ls ~/mnt
echo "hello from sprite" > ~/mnt/current/sprite-test.txt
agent-fs cat /sprite-test.txt
# hello from sprite
rm ~/mnt/current/sprite-test.txt
```

- `ls ~/mnt` shows one folder for each drive, and `current`, a link to your default drive. If it shows nothing, [see why the mount did not start](../fuse-troubleshooting.md#see-why-the-mount-did-not-start).
- `agent-fs cat` reads the file from the server, so it proves that the save arrived.

## Unmount

```bash
agent-fs umount ~/mnt
```

## Known issues

- **The mount is gone after a sleep.** A Sprite in the state `warm` or `cold` [has stopped its programs](https://docs.fly.io/sprites/concepts/lifecycle), and the mount is one of them. Run `bash prereqs.sh` and `rm -f ~/.agent-fs/mount.pid`, then mount again.
- **`Mountpoint does not exist` or `Mountpoint is not empty`:** the mount needs an empty folder. Make it with `mkdir -p ~/mnt`, or name another one.
- **`Permission denied` when you save:** you are a viewer on this drive. Ask an admin for the [editor role](../concepts.md#roles-viewer-editor-and-admin).
- **`Resource temporarily unavailable`:** the storage of the agent-fs server does not answer. Try again in a few seconds.

[Mount problems](../fuse-troubleshooting.md) explains the other messages.

## See also

- [Overview](./README.md): what a mount needs, and the other guides
- [Linux](../fuse-mount.md): folder names, and when a save reaches the server
- [Mount problems](../fuse-troubleshooting.md): error messages and what to do
