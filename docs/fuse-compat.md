# FUSE Sandbox Compatibility (agent-fs v1)

Find out if `agent-fs mount` works in your container or sandbox, and which settings it needs. Where a mount is not possible, use the CLI, [MCP](./mcp-setup.md) or the [HTTP API](./api-reference.md): they need no special rights.

This page is about Linux. On a Mac, the mount [works in another way](./mounting/macos.md).

## Check your sandbox

A mount needs the device `/dev/fuse`, the program `fusermount3` and the Linux capability `SYS_ADMIN`. Look for them in bash, inside the container:

```bash
ls -l /dev/fuse
command -v fusermount3
(( 0x$(awk '/CapBnd/ { print $2 }' /proc/self/status) >> 21 & 1 )) \
  && echo "SYS_ADMIN: yes" || echo "SYS_ADMIN: no"
```

- `fusermount3` comes with the package `fuse3`, which you can install yourself.
- The device and the capability must come from the platform. The sections below say how.

If you have all three, try it: `agent-fs mount <folder> --foreground` prints the reason when a mount fails. For a [remote server](./fuse-mount.md#mount-from-a-remote-server), add `--remote`.

## TL;DR matrix

| Where | Mount | What it needs | How we know |
|---|---|---|---|
| Linux machine or VM | Yes | [Setup](./fuse-mount.md#quickstart) | Tested on Ubuntu 24.04 |
| [Docker](#docker-rootful-the-canonical-case) | Yes | Three options | Tested on each change to agent-fs |
| [Sprite](./mounting/sprite.md) | Yes | Four setup steps | Tested |
| [Cloudflare Containers](#cloudflare-containers) | Probably | `fuse3` in the image | Vendor |
| [E2B](#e2b) | Probably | A template with `fuse3` | Vendor |
| [Fly.io Machines](#flyio-machines) | Probably | `fuse3` in the image | Vendor |
| [Modal sandboxes](#modal-sandboxes) | Probably | The VM runtime | Vendor |
| [Kubernetes](#kubernetes--privileged), privileged pod | Probably | `privileged: true` | Not tested |
| [Podman](#podman-rootful) | Probably | The Docker options | Not tested |
| [Kata Containers](#kata-containers), [Apple Container](#apple-container-macos) | Probably | `SYS_ADMIN` | Not tested |
| [gVisor](#gvisor-runsc) | Depends | A platform that allows it | Vendor |
| [GitHub Codespaces](#github-codespaces-hosted) | Not known | | |
| Kubernetes, [baseline](#kubernetes--baseline-pss) or [restricted](#kubernetes--restricted-pss) | No | | Vendor |
| [GKE Autopilot](#kubernetes--restricted-pss) | Not by default | An allowlist for the pod | Vendor |

- **Tested:** we mounted a drive there, and read, wrote, moved and deleted a file. The tests on Ubuntu and Sprite are from May 2026, with agent-fs 0.7.0.
- **Vendor:** the vendor says so, and the section has the link. We read the pages in December 2026, but did not try agent-fs there.

## Per-runtime incantations

### Docker rootful (the canonical case)

This mounts the drives of a [remote server](./fuse-mount.md#mount-from-a-remote-server), so the container needs no server of its own:

```bash title="On your machine"
export AGENT_FS_API_URL=https://agent-fs.example.com
export AGENT_FS_API_KEY=YOUR_API_KEY

docker run -it --rm \
  --cap-add SYS_ADMIN --device /dev/fuse \
  --security-opt apparmor=unconfined \
  -e AGENT_FS_API_URL -e AGENT_FS_API_KEY \
  ubuntu:24.04
```

```bash title="In the container"
apt-get update && apt-get install -y ca-certificates curl unzip fuse3
curl -fsSL https://bun.sh/install | bash
export PATH="$HOME/.bun/bin:$PATH"
bun add -g @desplega.ai/agent-fs

mkdir -p /mnt/agent-fs
agent-fs mount /mnt/agent-fs --remote
sleep 1
ls /mnt/agent-fs/current/
```

The third option is for hosts with AppArmor, such as Ubuntu, where Docker's default profile blocks every mount.

> [!WARNING]
> These options take away protections of the container. Do not use them for code that you do not trust.

### Podman rootful

Not tested. Use the options for Docker. On a host with SELinux, such as Fedora, replace the AppArmor option with `--security-opt label=disable`.

### Podman rootless

Not tested. Use `--cap-add SYS_ADMIN --device /dev/fuse`. The option `--privileged` gives `SYS_ADMIN` only to root in the container ([Podman issue](https://github.com/podman-container-tools/podman/issues/13449)).

### Kubernetes — privileged

Not tested. The namespace must allow privileged pods:

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: agent-fs
spec:
  containers:
    - name: agent
      image: my-agent-image:latest
      securityContext:
        privileged: true
      volumeMounts:
        - name: fuse-device
          mountPath: /dev/fuse
  volumes:
    - name: fuse-device
      hostPath:
        path: /dev/fuse
        type: CharDevice
```

### Kubernetes — baseline PSS

A mount does not work. The [baseline policy](https://kubernetes.io/docs/concepts/security/pod-security-standards/#baseline) forbids both the capability `SYS_ADMIN` and `hostPath` volumes.

### Kubernetes — restricted PSS

A mount does not work, for the same reasons. GKE Autopilot also refuses privileged pods, unless the cluster has [an allowlist](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/about-autopilot-privileged-workloads) for them.

Some other filesystems get around this with a CSI driver, such as [Cloud Storage FUSE](https://docs.cloud.google.com/kubernetes-engine/docs/concepts/cloud-storage-fuse-csi-driver). agent-fs has no CSI driver.

### Cloudflare Containers

[Since November 2025](https://developers.cloudflare.com/changelog/post/2025-11-21-fuse-support-in-containers/), a container can mount FUSE filesystems. Put `fuse3`, Bun and agent-fs in your image, and mount when the container starts. Cloudflare has [an example](https://developers.cloudflare.com/containers/examples/r2-fuse-mount/) with a storage bucket.

### Apple Container (macOS)

Not tested. [Each container is its own Linux VM](https://github.com/apple/container/blob/main/docs/technical-overview.md), so follow the steps for Linux. Start it with `--cap-add SYS_ADMIN`.

### E2B

E2B [documents FUSE mounts](https://docs.e2b.dev/storage/cloud-buckets) for storage buckets, with a template of your own. [Mounting on E2B](./mounting/e2b.md) has a template for agent-fs.

### Kata Containers

Not tested. The [kernel of the VM](https://github.com/kata-containers/kata-containers/blob/main/tools/packaging/kernel/configs/fragments/common/fs.conf) has FUSE. Give the container `SYS_ADMIN` and `/dev/fuse`, as in Docker.

### Fly.io Machines

Each Machine is a VM where you are root, so you need no options. Install `fuse3` in your image. Fly.io says that you [can rely on FUSE](https://community.fly.io/t/is-fuse-gocryptfs-a-supported-configuration-on-machines/28513) in its kernel.

### Modal sandboxes

Create the sandbox with `runtime="vm"`. Modal [recommends this runtime](https://modal.com/docs/guide/runtime-and-platform) for FUSE mounts. If you leave it out, Modal can choose gVisor.

## Where FUSE is blocked

Without a mount, the CLI does the same work on the same files:

| With a mount | Without |
|---|---|
| `cat plan.md` | `agent-fs cat /launch/plan.md` |
| `echo "New text" > plan.md` | `echo "New text" \| agent-fs write /launch/plan.md` |
| `grep -r "Team plan" .` | `agent-fs grep "Team plan" /launch/` |

### gVisor (runsc)

gVisor [supports FUSE](https://gvisor.dev/docs/user_guide/fuse/) inside the sandbox. But the platform must also give you `/dev/fuse` and `SYS_ADMIN`, so [check your sandbox](#check-your-sandbox). GKE Sandbox and the first generation of Cloud Run use gVisor.

### GitHub Codespaces (hosted)

We found no statement from GitHub about FUSE, and did not test it. [Check your codespace](#check-your-sandbox).

A dev container on your own machine is a Docker container. Put the three options for Docker in [`runArgs`](https://containers.dev/implementors/json_reference/).

## See also

- [Mount on Linux](./fuse-mount.md)
- [Mount problems](./fuse-troubleshooting.md)
