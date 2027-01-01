---
title: Your own hosts
description: Add a Linux machine of your own to your personal account or an organisation, so that account's sandboxes run on it, through a hosted or self-hosted Kantel with no inbound port.
sidebar:
  badge:
    text: Experimental
    variant: caution
---

:::caution[Experimental and off by default]
A deployment serves account hosts only with `KANTEL_ACCOUNT_HOSTS=experimental`. Otherwise their routes answer `not_supported`. The commands and the API may still change.
:::

Bring your own machines. You add a Linux machine to your personal account or an organisation you administer. From then on, that account's new sandboxes run on it, and no other account's sandboxes ever do. The machine runs `kantel-host` (see [Hosts](/hosts/)), which dials out to Kantel over a WebSocket and keeps that connection open. It needs no inbound port, so it can sit behind NAT, at home, or on a private network such as a Tailscale tailnet, as long as it can reach Kantel over HTTPS.

It works the same way on a self-hosted control plane and on a hosted one such as `https://app.kantel.dev`. The CLI talks to the Kantel API, and the API acts as the gateway to your hosts over the connections they opened.

## Add a machine

You need `account:admin` in the account: you own your personal account, and an organisation's owners and admins have it. You don't need to be the deployment's super-admin.

In the console, open **Settings**, then **Hosts**, and choose **Add a host**. From the CLI:

```sh
kantel hosts add my-laptop                  # into your personal account
kantel hosts add build-box --account acc_…  # into an organisation
```

It prints a one-line command with a one-use `kth_…` token that is valid for an hour (`--expires <minutes>` changes this). Run that command on the machine as root:

```sh
curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url https://app.kantel.dev --token kth_…
```

It checks the machine, installs `kantel-host` and the sandbox images, registers with the token and starts the service. The token works once. If someone else tries to use it, they get a 403. It also stops working if whoever made it leaves the organisation, or is no longer an admin of it, before the host joins.

