# Mounting agent-fs on Hetzner Cloud VMs

Use your drives as folders on a Linux server, and mount them again at each boot. Only the commands that make and delete the server are for Hetzner. The other steps are the same on any server with Ubuntu or Debian.

> [!NOTE]
> Tested in May 2026, with agent-fs 0.7.0 on a new `cx23` server with Ubuntu 24.04. The [mount at boot](#auto-mount-on-boot-systemd) was not part of that test.

## Prerequisites

You need the address and the API key of an agent-fs server that this machine can reach. On your own computer, make the machine with the [hcloud CLI](https://github.com/hetznercloud/cli). It costs money until you [delete it](#delete-the-server).

```bash
hcloud server create \
  --name agent-fs-host \
  --image ubuntu-24.04 \
  --type cx23 \
  --ssh-key YOUR_SSH_KEY_NAME

ssh root@$(hcloud server ip agent-fs-host)
```

`hcloud ssh-key list` shows the names of your SSH keys. For an ARM machine, use `--type cax11`.

## Install + mount

Run these commands on the Hetzner machine, as root:

```bash
# The Bun installer needs unzip
apt-get update
apt-get install -y fuse3 curl unzip

curl -fsSL https://bun.sh/install | bash
export PATH="$HOME/.bun/bin:$PATH"
bun add -g @desplega.ai/agent-fs

agent-fs config set apiUrl https://agent-fs.example.com
agent-fs config set apiKey YOUR_API_KEY
agent-fs drive list

mkdir -p /mnt/agent-fs
agent-fs mount /mnt/agent-fs --remote
```

`drive list` shows the drives that the mount will have. If it prints `Invalid API key` or `Cannot connect`, correct that first.

## Verify

```bash
ls /mnt/agent-fs
echo "hello from hetzner" > /mnt/agent-fs/current/hetzner-test.txt
agent-fs cat /hetzner-test.txt
# hello from hetzner
rm /mnt/agent-fs/current/hetzner-test.txt
```

- `ls /mnt/agent-fs` shows one folder for each drive, and `current`, a link to your default drive. If it shows nothing, [see why the mount did not start](../fuse-troubleshooting.md#see-why-the-mount-did-not-start).
- `agent-fs cat` reads the file from the server, so it proves that the save arrived.

## Unmount

```bash
agent-fs umount /mnt/agent-fs
```

## Auto-mount on boot (systemd)

Save this unit as `/etc/systemd/system/agent-fs-mount.service`:

```ini title="/etc/systemd/system/agent-fs-mount.service"
[Unit]
Description=agent-fs mount at /mnt/agent-fs
Wants=network-online.target
After=network-online.target

[Service]
Environment=HOME=/root
Environment=PATH=/root/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin
ExecStartPre=/usr/bin/rm -f /root/.agent-fs/mount.pid
ExecStart=/root/.bun/bin/agent-fs mount /mnt/agent-fs --remote --foreground
ExecStop=/usr/bin/fusermount3 -uz /mnt/agent-fs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

The unit needs an empty folder. If `ls /mnt/agent-fs` shows your drives, first run `agent-fs umount /mnt/agent-fs`. After a restart of the machine the folder is empty. Do not run `umount` then, because it can stop another program. Start the unit:

```bash
systemctl daemon-reload
systemctl enable --now agent-fs-mount
```

After a few seconds, `ls /mnt/agent-fs` shows your drives. Reboot the machine once, and check again.

- **To unmount**, run `systemctl stop agent-fs-mount`. After `agent-fs umount`, systemd mounts again.
- **If the unit fails**, `journalctl -u agent-fs-mount` shows the reason.

If you change the unit, keep these parts:

| Part | Why |
|---|---|
| `--foreground` | Without it, the command ends at once, and systemd stops the mount too |
| `HOME` | systemd does not set it here. agent-fs needs it to find `/root/.agent-fs` |
| `ExecStartPre` | `mount.pid` has the process ID of the last mount. After a reboot, another program can have that ID, and agent-fs refuses to mount |
| `ExecStop` | Unmounts the folder when the unit stops, also while a program still uses it |
| `Restart=always` | When the mount crashes, the command can end without an error code. `on-failure` does nothing then |

> [!WARNING]
> Do not write the API key into the unit. Other users of the machine can read its `Environment=` lines. This unit uses the key from `/root/.agent-fs/config.json`, which only root can read.

## Known issues

- **Only root can open this mount.** To mount for another user, such as `agent`:
  1. As root, unmount: `systemctl stop agent-fs-mount`, or `agent-fs umount /mnt/agent-fs` without the unit.
  2. As root, run `echo user_allow_other >> /etc/fuse.conf` and `chown agent /mnt/agent-fs`.
  3. As this user, install Bun and agent-fs, and save the address and the key.
  4. In the unit, add the line `User=agent` under `[Service]`, and change each `/root` to the home folder of this user.
  5. As root, run `systemctl daemon-reload` and `systemctl start agent-fs-mount`. Without the unit, mount as this user.
- **Firewall.** Hetzner lets all outgoing traffic pass, unless your firewall has rules for it. Then allow the port of your agent-fs server, such as TCP 443.
- **Error messages.** [Mount problems](../fuse-troubleshooting.md) explains them.

## Delete the server

On your own computer:

```bash
hcloud server delete agent-fs-host
```

This deletes only the Hetzner machine. Your files stay on the agent-fs server.

## See also

- [Overview](./README.md): what a mount needs, and the other guides
- [Linux](../fuse-mount.md): folder names, and when a save reaches the server
- [Mount problems](../fuse-troubleshooting.md): error messages and what to do
