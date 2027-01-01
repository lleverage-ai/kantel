---
title: The admin command
description: kantel-admin installs and upgrades a self-hosted Kantel, changes its settings, reads its first compute key, and adds, drains and revokes the Linux hosts that run its sandboxes.
---

`kantel-admin` is for whoever runs a self-hosted Kantel. It does what [Install Kantel](/self-hosting/install/) does by hand: it runs the installer, edits the stack's settings, reads the first compute key and manages hosts. Using sandboxes is the [`kantel` command's](/tools/cli/) job.

## Install it

It is one binary, with nothing else to install. It isn't on npm: each of Kantel's [GitHub Releases](https://github.com/lleverage-ai/kantel/releases) carries it as `kantel-admin-<os>-<arch>`, for Linux and macOS on x86_64 (`amd64`) and arm64. These lines install it for a Linux x86_64 server, and work in bash, zsh and fish:

```sh
sudo curl -fsSLo /usr/local/bin/kantel-admin https://github.com/lleverage-ai/kantel/releases/latest/download/kantel-admin-linux-amd64
sudo chmod 755 /usr/local/bin/kantel-admin
kantel-admin version
```

Run the same lines again to update it. The [`kantel` command's installer](/tools/cli/#install-it) installs `kantel-admin` too with `--admin` (`curl -fsSL https://kantel.dev/cli.sh | sh -s -- --admin`), for you alone in `~/.local/bin`; `sudo` doesn't look there, so for `sudo kantel-admin host join` use the lines above. kantel.dev has each release's checksums (`https://kantel.dev/releases/v0.17.1/SHA256SUMS`), and `gh attestation verify /usr/local/bin/kantel-admin --repo lleverage-ai/kantel` checks that Kantel's release workflow built it. `kantel update` updates `kantel-admin` too where it is beside `kantel`. To build it yourself instead, run `go build -o kantel-admin ./cmd/kantel-admin` in `apps/cli` in a clone of the repository.

## Set up a control plane

```sh
kantel-admin install --email you@example.com
kantel-admin status
```

`install` downloads [kantel.dev/install.sh](https://kantel.dev/install.sh) and runs it, passing on `--email`, `--ref`, `--repo`, `--tarball` and `--no-open`, and anything after `--`. `upgrade` runs it with `--upgrade`, which keeps your settings and data. `KANTEL_INSTALLER_URL` runs another copy of the installer, such as a path in a checkout.

`status` says whether the console answers, how many of the stack's services are running, and whether sandboxes run on your hosts or the built-in stand-in, and whether `KANTEL_SEAL_STORED_SECRETS` has [stored secrets encrypted](/self-hosting/install/#your-own-settings). It exits 1 when the console doesn't answer.

Both find the install in `~/.kantel`; `--home` or `KANTEL_HOME` says otherwise.

## Change settings

The stack's settings are in `~/.kantel/src/deploy/compose/.env` (the table in [Your own settings](/self-hosting/install/#your-own-settings) lists them).

```sh
kantel-admin config list
kantel-admin config set KANTEL_PUBLIC_URL=https://kantel.example.com --apply
kantel-admin config unset KANTEL_SMTP_URL
```

`config list` shows secrets as `(set)`. `set` and `unset` change the lines in place. A change takes effect when the stack restarts with it: `kantel-admin apply` does that (`docker compose up -d --wait`, which recreates only the containers whose settings changed, and downloads nothing), and `--apply` does it straight after the change.

## The first compute key

```sh
kantel-admin bootstrap-key --save
```

The compute API is always on. `bootstrap-key` prints the compute API's first key, `computeKey` in the gateway's bootstrap file; with `--save` it checks the key and saves it, with the local URL, where `kantel login` would, so `kantel` and `kantel-admin` both use it. That key has every scope, `hosts:admin` too: keep it to yourself and give people, scripts and agents [keys of their own](/accounts/api-keys/#create-a-key).

## Add hosts

A host is a Linux machine with `/dev/kvm` that runs `kantel-host` (Firecracker microVMs and V8 isolates). It dials out to the control plane, so it needs no open port. A host on the control plane's own machine joins at its local address, `http://127.0.0.1:58090`; a host anywhere else has to reach the control plane's public URL, so set that first. [Hosts](/hosts/) covers what a machine needs and what the install does.

```sh
kantel-admin compute enable --public-url https://kantel.example.com --apply   # only for hosts on other machines
kantel-admin host add --name builder-1 --label zone=ams
```

**Add host** in the console, under **Admin**, **Hosts**, makes the join command too, and a fresh install's **Sandboxes** page has it until the first host joins.

`host add` makes a one-use join token (an hour unless `--expires-minutes` says otherwise) and prints the command to run on the machine as root:

```text
curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url https://kantel.example.com --token kth_...
```

That runs the host installer from Kantel's latest release, which downloads `kantel-host` for the machine, checks it against the release's `SHA256SUMS` and runs `kantel-host install`. It pastes into bash, zsh and fish alike.

`sudo kantel-admin host join --url https://kantel.example.com --token kth_...`, on the machine, does the same as the printed command (`KANTEL_HOST_INSTALLER_URL` runs another copy of the installer). With `--ssh root@builder-1`, `host add` runs the command on the machine for you over SSH. Arguments after `--` go to `kantel-host install`, such as `-- --tiers isolate --isolate-runtime native` on a machine without KVM (for trusted code only).

`host run -- <command>` runs any other command of the `kantel-host` installed on the machine you're on: `doctor`, `status`, `update`, `uninstall`.

## Look after hosts

```sh
kantel-admin host list
kantel-admin host info host_6t5r4e
kantel-admin host drain host_6t5r4e      # no new sandboxes; --undo takes it back
kantel-admin host evacuate host_6t5r4e --wait   # drain it and move its sandboxes off
kantel-admin host revoke host_6t5r4e --yes
```

`host list` shows each host's state, its agent's version (and a newer one when there is), the sandbox types it runs and how many sandboxes it has. Draining a host stops new sandboxes going on it; the ones there keep running. `host evacuate` drains it and moves each sandbox to another host in its pool, two at a time, skipping those that can't move with the reason, so it can be updated or retired; `host evacuation <id>` shows how far it has got. Revoking it revokes its credential and closes its connection: its sandboxes keep their disks but can't be reached until it joins again with a new token.

The control plane signs the grants hosts fetch [sticky disk](/sandboxes/sticky-disks/) versions from each other with a key of its own. `kantel-admin grant-key show` prints it, and `kantel-admin grant-key rotate` replaces it, if you think it has leaked: hosts get the new key at once, it signs grants from 3 minutes later, and hosts accept the old one for 16 minutes after that, so fetches under way finish.

The host and grant key commands call the [hosts API](/api/reference/hosts/) and need a key with `hosts:admin`. They take the same settings as `kantel`: `--url` and `--key`, `KANTEL_URL` and `KANTEL_API_KEY`, or the file `kantel login` (or `bootstrap-key --save`) writes. Every command takes `--json`.
