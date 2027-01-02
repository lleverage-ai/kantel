---
title: Self-host quick start
description: Run all of Kantel yourself, from nothing to a microVM you can open a shell and a desktop in. Install the control plane, add the machine as a host with the command the console shows, sign the kantel command in, then start, use and delete your first sandbox.
sidebar:
  badge:
    text: Experimental
    variant: caution
---

:::caution[Experimental]
Hosts, the compute API and its commands may still change. Expect the steps to get shorter.
:::

This page runs the whole of Kantel on a Linux machine of your own, with nothing on kantel.dev: the control plane and one host, on the same machine, then a first microVM. To use separate machines, see [Hosts](/hosts/). To use the hosted control plane at app.kantel.dev instead, see [Quick start](/quickstart/).

## What you need

- A Linux machine on x86_64 or aarch64, with `/dev/kvm` and root. Bare metal works, and so does a cloud VM that has nested virtualisation turned on. Plan for at least 20 GiB of free disk and 4 GiB of memory.
- Docker with the Compose v2 plugin, for the control plane. See [Install Kantel](/self-hosting/install/#what-you-need).
- `curl`.

## 1. Install the control plane

```sh
curl -fsSL https://kantel.dev/install.sh | sh
```

It builds and starts the control plane, which takes a few minutes the first time, then prints where everything is. Open the console at <http://127.0.0.1:58090/> and sign in with the address the installer printed: select **Email me a code**, and read the code in the mailbox at <http://127.0.0.1:58025/>.

If the machine is a server you reach over SSH, forward both ports from your own computer first, and keep that open: `ssh -L 58090:127.0.0.1:58090 -L 58025:127.0.0.1:58025 your-server`. [Install Kantel](/self-hosting/install/) has the installer's options, and how to send the codes to a real inbox.

## 2. Add the machine as a host

Sandboxes run on hosts, and this machine can be one. The console's **Sandboxes** page, where you land, shows the command, with a one-time token in it. Keep **The machine Kantel runs on** selected, and run it on the machine:

```sh
curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url http://127.0.0.1:58090 --token kth_…
```

It installs the host agent, `kantel-host`, as a systemd service, and downloads Firecracker and the sandbox images (about 1 GB). It checks who built `kantel-host`, and the SHA-256 of everything else it downloads. The console says when the host has joined. Until then the token isn't wasted: the installer checks the machine before it uses it, so if something is missing, put it right and run the same command again. [Hosts](/hosts/#check-a-machine) explains each check, and how to run them alone first.

## 3. Install the CLI and sign in

```sh
curl -fsSL https://kantel.dev/cli.sh | sh -s -- --admin
kantel login --url http://127.0.0.1:58090
```

The first line installs two commands in `~/.local/bin`, with no sudo, and works in bash, zsh and fish: `kantel` drives sandboxes, and [`kantel-admin`](/self-hosting/admin-cli/) looks after the control plane and its hosts. `kantel login` prints a code and opens the console to approve it: check that the two match, and select **Approve**. It remembers the address, so later commands don't need it. Over SSH, open the address it prints in the browser on your own computer.

## 4. Your first sandbox

```sh
kantel new --name first
```

```text
Created sbx_4kq9x2mt (first): microvm, 4 vCPU, 2 GB memory, 20 GB disk, running.
  Run a command:  kantel exec first -- echo hello
  Open a shell:   kantel ssh first
  Auto-stop:      in 1h; to keep it on: kantel extend first 4h, or never
  Stop it:        kantel stop first
```

The default sandbox is Ubuntu 26.04 with Docker, an Openbox desktop, Chromium and SSH. Run commands in it, open a shell, and look at its desktop:

```sh
kantel exec first -- uname -a
kantel ssh first
kantel desktop first
```

`kantel ssh` makes a key pair, lets it in and connects through the control plane's relay. `kantel desktop` opens the sandbox's desktop in your browser. Neither needs an open port on the host or the sandbox. See [SSH](/sandboxes/ssh/) and [Desktop and browser](/sandboxes/desktop-and-browser/).

The sandbox reaches the internet through its host's [egress proxy](/sandboxes/egress-proxy/), which you can limit to named sites.

It stops by itself after an hour, which ends whatever runs in it but keeps its disk. `kantel extend first 4h` gives it four hours from now, `kantel extend first never` turns that off, and `kantel resume first` starts it again.

When you're done:

```sh
kantel stop first            # keep its disk
kantel delete first --yes    # or delete it for good
```

## Without the console

With no browser to hand, do steps 2 and 3 in the terminal instead:

```sh
curl -fsSL https://kantel.dev/cli.sh | sh -s -- --admin
kantel-admin bootstrap-key --save
kantel-admin host add --name host-1
```

`bootstrap-key --save` signs both commands in with the deployment's first API key, which can do everything, so keep it to yourself. `host add` prints the command of step 2, to run as root. Then go on to [step 4](#4-your-first-sandbox).

## If something doesn't answer

| What you see | What to do |
| --- | --- |
| The console doesn't open, or `kantel` can't reach Kantel | `kantel-admin status` says whether the control plane runs, and `kantel-admin apply` starts it again |
| `you aren't signed in to https://app.kantel.dev` | `kantel` is looking at the hosted service. Sign in to yours: `kantel login --url http://127.0.0.1:58090` |
| The host installer stops at a check | Put right what it names and run the same command again. [Check a machine](/hosts/#check-a-machine) explains each check |
| The host doesn't show as joined | `sudo kantel-host doctor`, then `sudo journalctl -u kantel-host` |

## Next

- [Hosts](/hosts/): more machines, labels, where sandboxes go, updates and removing a host.
- [Egress proxy](/sandboxes/egress-proxy/): allow and deny lists, rules for one environment or sandbox, and your own upstream proxy.
- [Environments and protected variables](/sandboxes/environments/): give sandboxes credentials they can use but never read.
- [Command line](/tools/cli/): everything `kantel` does.
- [Install Kantel](/self-hosting/install/#your-own-settings): sign-in email, a TLS address and the other settings.

<!-- Sources (5040e8449): apps/site/public/install.sh, apps/host/install.sh, apps/host/cmd/kantel-host/install.go, apps/cli/install-cli.sh, apps/cli/internal/kantel/auth.go (login), apps/cli/internal/admin/stack.go (bootstrap-key), apps/cli/internal/admin/hosts.go (host add), packages/ui/src/compute/first-run.tsx and hosts/host-join.tsx (the console's command), packages/ui/src/compute/console-access.ts (who is shown it). -->