To look first, put `--check` after `--` to only run the machine's checks, which exit non-zero unless it can run sandboxes, or add `--dry-run` to the command to print every download, file, unit and command the install would make, changing nothing and leaving the token unused. If the install stops part way, run the same command again: it carries on, and doesn't use the token twice. See [Hosts](/hosts/#check-a-machine).

## Where sandboxes go

| The account has… | Its new sandboxes go on |
| --- | --- |
| an online host of its own | its own hosts, by the usual [placement](/hosts/#where-sandboxes-go) (labels, capacity) |
| no online host of its own (none added, all drained, or all offline) | the deployment's shared hosts, those the super-admin joined, if it has any and the account may use them |

To choose the host yourself, pick it under Host in the console's New sandbox, or `kantel create --on <host>` with its name or ID; a sandbox's page and `kantel info` say which of your hosts it is on, and `kantel list --on <host>` lists what runs on one. Another account's hosts never qualify. A sandbox stays on the host it started on, and so do its snapshots: starting, resuming, recovering or forking it uses that host even after the account adds another (a drained host still takes back what it holds). When its host can't be used, the call fails with `unavailable` rather than moving the sandbox elsewhere on an empty disk. That includes switching account hosts off: a host's sandboxes wait for it to come back. A sandbox made from a host's snapshot whose create failed keeps that snapshot, and starting it again makes it from that snapshot. While account hosts are off, revoking one of these hosts is refused (`unavailable`), because their credentials are kept by that part of the deployment. Sandboxes on a host are stopped at their auto-stop time even if they're only being used over SSH.

## Look after your hosts

```sh
kantel hosts list               # your account's hosts, revoked ones included
kantel hosts info builder-1      # one of them, by name or ID: state, version, capacity, sandboxes
kantel hosts drain builder-1     # no new sandboxes there; running ones carry on
kantel hosts drain builder-1 --off # take new sandboxes again
kantel hosts rm builder-1 --yes  # revoke its credential and close its connection
```

Deleting a sandbox on one of your hosts deletes it there. While its host is offline, the delete fails with `unavailable`, since its disk may still be on the host. Kantel remembers the delete and finishes it once the host is back, or once the host [counts as lost](/sandboxes/lifecycle/#when-its-host-is-lost), and never makes the sandbox again elsewhere. If you remove the host first, deleting the sandbox writes it off. A sandbox whose delete failed after its host had already deleted it (the host's connection dropped before it answered, say) is left in `error`; deleting it again asks its host once more and finishes, so the host can then move to another pool.

Asking for a host in another account gives `not_found`, so nobody can learn whether a host exists. Once a host is removed, `kantel-host` stops and doesn't retry, and Kantel can't delete anything more there: what the host held stays on the machine's disk until you wipe it with `sudo kantel-host uninstall --purge --yes`. Deleting your account removes its hosts, after deleting its snapshots, template caches and sticky disks from them. A host that is offline has a day to come back for that. After it, the host is removed anyway, and what it held stays on the machine's disk for you to wipe. `kantel host <id> <port>` (singular) is a different command: it gives a sandbox's port a URL.

## Pools

An account's hosts are in pools, each host in exactly one. Every account starts with a pool named `default`, which its hosts join unless their token names another, so an account with one pool sees no change. Pools are the boundary that sharing data between hosts will keep to (see the disk store's design), so a CI pool and a pool for agent sandboxes don't mix.

```sh
kantel pools add ci                    # an empty pool
kantel hosts add builder-1 --pool ci   # a token whose host joins ci
kantel hosts drain builder-1           # stop new sandboxes going there
kantel hosts move builder-1 ci         # once it has no sandboxes: it stays draining
kantel hosts drain builder-1 --off     # take sandboxes again, in ci
kantel pools default ci                # where hosts join, naming no pool
kantel pools sync ci on                # its hosts join the pool's mesh (off by default)
kantel pools vcpus ci 1                # each host books at most 1 vCPU per CPU thread (off by default)
kantel pools placement ci balanced     # spread sandboxes evenly over its hosts (default warm)
kantel pools rm ci                     # only an empty pool that isn't the default
```

A sandbox goes in a pool too: `kantel new --pool ci` (`pool` on create) places it only on that pool's hosts, and its labels choose among them. Naming none, it goes in the account's default pool, as before pools. A sandbox keeps its pool (`poolId`), and a fork stays in it.

Data belongs to one pool too. A snapshot is in the pool of the host it was taken on, and a sandbox made or forked from it goes only in that pool. A sticky disk is in the pool its create names (`pool`), else the pool of the first sandbox it's attached to, and it's attached only to sandboxes in that pool: naming no pool, a sandbox with it goes there, and naming another is refused. Each answers its `poolId`. A template stays one definition for the account, and is built once in each pool whose hosts can build it, which that pool's hosts share. Names stay unique across the account, whatever the pool, and nothing is copied between pools.

[GitHub runners](/sandboxes/github-runners/) live in a pool too: a pool's `runners` are its runner kinds, one for each `runs-on` label, whose runners go only on its hosts.

A move is explicit, and only a drained host with no sandboxes moves: drain it, let its sandboxes go, move it, then undrain it. The deployment's shared hosts are in pools of their own, which `kantel-admin pool` manages the same way.

A pool's sync is off by default. With it on (`kantel pools sync ci on`, or `sync` on the pool in the API), each of the pool's hosts whose kantel-host runs the mesh joins the pool's mesh: a WireGuard network between that pool's hosts alone, each with an IPv6 address of its own in the pool's range. Kantel hands each host the others' keys, addresses and the endpoints they reported, and tells them at once when a host joins, leaves, is moved or removed. Hosts of different pools never peer. Turning sync off takes the pool's hosts out of the mesh.

A pool has no vCPU cap by default: placement ranks its hosts by how full they would be, the larger of their memory and their vCPUs booked against their CPUs, and a host whose memory has room takes a microVM however many vCPUs it has booked. A cap (`kantel pools vcpus ci 1.5`, or `vcpusPerCpu` on the pool in the API, from 0.25 to 16) makes a host that would book more than that many vCPUs per CPU thread full: the microVM goes on another of the pool's hosts, or waits for room, as one that doesn't fit a host's memory does. A GitHub runner's job waits for a runner, and a create says `insufficient_capacity`. A host with nothing booked always takes one. Use it for CPU-bound work such as CI, where a runner that shares its host's CPUs with more runners takes longer, and its tests' timeouts can fail: `1` books no more vCPUs than a host has threads. `kantel pools vcpus ci off` removes it. MicroVMs already running stay where they are.

A pool's placement says how a host is chosen among its hosts. With `warm`, the default, placement prefers a host that already holds what a create needs: the newest version (head) of each sticky disk it attaches, or its template's snapshot, which restores in a few seconds where another host boots the template fresh. That host wins until it would be half full and a quarter fuller than the emptiest. With `balanced` (`kantel pools placement ci balanced`, or `placement` on the pool in the API), such a host wins only over hosts as full as it, within a twentieth of a host, so sandboxes spread evenly over the pool's hosts and the others start from the version of the disk they have, or boot the template fresh. Choose it for work whose time is set by the CPUs it shares more than by a warm cache, such as CI runners.

## Turn it on

**Self-hosted:** set `KANTEL_ACCOUNT_HOSTS=experimental` in `deploy/compose/.env`, along with `KANTEL_PUBLIC_URL` (or `KANTEL_COMPUTE_PUBLIC_URL`), the address hosts can reach. See [Install](/self-hosting/install/). Direct and private-network hosts that the super-admin joins keep working as before, and they're the shared hosts in the table above.

**On Cloudflare (`apps/cloudflare`):** set the Worker variables `KANTEL_ACCOUNT_HOSTS=experimental` and `KANTEL_PUBLIC_URL`, the origin hosts dial. That can be the Worker's public origin, which has no Cloudflare Access in front (the same variable turns on email-code sign-in when `KANTEL_SIGN_IN_FROM` is set too; with account hosts on, it can be set without it). With an origin behind Access, note that hosts can't sign in to Access, so the Access application needs a bypass for these paths: `/v1/hosts/register`, `/v1/hosts/connect`, `/v1/hosts/images/*` and `/v1/hosts/tunnel/*` (and `/v1/hosts/desktop/*` to open a desktop's URL outside a browser signed in to Access, and `/v1/hosts/releases/check` for a release workflow to [ask for a check](/hosts/#check-for-updates-now)). Each one checks its own token, credential or ticket. On the Worker the shared "host" is a stub kept in the Worker's memory, so it stays for members of the deployment's own organisation. Someone who signs up on the public origin can add and use hosts of their own, but their sandboxes never go on the stub, and they can't use a sandbox that is there. That holds for their API keys too, including after account hosts are turned off. A member of the deployment's organisation, including someone with a role on just one of its projects, keeps the stub. SSH to a sandbox on your own host works (`kantel ssh`), and a tunnel opened under an email sign-in ends when that sign-in does. A microVM's [desktop and browser](/sandboxes/desktop-and-browser/) are served the same way, in the console and through their URLs: the desktop's page and stream, watch-only included, and the browser's CDP URL. So are its [exposed ports](/sandboxes/public-ports/), at `https://{port}-{subdomain}.kantel.run` on Kantel's hosted service, pages and WebSockets alike.

## API

The routes are in the API reference under [Your hosts](/api/reference/account-hosts/): `POST /v1/hosts/join-tokens`, `GET /v1/hosts`, and `GET`, `PATCH` and `DELETE /v1/hosts/{hostId}`. A host's `accountId` says which account it belongs to. A host the super-admin joined has no `accountId`. Its `poolId` says which pool it is in; the pools are `GET` and `POST /v1/pools` and `PATCH` and `DELETE /v1/pools/{poolId}`.
