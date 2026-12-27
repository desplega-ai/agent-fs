# Mounting agent-fs on E2B

Work on your drives from an [E2B](https://e2b.dev) sandbox. The CLI needs no special rights there, so start with it. A mounted folder is an experiment.

> [!WARNING]
> We have not run the steps on this page in E2B. They follow the E2B documentation and the [Sprite guide](./sprite.md), which we tested.

## Fallback: CLI / HTTP without mount

First build the [template below](#dockerfile-snippet-best-effort), which has the CLI in it. Then give the sandbox the address of your agent-fs server and a key:

```python
from e2b import Sandbox

sandbox = Sandbox.create(
    "agent-fs",
    envs={
        "AGENT_FS_API_URL": "https://agent-fs.example.com",
        "AGENT_FS_API_KEY": "YOUR_API_KEY",
    },
)
print(sandbox.commands.run("agent-fs ls /").stdout)
```

The CLI reads, writes and searches without a mount:

```bash
agent-fs ls /
agent-fs cat /launch/announcement.md
echo "Notes from the sandbox" | agent-fs write /notes/run.md
```

Without the CLI, use the [HTTP API](../api-reference.md).

Any program in the sandbox can read this key. [Make an account for the agent](../members.md#make-the-account-for-an-agent-yourself) that can open only the drives it needs.

## Expected prerequisites

E2B [documents FUSE mounts](https://docs.e2b.dev/storage/cloud-buckets) for storage buckets, so its sandboxes support FUSE. The mount of agent-fs also needs the package `fuse3` and some settings, which this template has.

### Dockerfile snippet (best-effort)

Save this as `e2b.Dockerfile`:

```dockerfile title="e2b.Dockerfile"
FROM ubuntu:24.04

# The Bun installer needs unzip. The mount needs fuse3
RUN apt-get update && apt-get install -y ca-certificates curl unzip fuse3

# In /usr/local, the sandbox user can find and run them
RUN curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash
RUN BUN_INSTALL=/usr/local bun add -g @desplega.ai/agent-fs

# For a mount by a user who is not root
RUN echo user_allow_other >> /etc/fuse.conf
RUN test -e /etc/mtab || ln -s /proc/mounts /etc/mtab
```

Build the template with the [E2B CLI](https://docs.e2b.dev/cli):

```bash
e2b template create agent-fs --dockerfile e2b.Dockerfile
```

## Expected mount flow

Use the same `sandbox` as above:

```python
sandbox.commands.run("sudo chmod 666 /dev/fuse")
sandbox.commands.run("mkdir -p /home/user/drives")
sandbox.commands.run("agent-fs mount /home/user/drives --remote")
print(sandbox.commands.run("sleep 2; ls /home/user/drives").stdout)
```

You should see your drives, and `current`, a link to your default drive.

## What might still go wrong

| What you see | What to do |
|---|---|
| `chmod` does not find `/dev/fuse` | This sandbox has no FUSE. Use the CLI |
| `/home/user/drives` is empty | Mount with `--foreground`. It prints [the reason](../fuse-troubleshooting.md#see-why-the-mount-did-not-start) |
| The mount is gone after a pause | E2B can [resume a sandbox with a restart](https://docs.e2b.dev/sandbox/persistence). Run `rm -f ~/.agent-fs/mount.pid`, and repeat the steps above |

## Help us validate this

If you try the mount, [open an issue](https://github.com/desplega-ai/agent-fs/issues) and tell us if it works. Then we can correct this page.

## See also

- [Overview](./README.md): what a mount needs, and the other guides
- [Containers and sandboxes](../fuse-compat.md#e2b): where a mount works
- [Mount problems](../fuse-troubleshooting.md): error messages and what to do
