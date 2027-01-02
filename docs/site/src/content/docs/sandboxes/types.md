---
title: Isolates and microVMs
description: The two types of sandbox, what each can and can't do, how to choose one, and how to read a sandbox's capabilities and size.
sidebar:
  badge:
    text: Experimental
    variant: caution
---

:::caution[Experimental]
These routes are part of Kantel's API, which every control plane serves. Their shapes may still change.
:::

Every sandbox is one of two types. You choose with `type` when you [create it](/sandboxes/lifecycle/#create-a-sandbox), and the same API drives both.

| | `isolate` | `microvm` |
| --- | --- | --- |
| What it is | A V8 isolate in `kantel-isolate`, Kantel's runtime on deno_core, running [just-bash](https://github.com/vercel-labs/just-bash), a bash written in TypeScript, over files kept in `/workspace` | A Firecracker microVM with its own Linux kernel |
| Starts in | Milliseconds | Longer: a machine boots |
| Costs | Almost nothing | Its size's hourly rate while it runs |
| Commands and files | Yes, in the isolate's shell, starting in `/workspace` | Yes, with `bash`, starting in `/home/user` |
| JavaScript and Python | `node` and `python`, each run in a fresh isolate of its own (see [below](#node-and-python)) | Yes, with any packages |
| git, package managers, root | No | Yes |
| Docker | No | Yes |
| `/dev/kvm` inside, for virtual machines of its own | No | Yes, where its host allows nested virtualisation |
| Desktop, browser and SSH | No | Yes |
| Pause, keeping memory | No | Yes, where its host supports it |
| Size | None | `small`, `default`, `large` or `xlarge` |

A microVM on Kantel's own image has all of these. One on a [custom image](/sandboxes/custom-images/) has the desktop, browser and Docker only where its image does, and its `capabilities` say so.

An isolate is the API's default. `"type": "auto"` makes a microVM where a host the sandbox may go on runs them, or else an isolate, and the answer's `type` says which: it's what `kantel new` and the console's **New** ask for.

## Choosing one

Choose an **isolate** when the task is calling HTTP APIs, working on text, JSON or CSV, or running a short script in JavaScript, TypeScript or Python that needs only what's built in: reading issues, tickets or logs with a token, reshaping an export, a calculation in numpy, or running the same small check over many items, one fork each. It starts in milliseconds, costs almost nothing, and forks for almost nothing too, since a fork copies only the list of its files. Its requests go through the [egress proxy](/sandboxes/egress-proxy/) like a microVM's, so a [protected variable](/sandboxes/environments/) stays a placeholder inside it, and `kantel egress <sandbox>` shows every request it made.

Choose a **microVM** for anything a normal Linux machine does: cloning, installing, building, testing or running a project, npm or pip packages, Docker, a server, a desktop and browser, or a job longer than a few minutes. If you're unsure, choose a microVM.

An isolate can become a microVM when the work turns out to need one: [upgrade it](#upgrade-an-isolate-to-a-microvm), and it keeps its ID, files and settings. A microVM doesn't go back to being an isolate.

### What an isolate's shell has

An isolate runs bash's syntax (pipes, redirections, variables, functions, loops and `if`) and these commands, all written in TypeScript:

- files: `cat`, `cp`, `mv`, `rm`, `ln`, `ls`, `mkdir`, `find`, `stat`, `touch`, `tree`, `du`, `split`, `file`;
- text: `grep`, `rg`, `sed`, `awk`, `cut`, `sort`, `uniq`, `wc`, `head`, `tail`, `tr`, `diff`, `comm`, `join`, `paste`, `column`, `xargs`, `base64`, `md5sum`, `sha256sum`;
- data and network: `jq`, `curl`, and `gzip`, `gunzip` and `zcat`;
- shell: `echo`, `printf`, `date`, `seq`, `expr`, `sleep`, `timeout`, `env`, `export`, `test`.

`help` lists the shell's builtins, and every command takes `--help`. It has no `git`, `sqlite3`, `yq`, `tar` or package manager, and runs no program of its own: each of those answers `command not found` or `not available in an isolate` with exit code 127, and the command's record has `needsMicrovm` saying so (see [upgrading](#upgrade-an-isolate-to-a-microvm)). Only `/workspace` is kept. A file written anywhere else, such as `/tmp`, is gone when the command ends.

A command runs for at most 30 seconds unless its `timeoutMs` gives it longer (up to 10 minutes).

### node and python

`node` runs JavaScript, and TypeScript with its types stripped: `node -e`, `node -p`, a script file, or a script on stdin. It has `console`, `process` (its arguments, environment, exit code and output), a `node:fs` over the isolate's files, `path`, `util`, `os`, `events`, `buffer`, `crypto`, `stream`, `readline`, `url`, `assert`, `timers` and `zlib`, relative imports (CommonJS and ES modules), and `fetch` and timers.

`python` (and `python3`) runs Pyodide, CPython 3.14 compiled to WebAssembly: `python -c`, a script, a script on stdin or `-m`. It has the standard library and numpy, the isolate's files under `/workspace`, and the network through `pyfetch` or `from js import fetch`.

```sh
kantel exec sbx_4kq9x2mt -- "node -e 'console.log(JSON.parse(require(\"fs\").readFileSync(\"data.json\")).length)'"
kantel exec sbx_4kq9x2mt -- "python -c 'import numpy as np; print(np.arange(10).sum())'"
```

Each run gets a fresh V8 isolate of its own, started from a snapshot, so a script can't see what another run left, and its limits are its own:

- **Memory:** the isolate's memory, 256 MB by default and from 128 to 512 MB on a create (`resources.memoryMb`), is one budget for the JavaScript heap, its buffers and WebAssembly memory together. A buffer or WebAssembly memory that would take the total over it is refused, and a run still over it at the next garbage collection is stopped. The heap's own figure is the last collection's, so a run can briefly go over between collections before it is stopped.
- **CPU:** a command's CPU time, its `node` and `python` runs included, is limited, and a run that uses too much is stopped. A command stopped for CPU, memory or time answers exit code 152 (CPU or time) or 137 (memory), and its record has `terminated` saying which.
- **What's left out:** npm and pip packages (only Pyodide's own, such as numpy), `child_process` and subprocesses, servers and listening sockets, native add-ons, and worker threads. For any of these, [upgrade](#upgrade-an-isolate-to-a-microvm) to a microVM.

Every request a script makes goes through the [egress proxy](/sandboxes/egress-proxy/), as `curl`'s does, so egress rules and protected variables apply to it and `kantel egress <sandbox>` shows it.

## Upgrade an isolate to a microVM

When an isolate's work turns out to need a real machine, such as a `git clone`, an `npm install` or a build, upgrade it. It becomes a microVM with the same ID, name, labels, env, [environments](/sandboxes/environments/), egress rules and protected variables, and its `/workspace` files are in the microVM at `/home/user/workspace`, with `/workspace` a link to them, so the paths a command used still work:

```sh
kantel upgrade sbx_4kq9x2mt
kantel exec sbx_4kq9x2mt -- git -C /workspace status
```

```sh
curl -s -X POST "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/upgrade" \
  -H "authorization: Bearer $KANTEL_API_KEY" \
  -H "content-type: application/json" \
  -d '{"size": "large"}'
```

The body takes `size` or `resources`, as a [create](/sandboxes/lifecycle/#create-a-sandbox) does; `{}` makes the deployment's default microVM. The call answers once the microVM runs with the files, or with `"wait": false` as soon as the upgrade has begun (`starting`). A key needs `sandboxes:write`, and the call takes an `Idempotency-Key`. In the console, an isolate's ⋯ menu has **Upgrade to microVM**.

- **A running or a stopped isolate** can be upgraded. A stopped one comes back as a running microVM: the files go into a machine that runs. Stop it afterwards if you want it stopped. One that is starting, stopping or in `error` is `conflict`.
- **Commands and file calls sent during the upgrade wait for it**, as calls during a start do, and then run in the microVM.
- **If the microVM can't be made**, the call fails with why (`exhausted` when no host has room), and the isolate is left as it was: still running, or still stopped, with its files. A change to its egress made during the upgrade, such as a rule taken out, reaches a running isolate before it runs again; where its host can't take it, the isolate is stopped instead.
- **If the microVM's egress can't be enforced**, such as a rule taken out during the upgrade that its host can't take, it is stopped before it runs, as any sandbox is. It is still a microVM: the isolate is gone, and starting it again starts the microVM.
- **If its host doesn't answer**, Kantel doesn't guess. Each upgrade has an ID its host does at most once, and Kantel asks the host what became of it. Until the host can answer, the call fails `unavailable`, and the sandbox stays `starting`. Kantel's sweep then settles it as the microVM, or as the isolate it was, never both. The same goes for an upgrade whose gateway stopped part way.
- **While its files move to another host, the isolate is held still.** A command already running in it ends first and its writes go with the files. A command or write after that is refused until the upgrade ends.
- **Its cost** changes at the upgrade: its time as an isolate ends then, at the isolate's rate, and its time as a microVM begins, at its size's rate. A `sandbox.upgraded` [event and webhook](/monitoring/webhooks/) record it, with what moved (`data.files`, `data.bytes`) and how (`data.path`).
- **Its environments' secret files and repositories** are set up again in the microVM, where a microVM keeps them, and an exposed port is exposed again on it.
- Its snapshots from before the upgrade stay, as an isolate's: a sandbox made or forked from one is an isolate, a saved snapshot copied from one is an isolate's, and the microVM never starts from one.

Where the files go: the isolate's own host makes the microVM when it runs microVMs too and has room, and moves the files from its own store into the microVM, never through Kantel. Otherwise the microVM goes on another host the sandbox may use, and Kantel moves the files there, up to 20,000 files and 256 MiB. Past that the upgrade is refused (`not_supported`), as soon as the files are listed and before a microVM is made, and the isolate stays as it is. If deleting the isolate from its old host fails once the microVM runs, Kantel deletes it when that host next connects.

### Upgrade into a snapshot

An isolate can become a microVM made from a [snapshot](/snapshots/saved/) of a microVM, such as a saved one with a repository cloned and its dependencies installed, instead of a new one. A conversation can then start as an isolate, which starts in milliseconds, and move up to the prepared machine only when it first needs `git` or a package manager. `from` takes the snapshot's ID or a saved snapshot's name, as a create's `from` does:

```sh
kantel upgrade sbx_4kq9x2mt --from monorepo-ci
```

```json
{ "from": "monorepo-ci" }
```

The microVM is what a [create from the snapshot](/sandboxes/lifecycle/#create-a-sandbox) would make: its disk, and its memory where the snapshot holds it, restored before the isolate's files arrive. The sandbox keeps everything an upgrade keeps, and records the snapshot in `upgradedFrom.snapshotId`; it counts among the snapshot's `uses`.

- **Files.** The isolate's `/workspace` files go where they always do, `/home/user/workspace`, with `/workspace` a link to them. The snapshot's own files elsewhere are untouched. Where the snapshot already has files in `/home/user/workspace`, the isolate's are laid over them: where both have a file the isolate's wins, a directory in both keeps the snapshot's files the isolate doesn't have, and nothing of the snapshot's is deleted. A snapshot whose `/workspace` is a directory with files in it fails the upgrade, the isolate left as it was, since `/workspace` has to become the link. So does a snapshot whose `/home/user/workspace`, or a directory above it, is a symbolic link, before any of the isolate's files go in: they would land wherever the link points, over files of the snapshot's outside `/home/user/workspace`. The microVM's guest agent lays the files in and refuses the link, so the snapshot has to run one that does (below).
- **Which snapshots.** One whose microVM runs a guest agent that lays files into a real directory alone, the guest agent since this release; any other is refused (`not_supported`) once its microVM is made and before anything is written into it, the microVM deleted and the isolate left as it was. A snapshot with memory runs the agent that was running when it was saved, so one saved from a sandbox started on a current host can be upgraded into, and one saved before cannot. A snapshot of the disk alone starts the agent afresh: Kantel's own where the host puts its agent into the image at boot (`capabilities.guest.agent.injected`), otherwise the one its image ships. Upgrading the host doesn't change a snapshot: save it again from a sandbox started afresh on a current host, then upgrade into the new one. An upgrade without `from` takes any guest agent, since its microVM is the host's own image with nothing of yours in it yet.
- **Its machine** is the snapshot's when the snapshot holds memory, and another `size` or `resources` is refused, as for a create. It keeps the snapshot's disk, so `resources.diskGb` is refused. A saved snapshot's `minMemoryMb` holds.
- **Refused as a create from it is,** before anything changes: a snapshot the account may not use or that doesn't exist (`not_found`), one that isn't ready (`conflict`), and one of an isolate (`invalid`). The microVM goes only on the host that holds the snapshot, and the sandbox stays in its [pool](/own-hosts/#pools). A snapshot is in the pool of the host it was taken on, so one in another pool, one whose host has moved to another pool since, or one whose pool can't be told is refused as a create from it naming the sandbox's pool is, and so is one on a host the sandbox may not use or that is offline: `unavailable` (`host_unavailable`). A snapshot deleted while the upgrade begins is `conflict`, the isolate as it was.
- **Which host.** When the isolate's own host holds the snapshot, it makes the microVM and moves the files itself; a host whose `kantel-host` is too old to upgrade into a snapshot refuses it (`not_supported`), and the upgrade doesn't go elsewhere. When another host holds it, the microVM is made there and Kantel moves the files to it, with the limits above; that host's `kantel-host` has to be recent enough to check the guest agent before the files go in, or it is `not_supported`.

### Upgrade by itself

Create an isolate with `autoUpgrade` and it upgrades itself the first time a command needs a microVM, then runs that command again there, once:

```sh
kantel new --auto-upgrade
```

```json
{ "autoUpgrade": true }
```

A command that needs a microVM says so in its `needsMicrovm` (`{"command": "tar", "reason": "..."}`), with exit code 127. Without `autoUpgrade`, that is its answer and the isolate stays one. With it, the answer is the command run again in the microVM: its `rerunOf` names the first, whose `rerunAs` names it. `PATCH /v1/sandboxes/{id}` with `{"autoUpgrade": true}` turns it on later. `kantel exec` follows the command run again by itself, and says so.

`autoUpgradeFrom` names a snapshot for it to [upgrade into](#upgrade-into-a-snapshot), such as the project's prepared one:

```sh
kantel new --auto-upgrade-from monorepo-ci
```

```json
{ "autoUpgrade": true, "autoUpgradeFrom": "monorepo-ci" }
```

It is checked when it is set, its pool too, and read again at the upgrade, so a saved snapshot saved again under the name (`replace`) gives its newest. One deleted by then fails the upgrade, and the command's answer stands, saying why. `PATCH` sets it later, and `{"autoUpgradeFrom": null}` goes back to a new microVM. `kantel new --auto-upgrade-from` turns `autoUpgrade` on as well.

To see it happen, make an isolate that upgrades itself and open [`kantel ssh`](/sandboxes/ssh/#ssh-to-an-isolate) to it, a pseudo-shell at first. Type a command an isolate can't run: the sandbox becomes a microVM, the command runs again there, and the session becomes SSH on the microVM, in the same directory:

```sh
kantel new --auto-upgrade
kantel ssh sbx_4kq9x2mt
```

```text
user@brave-otter:/workspace$ git clone https://github.com/octocat/Hello-World.git
This needed a microVM (git): the sandbox has been upgraded, and the command ran again there.
Cloning into 'Hello-World'...
Switching to SSH on the microVM, in /home/user/workspace.
```

Without `autoUpgrade`, the pseudo-shell asks whether to upgrade instead.

- **Each command that needed it runs again.** Two commands that need a microVM at once upgrade the isolate once, and each runs again in the microVM, whichever of them upgraded it, as long as `autoUpgrade` is still on when its answer comes.
- **The whole command runs again**, not just the step that failed: in `curl -o data.json $URL && tar -xf a.tar`, the download happens twice. Write commands that can run again, or upgrade first.
- **A kill stops the run again too.** Kill the command while the isolate upgrades and it isn't run again (the upgrade still finishes). Kill it once its run again has started, while it runs or after it ends naming it in `rerunAs`, and its run again is killed with it.
- **Only what the isolate's runtime says counts.** Where the runtime doesn't say (an older host), Kantel reads `needsMicrovm` from the shell's answer and marks it `"inferred": true`. That is a hint for you: a command can print the same text itself, so `autoUpgrade` never acts on it.
- **Who may cause it:** turning `autoUpgrade` on needs `sandboxes:write` (a create or a `PATCH`). Once it is on, any key that may run commands in the sandbox (`exec`) may cause the upgrade, and with it the microVM's cost: the opt-in hands that decision over. A command that an isolate's runtime stopped for using too much CPU time, memory or wall time says which in `terminated` (`cpu`, `memory` or `wall`).

## Capabilities

What a sandbox can do depends on its type and on the host it landed on. Each sandbox says so in `capabilities`, so read that rather than assume from the type:

```sh
curl -s "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt" \
  -H "authorization: Bearer $KANTEL_API_KEY" | jq .capabilities
```

```json
{ "exec": true, "files": true, "ssh": true, "desktop": true, "browser": true, "ports": true, "docker": true, "kvm": true, "pause": true }
```

A call a sandbox can't take, such as SSH into an isolate, answers `501` with `not_supported`.

## Sizes

A microVM has a size: `small`, `default`, `large` or `xlarge`. Each deployment decides what the sizes hold, and may offer fewer of them: [a host's own](/hosts/#where-sandboxes-go) has the first three, its `default` with 4 vCPUs, 2 GB of memory and a 20 GB disk. A running microVM shows what it got in `resources`:

```json
{ "size": "default", "resources": { "vcpus": 4, "memoryMb": 2048, "diskGb": 20 } }
```

To change a sandbox's size, stop it and resume it with another (`{"size": "large"}`), or fork it to a new size. An isolate has no size and no `resources`.

A microVM's disk can be larger than its size gives, without more vCPUs or memory: `"resources": {"diskGb": 60}` on a create, beside a size or vCPUs and memory, or `kantel new --type microvm --size large --disk 60`. `GET /v1/sandbox-shapes` says the range the hosts you may use give (`microvm.diskGb`). A fork, a start and a sandbox made from a snapshot keep the disk they copy. A create from a snapshot of the disk alone can ask for a bigger one, `"resources": {"diskGb": 100}` with `from` (or `kantel new --from <snapshot> --disk 100`): its host copies the snapshot's disk and grows it, the file and the guest's ext4, once the sandbox runs, so `df /` in the guest shows the bigger disk with the snapshot's files on it. The disk is held to the same range and free disk as a fresh microVM's. It can't be less than the snapshot's own disk (`resources.diskGb` on the snapshot), and a snapshot that holds its sandbox's memory keeps its disk: both are refused, `invalid`, before anything is made.

## Base images

A microVM boots the image its host has, so there is no image to choose on a create or an upgrade: leave `image` out. It takes only the name of the image the deployment's microVMs are on, `ubuntu-26.04` for Kantel's own, and any other is refused (`invalid`) before anything is made. To start every sandbox with your own tools already installed, set one up once and save it as a [saved snapshot](/snapshots/saved/), then create from that with `from`. To start from an image of your own, use a [template](/sandboxes/custom-images/#a-templates-custom-image) (experimental).

A running microVM's `capabilities.guest.os` says what its image is. Its `image` is there where Kantel knows it, as it does for one made from a template.

Kantel's own image, which hosts run unless their operator set another, is Ubuntu 26.04 LTS with systemd, Docker, git, build tools, Python 3, Go, Node, an Openbox desktop with Chromium, and SSH. `/etc/kantel/image.json` in a sandbox lists the version of each part that went in.

### Node

The image has one Node: Node 26, installed in `/usr/local`, so `node`, `npm` and `npx` are in `/usr/local/bin`, which comes before `/usr/bin` on every command's default `PATH` (`/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`). It has no `corepack`, which Node stopped shipping in Node 25: install pnpm or Yarn with `npm install -g`.

A project that needs another Node, such as the Node 24 its `.nvmrc` names, installs it beside the image's in a directory of its own, `/opt/node24` here, and puts that directory first on `PATH`. On arm64, use the `linux-arm64` file:

```sh
kantel exec sbx_4kq9x2mt -- bash -c '
  curl -fsSL https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz -o /tmp/node.tar.xz
  sudo mkdir -p /opt/node24
  sudo tar -xJf /tmp/node.tar.xz -C /opt/node24 --strip-components=1'
```

Then pick one:

- for one command, `kantel exec sbx_4kq9x2mt -- env PATH=/opt/node24/bin:/usr/local/bin:/usr/bin:/bin node -v`;
- for every command and SSH login, add it to `~/.profile`: `kantel exec sbx_4kq9x2mt -- "echo 'export PATH=/opt/node24/bin:\$PATH' >> ~/.profile"`. Kantel runs each command line, from the CLI or the API, in a login shell (`bash -lc`), which reads `~/.profile` after the sandbox's own variables are set, so this is the setting that holds;
- for the desktop, whose session doesn't read `~/.profile`, put a full `PATH=/opt/node24/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` line (no `$PATH`) in `/etc/kantel/desktop.env`, then `sudo systemctl restart kantel-desktop`.

Without one of these, `node` is the image's Node 26. Save the sandbox as a [saved snapshot](/snapshots/saved/) to keep the extra Node for every sandbox made from it. A tool that caches by Node version, such as Turbo, misses a cache built with the other Node, so build and use a snapshot's caches with the same one.

## Placing sandboxes on hosts

On a deployment with several hosts, Kantel picks one that can run the type and has room. Hosts can carry labels, such as `site: home`, and `hostLabels` on a create places the sandbox only on a host with every label you give:

```sh
curl -s "$KANTEL_URL/v1/sandboxes" \
  -H "authorization: Bearer $KANTEL_API_KEY" \
  -H "content-type: application/json" \
  -d '{"type": "microvm", "hostLabels": {"site": "home"}}'
```

If no host has every label you give, the sandbox can't be placed, and the create answers `503` with `unavailable`.

<!-- Sources (9cc20eb3): packages/api/src/compute-schema.ts:201-264, packages/api/src/compute-schema.ts:365-404, packages/api/src/compute-routes.ts:334-350, packages/api/src/compute-routes.ts:417-432 -->
