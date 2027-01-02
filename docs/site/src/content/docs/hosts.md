---
title: Hosts
description: Add your own Linux machines as the hosts that run your sandboxes, on app.kantel.dev or a self-hosted control plane. Check a machine first, link it directly or over a private network such as Tailscale, choose which host a sandbox goes on with labels, and update, drain, revoke or remove a host later.
sidebar:
  badge:
    text: Experimental
    variant: caution
---

:::caution[Experimental]
`kantel-host`, its settings and the hosts API may still change.
:::

A host is a Linux machine that runs sandboxes. It runs `kantel-host`, which boots microVMs with Firecracker, and isolates with `kantel-isolate`, Kantel's V8 runtime, inside a microVM. The host dials out to the control plane over a WebSocket and keeps that connection open, so it needs no inbound port and can sit behind NAT. A sandbox stays on the host it started on, since its disk and memory are there.

You bring the hosts, whether you use the hosted control plane at app.kantel.dev or run your own. [Quick start](/quickstart/) adds one host to app.kantel.dev, and [Self-host quick start](/self-hosting/quickstart/) joins one on the control plane's own machine. This page covers each step in full, for any number of machines.

## How a host reaches Kantel

A host only ever connects out, to the control plane's URL. That URL decides the link:

| Link | How | Use it for |
| --- | --- | --- |
| Direct | The control plane's public HTTPS URL, such as `https://app.kantel.dev` | app.kantel.dev, or a self-hosted control plane with a public address. The host needs outbound HTTPS only |
| Private network | The control plane's address on a network the host shares with it, such as a Tailscale tailnet | A self-hosted control plane that shouldn't be on the internet. See [Over a private network](#over-a-private-network) |

Kantel Connect, a link through kantel.dev for hosts and self-hosted control planes that can't reach each other directly, is coming.

## What a host needs

| | |
| --- | --- |
| System | Linux on x86_64 or aarch64 |
| KVM | `/dev/kvm`, readable and writable by root. A cloud VM needs nested virtualisation from its provider. Without KVM a host runs isolates only, and only for code you trust (see [Without KVM](#without-kvm)) |
| Nested virtualisation | Optional. With `kvm_intel nested=1` or `kvm_amd nested=1`, every sandbox gets a `/dev/kvm` of its own |
| Root | `kantel-host` makes TAP devices and iptables rules |
| Tools | `ip`, `iptables`, `mkfs.ext4`, `cp`, and `/dev/net/tun` (`modprobe tun`). For bundle mounts (experimental), `mkfs.erofs` from erofs-utils too |
| Disk and memory | 20 GiB free under `/var/lib/kantel-host` and 4 GiB of memory, or more |
| File system | Any. XFS (made with reflinks, the default in current `mkfs.xfs`) or btrfs is best for `/var/lib/kantel-host`: snapshots, forks and sandboxes made from them then share disk blocks with what they were copied from until those blocks change, so each one costs only what differs. On ext4 each is a full copy of the sandbox's disk, which for a disk of tens of gigabytes takes tens of seconds and is most of the time a sandbox made from a snapshot takes to start. A sandbox's `startup` says which its host did (`disk`: `reflink` or `copy`) and how long it took |
| Network | Outbound to the control plane's public URL. When installing, also to GitHub, for `kantel-host`, Firecracker and the images. When updating, to GitHub and Sigstore ([What an update checks](#what-an-update-checks)) |

## Check a machine

To check a machine before it joins, run the installer with `--check`. It downloads `kantel-host` into a temporary directory, checks it against `SHA256SUMS`, runs its `doctor` from there and installs nothing:

```sh
curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --check
```

```text
ok      kvm                    /dev/kvm opens read-write
ok      nested virtualisation  kvm_amd nested=1
ok      root                   kantel-host runs as root (TAP devices, iptables, /dev/kvm)
ok      ip                     ip
ok      iptables               iptables
ok      mkfs.ext4              mkfs.ext4
ok      cp                     cp
ok      docker                 Docker 28.5.1 builds templates' images
ok      tun                    /dev/net/tun
ok      mkfs.erofs             mkfs.erofs (bundle mounts)
ok      disk                   412 GiB free at /var/lib, which will hold /var/lib/kantel-host (20 GiB or more recommended)
ok      memory                 128776 MiB (4 GiB or more recommended)

This machine can run both tiers: microVMs (Firecracker) and isolates (kantel-isolate, inside a microVM).
```

On a machine that already has `kantel-host`, `sudo kantel-host doctor` runs the same checks, and tries out [what each VM's process is kept to](#what-each-vms-process-can-reach) (`confined VMs`, which is advice unless `requireConfinedVMs` is set).

`kvm`, `root`, `ip`, `iptables`, `mkfs.ext4`, `cp` and `tun` are required for microVMs. `doctor` exits 0 only when every required check is `ok`: one that fails says `FAIL`, one it couldn't find out says `unknown`, and either exits 1, so a script can stop there. `disk`, `memory`, `nested virtualisation`, `docker` (which only template builds need) and `mkfs.erofs` (without it, the host offers no bundle mounts) are advice, and say `warn` when they're short. A machine that is itself a VM gets a `host is a VM` line too, which warns without nested virtualisation. With `--isolate-runtime native` (see [Without KVM](#without-kvm)), only `root` is required. A check that didn't pass and has an obvious fix (running as root, a package to install, a module to load) says it on the next line, after `to fix:`. `--json` prints the checks as JSON, each with its `state`, whether it's `required` and, when there is one, its `fix`. Options after `--check` that change the checks go on to `doctor`: `--root`, `--config`, `--isolate-runtime` and `--json`.

## Get kantel-host and the images

Each of Kantel's [GitHub Releases](https://github.com/lleverage-ai/kantel/releases) carries `kantel-host` for Linux on x86_64 and arm64 (`kantel-host-linux-amd64`, `kantel-host-linux-arm64`), the host installer `install.sh`, and `SHA256SUMS`. The join command Kantel prints runs that installer, as kantel.dev serves it, which installs the latest release:

```sh
curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url https://kantel.example.com --token kth_…
```

The line works the same in bash, zsh and fish, since the script runs under `sh`. It picks the binary for the machine's architecture, downloads it with `SHA256SUMS` from the same release, refuses it unless [Kantel's release workflow built it](#what-the-installer-checks), and then runs `kantel-host install` with the options after `--`. Its own options come first: `--version 0.2.0` installs that release rather than the latest, `--no-join` only puts the binary in `/usr/local/bin`, and `--check` only [checks the machine](#check-a-machine). `--dry-run`, anywhere in the options, [shows what the install would do](#see-what-install-will-do) and changes nothing.

### What the installer checks

The installer comes from kantel.dev, which is deployed from Kantel's main branch, apart from the releases. So whoever could replace a release's files couldn't replace the script that checks them. It installs a binary only when:

- its SHA-256 matches the release's `SHA256SUMS`, which shows that the download is whole;
- its [build provenance attestation](https://docs.github.com/en/actions/concepts/security/artifact-attestations) is signed by Kantel's release workflow on its main branch. The script checks that with [cosign](https://github.com/sigstore/cosign), which it downloads (146 MB) and holds to a SHA-256 of its own, so there's nothing to install first;
- it's `kantel-host`, of the release asked for: `--version`'s, or the one GitHub names as the latest.

This is the check a host makes of its [updates](#what-an-update-checks). It needs to reach github.com, api.github.com and tuf-repo-cdn.sigstore.dev. If it can't, or a check says no, nothing is installed and the script says why.

To install from a mirror, set `KANTEL_RELEASE_URL` to the directory that holds the release's files. They're checked the same way.

For a build of your own, or a network that can't reach those hosts, put `--allow-unverified` right after `sh -s --`. The script then checks only that the binary matches the `SHA256SUMS` beside it, so whoever can change those two files can run anything as root on your machine.

The copy of the installer in each release (`install.sh`) makes the same checks, from the first release after 0.17.1. Older releases' copies check the signature only where `gh` or `cosign` 3 is installed. Control planes from before this print a command that runs the release's copy; replace its URL with `https://kantel.dev/host.sh`.

To check a binary you downloaded yourself, run `gh attestation verify kantel-host-linux-amd64 --repo lleverage-ai/kantel`.

To build `kantel-host` yourself instead, with Go 1.26 or later:

```sh
git clone https://github.com/lleverage-ai/kantel.git
cd kantel
(cd apps/host && CGO_ENABLED=0 go build -trimpath -o dist/kantel-host ./cmd/kantel-host)
```

Add `GOARCH=arm64` to build it for an aarch64 host on an x86_64 machine, copy `apps/host/dist/kantel-host` to the host, and run `sudo ./kantel-host install --url … --token …` there in place of the join command.

A host also needs a guest kernel and a sandbox image. Kantel publishes them for x86_64 and arm64 as a public [GitHub Release](https://github.com/lleverage-ai/kantel/releases), and the installer fetches the ones for the host's architecture from there by default, so there's nothing to build. The arm64 images are boot-checked in emulation before they're published, not yet on arm64 hardware. The sandbox image is Ubuntu 26.04 with Docker, an Openbox desktop with a dock, Chromium and SSH, and the release also has the isolate image. `manifest.json` lists each file with its SHA-256. The installer reads it, and refuses a file whose digest doesn't match. `THIRD-PARTY-NOTICES.md`, in the release and in the image, says what the images contain and under which licences. The release also carries the exact source of the GPL and LGPL libraries the sandbox image bundles outside a distro package (libx264, x265 and libde265, in Selkies' screen encoder), listed in `SOURCES.md` with their SHA-256.

The installer gets the images from one of two places:

- `--images` on `kantel-host install`: a directory on the host, or an http(s) URL that serves the directory.
- The control plane, at `GET /v1/hosts/images/…`, which redirects to Kantel's published release unless `KANTEL_COMPUTE_IMAGES` says otherwise. That setting is a directory the gateway can read, an http(s) URL it redirects to, or `off`. On the Docker Compose stack, use a URL: the gateway runs in a container, so it can't see a directory on the machine.

To use your own images, such as a custom image, build them on a machine with Docker and Go, and point `--images` or `KANTEL_COMPUTE_IMAGES` at the directory:

```sh
apps/host/guest/kernel/build.sh ~/kantel-images x86_64      # or aarch64
apps/host/guest/rootfs.sh ~/kantel-images sandbox amd64      # or arm64
apps/host/dist/kantel-host manifest ~/kantel-images
```

`apps/host/guest/README.md` lists what's in the image, and shows how to build a custom image on top of it. For isolates, also run `apps/host/guest/rootfs.sh ~/kantel-images isolate amd64`, which needs Bun as well. You can gzip an image first (`sandbox-amd64.ext4.gz`), and the host unpacks it as it downloads.

## Add a host

### On app.kantel.dev

In the console, open **Settings**, then **Hosts**, and select **Add host** (or run `kantel hosts add <name>`). It makes a one-time token for the space you're in, your personal space or an organisation you're an admin of, and shows the command to run on the machine:

```sh
curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url https://app.kantel.dev --token kth_…
```

That is Kantel's host installer, below. The host belongs to that space: only its members' sandboxes run on it. Add any of the [installer's flags](#what-the-installer-does) after the token. See [Your own hosts](/own-hosts/).

### On a self-hosted control plane

A self-hosted control plane runs sandboxes on hosts unless `KANTEL_COMPUTE_BACKEND=stub` says otherwise. Hosts reach it at its local address, `http://127.0.0.1:58090`, which only a host on the same machine can use. For hosts on other machines, tell it the URL where hosts and people reach it:

```sh
kantel-admin compute enable --public-url https://kantel.example.com --apply
```

That sets `KANTEL_PUBLIC_URL`. The same URL goes into every join command and every desktop, browser, SSH and signed file link, so your users' browsers need to reach it as well as your hosts. Behind a TLS proxy it is `https://`, and the relay links are then `wss://`. To give hosts a different address from the console's, set `KANTEL_COMPUTE_PUBLIC_URL` instead.

A super-admin can also set the address hosts join at in the console, under **Admin**, **Install**, or in **Add host** when its command shows the loopback address, or with [`PUT /v1/admin/public-url`](/api/reference/hosts/). It goes ahead of the deployment's own for the join commands made from then on, with no restart, and clearing it goes back to the deployment's. It changes only join commands: desktop, browser, SSH and signed file links still use `KANTEL_PUBLIC_URL`.

Then make a join token, with [`kantel-admin`](/self-hosting/admin-cli/), with **Add host** in the console, under **Admin**, **Hosts** (a super-admin's), or with [`POST /v1/admin/hosts/join-tokens`](/api/reference/hosts/):

```sh
kantel-admin host add --name builder-1 --label zone=ams
```

A token works once, and for an hour unless `--expires-minutes` says otherwise. The host takes its name and labels from it. On the machine, run the printed command:

```sh
curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url https://kantel.example.com --token kth_…
```

### Over a private network

A self-hosted control plane can stay off the internet and reach its hosts over a private network, such as a Tailscale tailnet that the control plane's machine, the hosts and your own computer are all on.

The Compose stack publishes the gateway on `127.0.0.1:58090` only, so first put a proxy in front of it that listens on the private network and nowhere else. On a tailnet, Tailscale Serve does that, and gives it an HTTPS name on the tailnet (the tailnet needs HTTPS certificates turned on):

```sh
sudo tailscale serve --bg 58090
```

Check it from another machine on the tailnet: `curl https://kantel.your-tailnet.ts.net/healthz` should answer `{"ok":true}`. Then use that URL as the public URL:

```sh
kantel-admin compute enable --public-url https://kantel.your-tailnet.ts.net --apply
```

Join commands then carry that address, and hosts connect to it over the tailnet. Your browser needs to reach it too, for desktop, browser, SSH and signed file links. To keep the console on another address and give only hosts the tailnet one, set `KANTEL_COMPUTE_PUBLIC_URL` to it instead.

### What the installer does

The installer hands its options to `kantel-host install`, which:

1. checks for `/dev/kvm` and nested virtualisation;
2. copies itself to `/usr/local/bin/kantel-host`;
3. downloads Firecracker v1.17.0 from GitHub, checked against the release's `SHA256SUMS`, then the kernel and the images into `/var/lib/kantel-host/images`. A file that is already there with the right digest isn't fetched again;
4. tries out [what each VM's process is kept to](#what-each-vms-process-can-reach), and stops here if this machine can't do it, before the token is used, unless you add `--allow-unconfined-vms`;
5. registers with the control plane, and saves the host's ID and credential in `/etc/kantel-host/config.json`;
6. writes the `kantel-host` systemd unit, then enables and starts it.

Without systemd, such as in a container, install stops after step 5: run `kantel-host run` as root under a supervisor of your own, and restart it when it exits.

Install adds no users or groups, since `kantel-host` runs as root, and changes no sysctl settings. For microVMs, `kantel-host` sets up its own network when it registers (it starts its tiers for a moment to report what the host can run) and each time the service starts: iptables chains `KANTEL-INPUT`, `KANTEL-PROXY` and `KANTEL-FORWARD`, jumped to from `INPUT`, `FORWARD` and, on a host with Docker, `DOCKER-USER`, and ip6tables rules that drop its devices' traffic. The service adds a TAP device for each microVM in `10.231.0.0/16`, with IPv6 off on it.

#### Running it again

Every step can run again. A file already in place with the right digest is kept, a download goes to `<name>.part` and only replaces the file once its digest matches, and the settings and the unit are written whole. So if an install stops part way, run the same command again and it carries on:

- Stopped before registering: the token hasn't been used, so the same command starts over and skips what it already fetched.
- Stopped after registering: the host keeps the SHA-256 of the token it registered with (never the token), so the same command carries on without using the token again. Install checks that it can save its settings before it registers, since a registration it couldn't save would leave the token used up.
- With the same `--url` and no token: install updates the binary, the images and the service, and keeps the registration.
- With a different token: the machine registers again with that token.

#### See what install will do

`--dry-run` prints every step: each download with its URL and expected SHA-256, each directory and file it writes with its mode, the systemd unit and the `systemctl` commands, and the registration. Then it exits without changing anything, and without using the token:

```sh
curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --dry-run --url https://kantel.example.com --token kth_…
```

```text
==> Download kantel-host
  get    https://github.com/lleverage-ai/kantel/releases/latest/download/kantel-host-linux-amd64 (sha256 4f1c…, from …/SHA256SUMS): downloaded and checked now, into a temporary directory
==> Check this machine
  check  kvm: /dev/kvm opens read-write
  check  nested virtualisation: kvm_amd nested=1
==> Install kantel-host 0.3.0
  copy   /tmp/tmp.Xb2/kantel-host-linux-amd64 to /usr/local/bin/kantel-host (mode 0755)
==> Fetch Firecracker and the sandbox images
  check  images host-images-20261114 from https://kantel.example.com/v1/hosts/images/manifest.json
  mkdir  /var/lib/kantel-host (mode 0755)
  mkdir  /var/lib/kantel-host/bin (mode 0755)
  get    https://github.com/firecracker-microvm/firecracker/releases/download/v1.17.0/firecracker-v1.17.0-x86_64.tgz (sha256 0609…, from firecracker-v1.17.0-x86_64.tgz.sha256.txt), its firecracker-v1.17.0-x86_64 to /var/lib/kantel-host/bin/firecracker (mode 0755)
  mkdir  /var/lib/kantel-host/images (mode 0755)
  get    https://kantel.example.com/v1/hosts/images/vmlinux-x86_64 to /var/lib/kantel-host/images/vmlinux (sha256 6ae3…, mode 0644)
  get    https://kantel.example.com/v1/hosts/images/sandbox-amd64.ext4.gz to /var/lib/kantel-host/images/sandbox.ext4 (sha256 8500…, unpacked as it downloads, mode 0644)
  get    https://kantel.example.com/v1/hosts/images/isolate-amd64.ext4.gz to /var/lib/kantel-host/images/isolate.ext4 (sha256 e670…, unpacked as it downloads, mode 0644)
  check  each VM's process can run as a user of its own, tried with that Firecracker: install stops here if not (--allow-unconfined-vms goes on)
==> Register with https://kantel.example.com
  mkdir  /etc/kantel-host (mode 0755)
  post   https://kantel.example.com/v1/hosts/register as "builder-1", which uses the token up
  note   to report what this host can run, registering starts its tiers for a moment, which makes their directories under /var/lib/kantel-host; for microVMs it also makes the bucket mounts' read cache, /var/lib/kantel-host/mount-cache, up to 10240 MiB, and their key, /var/lib/kantel-host/mount-proof.key, and sets up the network rules below
==> Save the settings
  write  /etc/kantel-host/config.json (mode 0600: the control plane, the host's ID and credential, and its settings)
==> Start the service
  write  /etc/systemd/system/kantel-host.service (the kantel-host systemd unit, mode 0644)
  run    systemctl daemon-reload
  run    systemctl enable --now kantel-host
  run    systemctl restart kantel-host
```

It ends with what install leaves to the service, as above. The real output has the full digests. To read the plan, the dry run downloads only the images' `manifest.json` and Firecracker's digest. It needs root, like the install, to see `/dev/kvm` and the settings as the install would. A dry run fails where the install would, such as with no usable `/dev/kvm` or images it can't reach. The plan and the install come from the same list of steps, and the install prints each line as it does it. On a machine that already has `kantel-host`, `sudo kantel-host install --dry-run …` does the same. So does `sudo kantel-host plan …`, which the installer runs: it takes the same options and only ever prints the plan, even if an option swallows `--dry-run` as its value.

| Flag | What it does |
| --- | --- |
| `--url URL` | The control plane's public URL (or `KANTEL_URL`) |
| `--token kth_…` | The join token (or `KANTEL_HOST_TOKEN`) |
| `--name NAME` | The host's name in Kantel. Default: the machine's hostname |
| `--label KEY=VALUE` | A label. Repeat it, or separate several with commas |
| `--images DIR\|URL` | Where to get the kernel and images. Default: the control plane's `/v1/hosts/images` |
| `--tiers LIST` | `microvm`, `isolate` or both, comma-separated. Default: what the machine can run |
| `--isolate-runtime native` | Run isolates with `kantel-isolate` on the host itself, with no KVM. For trusted code only |
| `--proxy-data-path` | Send sandboxes' traffic on to the account's [upstream proxy](/sandboxes/egress-proxy/#send-traffic-through-your-own-proxy). Experimental |
| `--inject-guest-agent` | Boot microVMs through Kantel's initramfs, which puts the guest agent into [any Linux image](/sandboxes/custom-images/). Experimental |
| `--mesh-port PORT` | The UDP port of the WireGuard mesh with the other hosts in the host's pool. Default `51820`; `-1` turns the mesh off. See [The pool mesh](#the-pool-mesh) |
| `--mesh-endpoint HOST:PORT` | Where the host's pool peers reach it besides its own addresses, such as a forwarded port. Repeat it, or separate several with commas |
| `--sync-rate MBIT` | The most the host moves to and from its pool peers over the mesh, in Mbit/s, each way. Default: half the speed of the link its default route uses (half of 1 Gbit/s when that isn't known); `-1` sets no limit |
| `--root DIR` | Where sandboxes live. Default `/var/lib/kantel-host` |
| `--config FILE` | The settings file. Default `/etc/kantel-host/config.json` |
| `--allow-unconfined-vms` | Install on a machine that can't [confine each VM's process](#what-each-vms-process-can-reach), and run them as `kantel-host`'s own user. For sandboxes you trust |
| `--no-start` | Install and register, but don't start the service |
| `--dry-run` | Print what the install would do, and change nothing. See [See what install will do](#see-what-install-will-do) |

Put any of these after the token in the join command. `sudo kantel-admin host join --url … --token …` on the machine runs the same installer, and `kantel-admin host add --ssh root@builder-1` runs the printed command on the machine over SSH.

### The pool mesh

Hosts in a pool with sync on join a WireGuard mesh with each other, for moving disks between them. Sync is off by default: turn it on with `kantel-admin pool sync <pool> on` (or `kantel pools sync <pool> on` for an account's own hosts). Each host makes its key the first time it starts (kept in `/var/lib/kantel-host/mesh`, never sent anywhere) and brings up a device named `kmesh0` with an IPv6 address the control plane gives it. Peers connect directly to each other's addresses on UDP port 51820, IPv6 ones first, so that port must be reachable between the pool's hosts over IPv6 or IPv4. `kantel-host` accepts it itself in iptables. Over the mesh a host accepts only the peer sync port (TCP 7480) from its pool's addresses, forwards nothing, and its sandboxes can't reach it. A host in a pool without sync keeps the device down. The mesh needs `ip6tables` and `/dev/net/tun`.

Over the mesh, hosts fetch sticky disk versions from each other. A host fetches only the 4 MiB blocks that differ from the newest version of the disk it already has. It checks each block against the version's block map, and it carries on from where it stopped after a restart. A sandbox never waits for a fetch: one created with a version its host doesn't have yet starts on the host's newest version, and the host fetches the one it asked for in the background. Hosts share templates' images the same way: a host that builds a template on a published base, or on a Dockerfile or image the account gave, first fetches the image's root filesystem from a host in its pool that already pulled or built it, and pulls or builds it itself only when none has. The snapshot of a template on a Kantel base (its machine, booted once with its setup run) is built on one host of the pool, then copied to the pool's other hosts on the same CPU, Firecracker and guest kernel, so a sandbox made from the template starts from it on whichever of them has the most room. A host on another CPU or runtime can't restore that snapshot's memory, so it builds its own. Until a host has its copy or its own snapshot, a sandbox goes to it and boots fresh (about 25 seconds rather than 3) only when the hosts with the snapshot would be at least half full and a quarter fuller than it, so the first host doesn't fill while the others sit empty. A template on a Dockerfile or image reference is copied the same way, but a host takes the copy only over the image the first host built: it fetches that image's root filesystem from a peer and never builds or pulls the image itself, which might give a different image. Its sandboxes then start on any host with a copy, so draining the host that built it doesn't stop them. Saved snapshots travel the same way: a host told to fetch one (`POST /v1/admin/hosts/{hostId}/snapshot-fetches`, or a create from it that no holder has room for) first gets the image its disk is a layer over (the host image version from its release, which needs image patching, or the template's root filesystem from a peer), then the disk, and the memory only when its CPU and its Firecracker, kernel and image are the same as the host it was saved on; otherwise a sandbox made from its copy boots on the disk. The snapshot's sticky disks come with it, so a sandbox made from a copy has them either way. When the snapshot's sandbox had bundles mounted, its memory restores on the other host only once that host has the same bundle images, the very files the sandbox had mounted, fetched from a peer (starting from the host's own copy of each bundle, so only the blocks that differ travel); until then a sandbox made from the copy boots on its disk and mounts its bundles again. Kantel keeps each saved snapshot on a second host of its pool this way, and copies it again when a host with a copy is revoked or away for a day ([Two copies](/snapshots/saved/#two-copies)). Deleting a saved snapshot deletes the copies too. Peer sync is held to `--sync-rate` each way (`syncRateMbit` in the config), and a host fetches at most two versions at once (`syncFetches`).

### Without KVM

A machine with no usable `/dev/kvm` can still run isolates, with `kantel-isolate` straight on the host rather than inside a microVM:

```sh
curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url https://kantel.example.com --token kth_… --tiers isolate --isolate-runtime native --images …
```

Every isolate of an account then runs in one process on the host, with no VM around it, so give such a host only code you trust. `kantel-host` keeps accounts' runtimes apart as far as it can without one: each runs as a uid of its own (from 1900000000), in a cgroup of its own (`/sys/fs/cgroup/kantel-isolate`, with the account's memory as `memory.max` and a `pids.max`), and reaches the host only through Unix sockets in its own directory under `/run/kantel-isolate`. A host whose isolates ran on workerd, from before `kantel-isolate`, runs no isolates until the install command is run again, and neither does one whose `kantel-isolate` takes no Unix sockets: accounts can't be kept apart on either. The install fetches `kantel-isolate-amd64` (or `-arm64`) and `isolate-assets-amd64.tar.gz` from the images, which image releases carry from the first one built with `kantel-isolate`; older releases have neither. The binary needs glibc 2.36 or later.

### What each VM's process can reach

A microVM is kept in by the CPU's virtualisation (KVM), and the Firecracker process around it by what it is given. Each one runs as a user of its own (from 1910000001), with no capabilities, and sees only its own VM's directory, the files it boots or restores from, `/dev/kvm` and its own network device. It can't open another VM's files, the host's settings or anything else on the machine. The files themselves stay root's, let to a VM through its group.

`kantel-host` tries this when it starts. Some machines can't do it, such as a container that may not mount. What happens there depends on `requireConfinedVMs`:

- **`true`**, which a new install sets: `kantel-host` doesn't start, and its log says why. The install itself checks first and stops before using the token.
- **`false`**, for a host installed before that or with `--allow-unconfined-vms`: `kantel-host` runs Firecracker as its own user, so only the VM itself keeps a sandbox in. It warns in its log, in `sudo kantel-host doctor` and on the console's Hosts page, and the host's record has `vmsConfined: false`.

Updating a host, or running install again, never changes the setting. A host that several accounts share should have it: once its record says `vmsConfined: true`, set `requireConfinedVMs` to `true` and restart `kantel-host`.

On a deployment whose shared hosts run several accounts' sandboxes, set `KANTEL_REQUIRE_CONFINED_VMS=on` once they do. New microVMs then go only on shared hosts whose record says `vmsConfined: true`:

- A host that says `false`, or says nothing (`kantel-host` from before it could), gets no new microVMs. Its record has `refusesNewMicrovms: true`, and the console's Hosts page, `kantel-admin host list` and `kantel-admin host info` mark it.
- What is on such a host already carries on. It starts, resumes and forks there, and a sandbox can still be made there from a snapshot the host holds. Moves off it work, but only to a host that qualifies.
- A sandbox [made again](/sandboxes/lifecycle/) after its host is lost goes only on a host that qualifies.
- A create with no host left is refused with `503 unavailable`, and its message says why. One of type `auto` becomes an isolate.
- An account's [own hosts](/own-hosts/) aren't asked, since they run that account's sandboxes only. Isolates aren't affected.

VMs already running when a host is updated carry on as they are, until they next stop and start.

After going back to a version of `kantel-host` from before this, VMs started this way can be stopped, resumed, saved without their memory and deleted as usual. Until each is next stopped and started, it can't be forked or saved with its memory, and its mounts and Git signing don't answer.

## Check on a host

On the host:

```sh
sudo kantel-host status
sudo kantel-host sandboxes
sudo kantel-host sandboxes show sbx_…
sudo kantel-host logs -f
```

`status` prints the agent's version, the control plane it's registered with, its host ID, whether the service is active and how many sandboxes it holds in each state, and `--json` gives the same as JSON. It exits 0 while the service is active and 3 when it isn't, so a script can check it. `sandboxes` lists them: ID, type, size, state, the account that owns each, its base image version, its address on the host and when it was made. `sandboxes show` prints one in full, and `--json` gives either as JSON. Both read the running service over a socket only root can use (`/run/kantel-host/agent.sock`; `controlSocket` in the config moves it, `"off"` turns it off), and they only read: stop or delete a sandbox through Kantel (`kantel stop`, or the console), which keeps the record of every sandbox. `logs` shows the service's journal (it runs `journalctl -u kantel-host`; `-f` follows it and `-n 100` shows the last 100 lines). The journal has the connection, each sandbox the host starts, and the [egress proxy's](/sandboxes/egress-proxy/#what-a-refusal-looks-like) decisions.

From anywhere, with a key that has `hosts:admin`:

```sh
kantel-admin host list
kantel-admin host info host_u7nfa06bgsim
```

```text
ID                 NAME       STATE   VERSION  TYPES    SANDBOXES  SEEN
host_u7nfa06bgsim  builder-1  online  dev      microvm  1          just now
```

A host is `online`, `draining`, `unreachable` (registered, but not connected now) or `revoked`. `host info` adds its machine, whether it has KVM, its labels and when it joined.

A connected host sends a heartbeat every 15 seconds. If nothing at all arrives from a host for three heartbeats (45 seconds), for example because the network between it and Kantel drops packets without closing the connection, Kantel closes the connection. The host then shows as `unreachable`, and calls to it fail straight away instead of waiting for their own timeouts. The host's sandboxes keep running, and the host reconnects as soon as it can reach Kantel again.

A host that stays unreachable for more than 5 minutes (`KANTEL_HOST_LOST_AFTER_MINUTES`) counts as lost: its sandboxes move to `lost` ([When its host is lost](/sandboxes/lifecycle/#when-its-host-is-lost)). When it connects again, it first deletes those sandboxes, and only then takes new ones.

Every 5 seconds a host also sends Kantel its CPU, memory and disk, and each running sandbox's CPU and memory, and a microVM's disk and IO pressure. It measures CPU and memory from its own side and runs nothing in a sandbox to do it; only the guest knows its disk and IO, so its agent answers those:

- A microVM's CPU is its Firecracker process's CPU time as a share of its vCPUs. Its memory is what the guest itself counts as used, its total less its available memory, as `free -m` shows it in the guest. The guest's kernel reports those figures to Firecracker through a virtio-balloon device that only reports (it never takes memory from the guest), and the host reads them from Firecracker, so nothing runs in the sandbox. Page cache isn't counted, and the figure falls when the guest frees memory.
- A microVM restored from a snapshot made before the host had that device (or one on a kernel without `virtio_balloon`) can't report, so its memory is its Firecracker process's resident memory instead: the guest memory the VM has touched, page cache included. A microVM doesn't give that memory back to the host, so that figure stays near its high point after a spike. Each reading says which it is (`memSource`, `guest` or `rss`, on the host's link).
- A microVM's disk is its own disk as `df` counts it in the guest, and its IO pressure is the share of the interval in which at least one of its tasks waited on IO (the guest kernel's `/proc/pressure/io`, `some`). The host asks the guest's agent for both, waiting at most half a second, so a guest that doesn't answer in time, or whose agent predates them, has neither in that reading. The guest kernel has pressure figures only when booted with `psi=1`, which hosts from this version add: a sandbox restored from a snapshot made before has disk but no IO pressure until it boots from scratch, and the host makes its templates again once.
- The same answer has a microVM's memory pressure (the guest kernel's `/proc/pressure/memory` ten-second averages, `some` and `full`) and how many processes its kernel has killed for memory since it booted (`oom_kill` in `/proc/vmstat`). `kantel info` and `kantel usage` show the newest of both as `memory`, `GET /v1/sandboxes/{id}/usage` has them in each point of `series` and the newest in `memory`, and Kantel sends a `sandbox.oom_kill` event when the count goes up while the VM keeps running. An image whose guest agent predates them has neither.
- An account's isolates share one runtime, so the host measures the runtime and shares it out. Each isolate's CPU is its part of the runtime's CPU time, split by how long each spent running commands, as a share of one CPU. The runtime's memory is split evenly.
- The disk is the file system the host's data directory (`/var/lib/kantel-host`) is on.

The host keeps each reading until Kantel confirms it has it, up to the last 120 readings (10 minutes' worth at the default interval). Kantel confirms a reading once the gateway holding the host's connection has added it to the sandbox's usage. If the connection drops or stalls, the host sends every unconfirmed reading again, oldest first, when it reconnects, so readings already sent into a connection that then failed aren't lost. Kantel ignores a reading it already has, so nothing appears twice in the usage or the [OpenTelemetry export](/monitoring/opentelemetry/), even when the host reconnects to a different gateway. A confirmation covers that reading and every earlier one. If Kantel can't add a reading, for example while its database is unavailable, it doesn't confirm it or any later one until it has added them all in order, so a failed reading is never skipped. If more than 120 readings go unconfirmed, for example because Kantel was out of reach for longer than 10 minutes, the oldest are dropped and the host logs how many.

A host that predates this sends each reading once, and a reading sent into a connection that then fails is lost. The same applies to a newer host connected to a Kantel that predates it.

### What takes the disk

Every 5 minutes a host also measures what takes the space on its disk and sends it with its next heartbeat. The host record has it as `diskUsage`: the filesystem's size and used bytes, then the bytes of saved snapshots, automatic snapshots, sandboxes (their disks, and their memory while stopped), base images, templates, the bundle cache, and everything else (`otherBytes`, the operating system, logs and other programs). Each file counts once, in the first of those it's in, and in the order bundles, images, templates, sandboxes, then snapshots. So memory a stop's snapshot shares with its sandbox counts for the sandbox. Only files on the filesystem that holds the host's files count, so a bundle cache on another disk isn't in the figures. The host measures its snapshots together, and Kantel splits them into saved and automatic by its own records: saved is the snapshot files that saved snapshots hold, each file once, and automatic is the rest. In the console, open a host's row on the Hosts page to see it under the host's graphs. A host that predates this doesn't measure it, and its record has no `diskUsage`.

A host's admin can also limit how much each account keeps in saved snapshots on it, with `savedSnapshotBytesLimit` on the host (`PATCH /v1/admin/hosts/{hostId}`, or `PATCH /v1/hosts/{hostId}` for an account's own host), or **Saved snapshot limit** in the host's menu in the console. A save that would take an account past the limit answers `429` with `exhausted`, saying what the account has saved there. Each saved snapshot counts at its full size, including the files it shares with other snapshots, so copies that share files count separately. A save that shares its source's bytes outright (on a host from before saves kept their own copy) counts them once. Saves made at the same time, through any gateway, can't pass the limit together, and a refused save's new bytes are deleted from the host again. A save whose gateway stops before it is let through is given up after 10 minutes, or 40 where the host may still have been making its bytes, and they are deleted the same way. `null` removes the limit.

A save counts only what the account saved on that host, not the [copies](/snapshots/saved/#two-copies) Kantel keeps there of its snapshots from other hosts; a new copy counts both. So allow for up to twice the limit for each account when you size the disk.

### Memory

Every heartbeat also carries the host's memory, which the host record has as `memory`, `kantel hosts info` prints and the console shows when you open a host's row: the machine's memory (or the smallest limit of the control groups kantel-host runs in), what it keeps for itself (`reserveMiB`) and the rest, for sandboxes (`capacityMiB`); what its sandboxes were given (`reservedMiB`) and what its microVMs count for (`committedMiB`, below); what their guests use (`guestUsedMiB`) and what their Firecracker processes hold of the machine, page cache included (`residentMiB`); and the machine's available memory, swap in use and memory pressure (PSI, the share of the last 10 seconds some task, or every task, waited on memory). Available memory is never more than any of those control groups has left, counting the page cache the kernel can drop there as left, as the machine's available memory does (clean file cache: not tmpfs or shared memory, and not cache still to be written): a larger limit above, such as a slice shared with other services, can have the least. The host reads these figures for each heartbeat even with usage readings off. `mode` says how the host admits sandboxes, `reserved` or `used`, and `state` how short of memory it is: `ok`, `tight`, `refusing` or `critical`. A host that predates this sends none.

### Memory over-commit

By default a host admits a microVM against what sandboxes were given: their sizes, up to `overcommitMemory` times its memory less `reserveMemoryMiB`. A VM given 32 GiB that uses 3 counts as 32. With memory over-commit on (experimental), it counts as what it uses and may soon use instead:

```json
{ "memoryOvercommit": { "enabled": true } }
```

Each running microVM then counts as its peak use in the last `peakWindowMinutes` (what its guest uses, page cache aside) plus headroom, the larger of `headroomMiB` and `headroomPercent` of its size, and never more than its size. One not measured yet counts as `startMiB` plus its headroom, and a template build counts in full. The sum is the host's committed memory. A new microVM is admitted when the host isn't short of memory, what sandboxes are given stays within `maxRatio` times its memory for sandboxes, committed memory with it stays within that memory, and the machine has it available beyond `reserveMemoryMiB` and beyond what running VMs may still grow into. The free memory the host reports to Kantel for placement is the largest microVM it would admit. As that isn't a sum, it also reports what it admits against (the room left under `maxRatio` and for committed memory, and its headroom settings), and Kantel counts each sandbox it places there before the host's next heartbeat the way the host will: its size under `maxRatio`, and `startMiB` plus its headroom of committed memory (a template build its whole size of both). So a burst of creates goes on to another host once this one is full, rather than being refused by it.

With it on, the host also limits the control group it runs in, which its microVMs run in too (on a systemd host, `kantel-host.service`'s): `memory.max` to the machine's memory less a quarter of `reserveMemoryMiB`, unless the group has a limit already, and `memory.swap.max` to 0. However its VMs grow, the machine's other processes keep that much, and no VM's memory is swapped. At the limit, the kernel takes the group's page cache and then ends its largest process, a VM's Firecracker; such a VM stops with the error that the host ran out of memory. The steps below come first, so the kernel doesn't need to.

When sandboxes all want their memory at once, the host acts in steps. It reads the machine's memory every second, and its VMs' every usage reading (5 seconds):

1. Its VMs' balloons report the memory their guests free (free page reporting), so Firecracker gives it back to the machine.
2. `tight`, with less than twice `reserveMemoryMiB` available or memory pressure above 5%: it takes page cache back from the VMs holding the most of it, inflating each one's balloon for a few seconds and then giving the memory back, empty.
3. `refusing`, with less than `reserveMemoryMiB` available, pressure above 20% or the machine swapping (256 MiB more swapped out within a minute): it refuses new sandboxes (`exhausted`) and reports no free memory.
4. `critical`, with less than half `reserveMemoryMiB` available or every task waiting on memory 20% of the time or more, twice in a row (a second apart), or its control group within a quarter of `reserveMemoryMiB` of its limit, the page cache the kernel can drop there counted as room: the guest of the VM holding the most memory now kills its largest process, as its own kernel would when out of memory, so a command running then says the sandbox ran out of memory. Then, every 5 seconds while it stays critical, the next VM holding the most (one asked in the last 10 seconds is left while what it freed comes back, and with every VM asked that recently, the host waits), and every second while the group keeps reaching its limit with less than half `reserveMemoryMiB` of that cache left to drop. A group that has read or written a lot fills with page cache up to its limit, which the kernel drops as its VMs need the room, so that alone isn't short of memory; the VMs' own memory taking the room is, and so is the kernel stalling them to reclaim cache they keep reading back (the pressure). Each of the guard's warnings in the host's log says why it is critical (`why=`: `available`, `pressureFull`, `atLimit` or `groupHeadroom`), with the figures it went by: `availableMiB`, `reserveMiB`, `pressureFull`, `groupMaxMiB`, `groupHeadroomMiB` (the room to the limit), `groupCacheMiB` (the cache it can drop) and `groupLimitHits`. A VM asked twice in a minute that still holds the most, or whose guest doesn't answer, is stopped, with the error that the host ran short of memory. A VM that started or resumed since the last reading counts from its first, and one taking page cache back (step 2), being snapshotted or stopping is still considered. A step against a VM whose sandbox has since been recovered onto a new VM is dropped, never taken out on the new one, and one against a sandbox a stop, snapshot or recovery holds isn't taken or waited for: the next step passes that VM over for 5 seconds.

Every VM's Firecracker process is also the machine's own out-of-memory killer's first choice (`oom_score_adj` 500, set as it starts, over-commit on or off), so the host's own processes are left while a VM can be ended instead. A VM the kernel ends that way stops with the error that the host ran out of memory, from the kernel's log, also when it happens while kantel-host restarts. The service keeps running past it (`OOMPolicy=continue` in its systemd unit): by default systemd fails a unit whose process the kernel kills for memory and restarts kantel-host, which dropped its connection to Kantel for the loss of one VM. A host installed before this reads its unit at start and, where it is the one an earlier release installed, unchanged, brings it up to date itself.

By default nothing else stops a host whose guests fill the memory they were given (CI runners do, with page cache) from running out: with `overcommitMemory` 1.5, a host of 128 GiB admits about 168 GiB of sandboxes. For such work, set `overcommitMemory` to `1`, or turn memory over-commit on so the steps above act first.

| Setting | Default | What it does |
| --- | --- | --- |
| `enabled` | `false` | Turns it on. Needs usage readings (`usageIntervalSeconds` not below 0) |
| `maxRatio` | `2.5` | The most sandboxes may be given, as a multiple of the memory for sandboxes |
| `headroomMiB`, `headroomPercent` | `1024`, `25` | A VM's headroom: the larger of the two |
| `peakWindowMinutes` | `10` | How far back a VM's peak counts |
| `startMiB` | `1024` | What a VM not measured yet counts as using |
| `reclaim` | `true` | Whether step 2 happens |
| `outOfMemory` | `true` | Whether step 4 happens. Off, a host that runs out relies on the guests' own out-of-memory killers and the balloons' |

Turning it on makes the host's templates again once, as their balloons report free pages from then on; a user template's snapshot made before is booted afresh rather than restored (as after a Firecracker or kernel update, a few seconds rather than a few hundred milliseconds, until the template is built again), as is one made with it on once it is turned off. On a host where it is off, the memory figures are reported all the same.

### Top processes

A running microVM's busiest processes aren't part of the readings: Kantel asks for them only when something wants them, such as the console's metrics dialog, which asks every 10 seconds while it's open (`GET /v1/sandboxes/{sandboxId}/processes`, which needs the `exec` scope, as running `ps` would). The host passes the request to the guest's agent, which reads `/proc` twice half a second apart and answers the busiest processes by CPU, then memory: each one's PID, command line (up to 1 KiB of it), CPU as a share of one vCPU (150% is one and a half) and resident memory. Nothing is kept.

An isolate's processes aren't listed: an account's isolates share one runtime, so its processes are the other isolates' too. A host that predates this doesn't say it can list processes, and Kantel doesn't ask it. A microVM whose guest agent predates this (one booted on an older image, or resumed from a snapshot taken before) can't answer either, until it boots on a current image. For each of these the API answers `not_supported` and the console says the sandbox's host can't list its processes yet.

## Where sandboxes go

Kantel picks a host when a sandbox is created. A host can take the sandbox if it is connected, not draining or revoked, runs the sandbox's type, offers its size, has every label the sandbox asks for, and has the memory and disk free. Among those, Kantel prefers, for an isolate, a host already running the account's isolates, then the most free memory, then the lowest load.

Once placed, a sandbox stays on its host. Stop, start, resume and fork all happen there. A sandbox made from a saved snapshot can go on any host of the snapshot's pool: one holding it with room first (the host it was saved on, or one with a copy), preferring a host whose copy restores the snapshot's memory. With none, another host in the pool fetches the snapshot from a holder first, its disk only unless its memory also restores there, and the sandbox starts there once it has. The sandbox's `startup` then says how long the fetch took (`fetchMs`), and, for a snapshot with memory, whether the memory was restored (`restoredMemory`); one that wasn't booted on the snapshot's disk. That needs hosts that sync snapshots (current `kantel-host`, in a pool with sync on), and a saved snapshot made on such a host: older ones stay on the host they were saved on and its copies.

To keep a sandbox on certain hosts, give the create `hostLabels`. The host must have every label:

```sh
curl -s -X POST "$KANTEL_URL/v1/sandboxes" \
  -H "authorization: Bearer $KANTEL_API_KEY" -H "content-type: application/json" \
  -d '{"type": "microvm", "hostLabels": {"zone": "ams"}}'
```

To put it on one host, give the create `host`, the host's ID or name. A super-admin may name any host; anyone else may name one of the account's [own hosts](/own-hosts/), and naming any other host answers `not_found`. When that host is offline, draining, doesn't run the type or lacks a label in `hostLabels`, the create answers `503` `unavailable` with `details.reason` `host_unavailable`, rather than placing the sandbox elsewhere. From the command line, and in the console's New sandbox under Host:

```sh
kantel create --type microvm --on builder-1
kantel create --type microvm --host-label zone=ams
kantel list --on builder-1
```

A sandbox's `hostId` and `hostName` say where it runs, as `kantel info` and its page in the console do. A super-admin is shown every sandbox's host; anyone else is shown it when it is one of the account's own hosts. `kantel list --on <host>` (the API's `host` query) lists only the sandboxes on one host. When no host can take a sandbox, Kantel says why: the create answers `503` with `unavailable` and `details.reason` `no_host_with_labels` when no host has the labels, and a sandbox whose matching hosts are all full goes to `error` with `placementReason` `insufficient_capacity`. [When it can't be placed](/sandboxes/lifecycle/#when-it-cant-be-placed) lists them.

A host offers three microVM sizes unless its settings say otherwise:

| Size | vCPUs | Memory | Disk |
| --- | --- | --- | --- |
| `small` | 1 | 1 GiB | 10 GiB |
| `default` | 4 | 2 GiB | 20 GiB |
| `large` | 4 | 8 GiB | 50 GiB |

A create can also ask for any vCPUs and memory with `resources`, such as `{"type": "microvm", "resources": {"vcpus": 3, "memoryMb": 6144}}`. A shape that matches a size goes as that size; any other goes only to a host whose `kantel-host` makes custom shapes. Its disk is the smallest size's with at least its memory, unless it asks for one or starts from a snapshot, which keeps that snapshot's disk; the sandbox's `resources` say what it got. A snapshot that holds its sandbox's memory (a pause) restores only into the machine it was taken of, so a create from one leaves `resources` and `size` out, or asks for that machine; another is refused (`invalid`) before anything is made. `GET /v1/sandbox-shapes` says what the hosts you may use offer.

A microVM's disk can be chosen apart from its vCPUs and memory: `resources.diskGb`, with them or alone (`{"type": "microvm", "size": "large", "resources": {"diskGb": 60}}`), or `kantel new --type microvm --disk 60`. A host gives a disk off its sizes from `microvm.minDiskGiB` to `microvm.maxDiskGiB`, and only when it has that much disk free; `GET /v1/sandbox-shapes` says the range (`microvm.diskGb`), at most the most disk any host you may use had free when it last said. A host keeps a sandbox's disk through a stop, a start and a fork, and a disk is never shrunk.

Hosts keep no warm microVMs waiting for a create, hosted or self-hosted: an idle VM holds its memory, and the machine may be doing other things. A create restores a template snapshot from the host's disk instead, in a few hundred milliseconds. A host keeps one template per vCPU count, whatever the memory and disk: a sandbox restored from it is given the rest of its memory (virtio-mem) and has its disk grown. The host makes the sizes' counts in the background when it starts, about a gigabyte of disk each; the first create of another count boots from scratch, in a few seconds, while that count's template is made for the next. Once one is made, the host removes any template it kept per size (an update from a version before these), as no create uses them. With `microvm.sharedTemplate` set to `false` in the settings file, a host keeps a template per size instead, made the first time the size is asked for, and a shape off the sizes always boots from scratch. `KANTEL_COMPUTE_POOLS`, which once set warm pools, is ignored with a warning. A `kantel-host` from before then is told to keep none, so it makes no more. It can't end a warm VM it already has: its next create of that size takes it, and updating the host (the new version clears them when it starts) ends the rest.

An isolate's `resources` is its memory alone, 128 to 512 MB in steps of 64 (256 by default); it shares its account's VM's CPU. A host whose `kantel-isolate` says so holds each isolate to it, its heap, ArrayBuffers and WebAssembly memory together, and `GET /v1/sandbox-shapes` says `isolate.enforced: true` when every host your isolates may go to does. A host from before only records it. Either way the account's VM's memory is the limit its isolates share.

## Update a host

The control plane checks Kantel's latest `kantel-host` release about once an hour. The console's **Hosts** page marks a host that runs an older version **Out of date** and counts those hosts over the table. To update one, choose **Update to** *version* from the host's **⋯** menu. The host downloads that release, [checks who built it](#what-an-update-checks) and restarts on it. The row shows **Updating to** *version* until the host connects on the new version, usually within seconds. Its sandboxes keep running, but SSH sessions, terminals and port connections to them through Kantel drop while the host reconnects. `kantel-admin host update <hostId>` and `POST /v1/admin/hosts/{hostId}/update` do the same, and an account's own hosts are updated with `POST /v1/hosts/{hostId}/update`.

Nothing updates on its own this way: a host moves only when someone asks. A host that is offline can be updated once it's back. A host on a newer prerelease or its own build isn't marked. To read the latest release from a mirror, set `KANTEL_HOST_RELEASES` to a URL that answers `{"tag_name": "v0.4.2"}` or `{"version": "0.4.2"}`; set it to `off` to stop checking.

### Check for updates now

To see a release that came out within the hour, choose **Check for updates** on the **Hosts** page (a super-admin's, for the deployment's hosts). The control plane reads the latest release again at once, and hosts behind it show **Update to** straight away. `kantel-admin host check-for-updates` and `POST /v1/admin/hosts/check-for-updates` do the same. Every replica of the control plane sees the check through its database and reads again within about 10 seconds. One check every 30 seconds is all that's made: within that, a check answers what the last one found. A check never names a version, and the control plane only trusts what it reads from the release itself.

Kantel's release workflow asks app.kantel.dev for a check as it publishes a release, so hosted users see it within a minute. A self-hosted control plane can be told the same way, from a release hook or a scheduled job of your own: set `KANTEL_RELEASE_CHECK_TOKEN` on the control plane to a secret of at least 32 characters, then call

```sh
curl -fsS -X POST -H "Authorization: Bearer $KANTEL_RELEASE_CHECK_TOKEN" https://kantel.example.com/v1/hosts/releases/check
```

It answers `{"checked": true, "latestVersion": "0.4.2"}`, or `"checked": false` within 30 seconds of the last check. Without the setting the control plane refuses these calls (403), and a wrong token is a 401. Either way it still reads the release every hour.

On the machine itself:

```sh
sudo kantel-host update                  # the latest release
sudo kantel-host update --version 0.2.0  # or a given one
```

`update` downloads the release's binary for the machine, [checks who built it](#what-an-update-checks), replaces `/usr/local/bin/kantel-host` and restarts the service. `--url` takes a binary from elsewhere instead, checked the same way, and one ending `.gz` is unpacked. `--unverified` installs one without checking who built it, such as your own build. Running sandboxes keep running through the restart, and the new agent takes them over.

To have hosts update themselves, set the version you want on the control plane:

```sh
kantel-admin config set KANTEL_HOST_VERSION=0.2.0 --apply
```

Every connected host on another version then fetches that version from Kantel's GitHub Release, [checks who built it](#what-an-update-checks), and restarts into it. To serve the binaries yourself, also set `'KANTEL_HOST_UPDATE_URL=https://downloads.example.com/{version}/kantel-host-{os}-{arch}'`. A host fetches that URL, with `{os}` as `linux` and `{arch}` as `amd64` or `arm64`, and checks it the same way: a copy of Kantel's own binary passes from anywhere, and a build of your own needs `"allowUnverifiedUpdates": true` in each host's settings file. `kantel-admin host list` and the console show the version beside each host that hasn't moved yet. With `KANTEL_HOST_VERSION` set, the console marks any host on another version, an older pin included, and its **Update to** moves the host to that version. To keep a host where it is, set `"autoUpdate": false` in its settings file. That stops only the automatic move, not an update someone asks for.

### What an update checks

A host installs an update only if all of these hold, and otherwise stays on the version it has and says why:

- **Kantel's release workflow built it.** GitHub attests every file that workflow releases, in Sigstore's public log. The host reads the attestation released beside the file it downloaded, or asks GitHub for it, and checks it with `cosign`: the certificate must be the release workflow's, on Kantel's main branch, and the attestation must name that exact file as `kantel-host` for the host's architecture. `SHA256SUMS` alone couldn't show this, since it is published beside the binary.
- **It matches the release's `SHA256SUMS`**, when it comes from Kantel's GitHub Release.
- **It runs, and is the version asked for.**

The host does this itself, so neither the control plane nor whoever serves the file can have it install something else. It doesn't stop a move to an older release that Kantel did build, which is how a host is rolled back.

The check needs outbound HTTPS to `github.com` and `api.github.com`, the hosts GitHub redirects downloads to, and Sigstore's `tuf-repo-cdn.sigstore.dev`. The first one also downloads `cosign` (about 140 MB) into `/var/lib/kantel-host/bin`, checked against a SHA-256 built into `kantel-host`. A release from before the attestation was released with it, or a mirror without `attestation.sigstore.json` beside the binary, has the host ask GitHub's API, which answers 60 such requests an hour from one address: update a large number of hosts behind one address in batches then.

When the check can't be made, nothing changes on the host, and the update can be asked for again. The console's Hosts page marks a host whose last update failed, and shows why when you open it. To go ahead without it, on the machine:

```sh
sudo kantel-host update --version 0.2.0 --unverified
```

Running the [install script](#get-kantel-host-and-the-images) again works too. It [checks who built the binary](#what-the-installer-checks) in its own way, with what the machine has.

Hosts on a version from before this check update to a newer one as they always have, and check from then on.

## Drain, revoke and remove

```sh
kantel-admin host drain host_u7nfa06bgsim          # no new sandboxes; --undo takes it back
kantel-admin host evacuate host_u7nfa06bgsim --wait  # drain it and move its sandboxes off
kantel-admin host revoke host_u7nfa06bgsim --yes   # its credential stops working
```

Draining stops new sandboxes going on a host, and the ones already there keep running. To update, resize or retire a host without anyone losing a sandbox, move its sandboxes off: `host evacuate`, or **Move sandboxes off** in a host's menu on the console's **Hosts** page, drains it and moves each running, stopped and paused sandbox to another host in its pool, two at a time. Each moves as `kantel move` does by default: with its memory where the two hosts' CPU and runtime match, restarted otherwise, and a stopped one boots on its new host. One that can't move is skipped with the reason: an isolate, one whose create named the host, one in error, or one no other host in its pool can take. It carries on through a control plane restart; `host evacuation <id>` and the host's row show how far it has got, and undraining the host stops it once the moves under way finish. Revoking closes its connection and refuses its credential, so its sandboxes can't be reached until it joins again with a new token. Removing a host on the console's **Hosts** page revokes it.

To take `kantel-host` off the machine:

```sh
sudo kantel-host uninstall                 # stop the service and its microVMs, and keep the files
sudo kantel-host uninstall --purge --yes   # and delete sandboxes, snapshots, images, settings and the binary
```

`--purge` can't be undone, so it needs `--yes`: without it, `uninstall` says what it would delete and changes nothing.

Uninstalling doesn't tell the control plane, so revoke the host as well.

## The settings file

`/etc/kantel-host/config.json` holds the host's registration and settings. Restart the service after changing it, with `sudo systemctl restart kantel-host`. The settings you're most likely to change:

| Setting | Default | What it does |
| --- | --- | --- |
| `egress` | `open` | A sandbox's network when its account has no [proxy settings](/sandboxes/egress-proxy/) turned on: `open` (through the egress proxy, with no rules), `proxy`, or `none` (no network at all) |
| `egressAllowCIDRs` | none | Private ranges the egress proxy may connect to anyway, such as `["192.168.10.0/24"]` for a package mirror on your network. Bucket mounts reach their store under the same rule, so a MinIO on your network needs its range here. Cloud metadata addresses, such as `169.254.169.254`, are refused whatever you list |
| `mountCacheMiB` | `10240` | The host's read cache for bucket and manifest mounts (experimental), on disk in `mountCacheDir` (default `<root>/mount-cache`) and shared by every sandbox on the host; the least recently read goes first. `-1` turns bucket mounts off |
| `proxyDataPath` | `false` | What `--proxy-data-path` sets |
| `injectGuestAgent` | `false` | What `--inject-guest-agent` sets: `sandboxImage` may be [any Linux image](/sandboxes/custom-images/) |
| `proxyPort` | `3129` | The egress proxy's port, on each sandbox's gateway address |
| `subnet` | `10.231.0.0/16` | Where sandboxes' addresses come from. Each microVM gets a `/30` of it |
| `tiers` | what the machine can run | `["microvm"]`, `["isolate"]` or both |
| `overcommitMemory` | `1.5` | How much more memory running sandboxes may be given than the host has, as a ratio. Restored sandboxes share their template's unchanged memory |
| `reserveMemoryMiB` | 2048 or a tenth of the memory, whichever is more | Memory kept for the host's own processes, never given to sandboxes. The host has its memory less this for sandboxes |
| `memoryOvercommit` | off | Admit microVMs by the memory they use rather than what they were given. Experimental; see [Memory over-commit](#memory-over-commit) |
| `templateRegistry` | none | The registry the host pulls templates' base images from, by digest, such as `ghcr.io/lleverage-ai`. Without it, the host makes templates only from its own sandbox image, and refuses a template whose base is a published digest. Templates are experimental (`KANTEL_TEMPLATES`) |
| `templateBuilder` | off | Builds templates' custom images (a Dockerfile, or an image reference) in a build microVM whose only network is the egress proxy, never with the host's Docker. `{ "registries": ["registry-1.docker.io", "auth.docker.io", "production.cloudflare.docker.com"] }` names the registries, and the hosts their blobs redirect to, a build may reach besides what the template's egress rules allow. Needs `injectGuestAgent`. See [Custom images](/sandboxes/custom-images/#a-templates-custom-image). Experimental |
| `autoUpdate` | `true` | Whether the control plane may move the host to another version |
| `allowUnverifiedUpdates` | `false` | Install updates without [checking who built them](#what-an-update-checks), for hosts you serve your own builds |
| `usageIntervalSeconds` | `5` | How often the host sends its and its sandboxes' usage, up to `300`. Unset, a host with nothing running sends its own once a minute. Below `0`, never |
| `requireConfinedVMs` | `true` on a new install, else `false` | Refuse to start where VMs' processes [can't be confined](#what-each-vms-process-can-reach), rather than run them as `kantel-host` itself |
| `keepForkSnapshots` | `false` | Keep the snapshot a running microVM's fork is made from as one of its source's automatic snapshots, its disk copied into the fork. By default the fork takes that snapshot's disk, one copy of the disk fewer, and the snapshot, which nothing restores again, is deleted once the fork has started |
| `microvm.sharedTemplate` | `true` | One template snapshot per vCPU count, serving every memory and disk, rather than one per size (see above) |
| `microvm.minDiskGiB` | the smallest size's disk | The least disk a create may ask for apart from its size (`resources.diskGb`). Less than the smallest size's boots from scratch, as the templates are made with that |
| `microvm.maxDiskGiB` | `1024` | The most disk a create may ask for apart from its size, at most `4096` |
| `bundleCacheMiB` | `10240` | The bundle images the host keeps for bundle mounts (experimental) that no sandbox uses now, in MiB, under `bundleCacheDir` (default `/var/lib/kantel-host/bundles`). Images in use are never removed. `-1` turns bundle mounts off |
| `bundleDrives` | `8` | How many different bundles one microVM can mount, at most 12. Every microVM has that many empty read-only drives for them |

<!-- Sources (00d22cc): apps/selfhosted/src/gateway/compute.ts:1-45,100-140, deploy/compose/compose.yaml:325-340, packages/admin/src/admin.ts:404-430. (5be456c): apps/host/cmd/kantel-host/install.go:30-190,366-460,600-660, apps/host/cmd/kantel-host/main.go:60-215, apps/host/cmd/kantel-host/manifest.go, apps/host/internal/hostinfo (Checks), apps/host/internal/agent/config.go:20-120, apps/host/internal/agent/conn.go:194-210, apps/host/internal/microvm/microvm.go:55-60, apps/host/guest/README.md, apps/host/guest/rootfs.sh, packages/hosts/src/scheduler.ts:1-115, packages/hosts/src/service.ts:300-340, packages/compute/src/service.ts:334-347, packages/api/src/compute-schema.ts:391-395, apps/selfhosted/src/gateway/compute.ts:15-40,183-190, deploy/compose/compose.yaml:325-338 -->
