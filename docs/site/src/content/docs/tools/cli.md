---
title: Command line
description: Install the kantel command, sign in through the browser or with an API key, and make, drive, copy files into, snapshot and stop sandboxes from a terminal, a script or a coding agent.
sidebar:
  badge:
    text: Experimental
    variant: caution
---

:::caution[Experimental]
The `kantel` command calls Kantel's compute API, which every control plane serves. Its commands and their output may still change.
:::

`kantel` does from a terminal what the [API](/api/reference/) does over HTTP: make a sandbox, run commands in it, copy files in and out, give its ports URLs, open its SSH, desktop and browser, take snapshots, and manage keys, webhooks and organisations. Every command can print Kantel's JSON answer instead of a table, for scripts and agents. The same program is Kantel's [MCP server](/tools/mcp-server/), and `kantel agent setup` teaches a project's [coding agents](/coding-agents/) to use it.

Running a self-hosted install, and its hosts, is a separate command for operators: [`kantel-admin`](/self-hosting/admin-cli/).

## Install it

`kantel` is one binary for Linux or macOS, on x86_64 or arm64, with nothing else to install. Each of Kantel's [GitHub Releases](https://github.com/lleverage-ai/kantel/releases) carries it as `kantel-<os>-<arch>` (`kantel-linux-amd64`, `kantel-darwin-arm64`…), and kantel.dev serves an installer for it that needs no sudo. This line works in bash, zsh and fish:

```sh
curl -fsSL https://kantel.dev/cli.sh | sh
kantel version
kantel login
```

It downloads the latest release's binary for your machine, [checks it](#what-is-checked), and puts it in `~/.local/bin/kantel`. If `~/.local/bin` isn't on your `PATH`, it says how to put it there: `fish_add_path ~/.local/bin` in fish, or `export PATH="$HOME/.local/bin:$PATH"` in `~/.bashrc` or `~/.zshrc`. After `| sh -s --`, `--admin` adds `~/.local/bin/kantel-admin` (the [operator's command](/self-hosting/admin-cli/), for self-hosting; once it's installed, updates keep it up to date unless you say `--no-admin`), `--dir DIR` installs the commands in another directory (or set `KANTEL_BIN_DIR`), and `--version 0.17.0` installs that release. Each release also carries the same installer as `install-cli.sh`, which installs that release. It replaces a `kantel` installed by an older release, when it was a Node.js program.

To download it yourself instead, take the file for your machine from a release, check it against kantel.dev's checksums for that release and put it on your `PATH`:

```sh
curl -fsSLO https://github.com/lleverage-ai/kantel/releases/download/v0.17.1/kantel-linux-amd64
curl -fsSLO https://kantel.dev/releases/v0.17.1/SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS   # shasum -a 256 --check --ignore-missing SHA256SUMS on macOS
install -m 755 kantel-linux-amd64 ~/.local/bin/kantel
```

It isn't on npm, so `npx kantel` doesn't work. To build it from a clone of the repository, run `go build -o kantel ./cmd/kantel` in `apps/cli`.

### What is checked

The binary comes from Kantel's GitHub Release, and the SHA-256 it must have from kantel.dev, at `https://kantel.dev/releases/v<version>/SHA256SUMS`. kantel.dev is deployed apart from the releases, and only with checksums whose [build provenance attestation](https://docs.github.com/en/actions/concepts/security/artifact-attestations) shows that Kantel's release workflow, on its main branch, built those files. So whoever could replace a release's files couldn't replace your `kantel` with them. The installer and `kantel update` both check this, and install nothing when the two differ, when kantel.dev has no checksums for that release, or when it can't be reached.

A new release's checksums follow it by a few minutes. Until then the one before is the latest. The installer in releases up to 0.17.1, and `kantel update` in them, check only the `SHA256SUMS` in the release itself.

To check a `kantel` yourself, run `gh attestation verify ~/.local/bin/kantel --repo lleverage-ai/kantel`.

### Update it

```sh
kantel update
```

It updates `kantel` to the latest release: it downloads the release's binary for your machine, [checks it](#what-is-checked) and that it runs, and renames it over the one you ran, so a `kantel` that is running carries on. It updates `kantel-admin` too where it is installed beside `kantel`. `kantel update --check` only says whether there is a newer release, and `kantel update --version 0.3.2` installs that release, older or newer. If `kantel` is in a directory you can't write to, such as `/usr/local/bin`, it says so: run it with `sudo`, or install it for yourself in `~/.local/bin` with the line above. Running the install line again updates it too.

After a command, `kantel` says on stderr when a newer release is out, in one line:

```
A new kantel is out: 0.5.0 (you have 0.4.2). kantel update installs it.
```

It asks kantel.dev at most once a day, in the background and for no more than a second and a half, so it never holds a command up; it remembers the answer in `~/.cache/kantel/update-check.json` (under `XDG_CACHE_HOME` if that is set). It says nothing to a script or a coding agent: not with `--json`, when stderr isn't a terminal, in CI (`CI` set), or when a coding agent runs it (`CLAUDECODE`, `CODEX_*`, `CURSOR_AGENT`, `GEMINI_CLI`, `OPENCODE` or `AI_AGENT` set), and never for `kantel update`, `kantel mcp` or `kantel completion`. To turn it off, set `KANTEL_NO_UPDATE_NOTIFIER=1` (or `NO_UPDATE_NOTIFIER=1`). Beside it, `prices.json` remembers for an hour whether a Kantel you use has set prices, which `info`, `usage` and `org usage` need to know before they show a cost.

`KANTEL_RELEASE_URL` points the installer, `kantel update` and the notice at a mirror instead of GitHub: a directory (`https://…` or `file://…`) holding one release's files, whose `install-cli.sh` says which release it is. The files are checked the same way. For a build of your own, `--allow-unverified` (after `sh -s --`, or on `kantel update`) checks them only against the `SHA256SUMS` beside them, so whoever can change those files can run anything as you.

## Sign in

```sh
kantel login
```

It signs in to the hosted service at `https://app.kantel.dev`. For a self-hosted Kantel, give its address once and the saved config remembers it:

```sh
kantel login --url https://kantel.example.com
```

```
Open this page and check the code matches: BCDF-GHJK
  https://kantel.example.com/device?code=BCDF-GHJK
Waiting for you to approve it in the browser…
Signed in to https://kantel.example.com as Ada <ada@example.com>, with the personal token kantel on build-01 for all your accounts, until 2027-02-04 18:20 UTC.
Commands act in your personal account (acc_p_usr_8w3z): kantel org use picks another, or --account for one command.
Saved to /home/ada/.config/kantel/config.json.
```

It opens Kantel's console at a page that asks you to approve the sign-in, signed in as yourself. Check the code there matches the one in your terminal, choose whether it may act in all your accounts or only the one the console has open, and select **Approve**. The command gets a [personal access token](/accounts/api-keys/#personal-access-tokens) of its own, named after your machine (`kantel on build-01`), that lasts 90 days. It acts as you, with your role in each account, so one sign-in reaches your personal account and every organisation you belong to. Any member can approve one. You can see and revoke it under **Profile** in the console, or with `kantel token revoke`, and `kantel logout` revokes it. A code lasts 15 minutes.

`kantel login --account-key` asks for an [API key](/accounts/api-keys/) in one account instead, as `kantel` did before personal tokens, and needs admin or owner there. A Kantel from before personal tokens always gives an API key.

Add `--no-browser` to print the page without opening it, such as over SSH. Without a terminal, as when a coding agent runs it, `kantel login` prints the page and code and stops; `kantel login --wait` then waits for your approval with the same code. With `--json` it prints them as `{"event": "login_pending", "url": …, "code": …}`.

If you already have a personal token or a [scoped API key](/accounts/api-keys/), pipe it in instead, which keeps it out of your shell's history and the process list:

```sh
printf '%s' "$KANTEL_API_KEY" | kantel login --key-stdin --url http://127.0.0.1:58090
kantel whoami
```

```
url          http://127.0.0.1:58090
user         admin <admin@localhost>
key          bootstrap (key_2036krxcay): sandboxes:read, sandboxes:write, sandboxes:delete, exec, files, ...
account      acc_8w3zkfuz4d
accounts     acc_8w3zkfuz4d (personal, owner)
mode         selfhosted
super-admin  yes
```

Either way it checks the key and saves it, with the address, in `~/.config/kantel/config.json` (under `$XDG_CONFIG_HOME` if you set it), which only you can read. `kantel logout` removes it, and revokes it if it's a personal access token. If the token can't be revoked, such as when you're offline, `logout` still removes it, says until when it works and how to revoke it, and exits `1`. Signing in again revokes the token it replaces, and says so if it can't.

Each setting comes from the first place that has it:

1. a flag: `--url`, `--key` and `--account`;
2. the environment: `KANTEL_URL`, `KANTEL_API_KEY` and `KANTEL_ACCOUNT`;
3. the saved file.

Without any of them, the address is `https://app.kantel.dev`, the hosted service. An API key always acts in the account it was made in, which `whoami` shows.

## Your accounts

Signed in with a personal token, `kantel` acts in your personal account unless you say otherwise. `--account` (or `KANTEL_ACCOUNT`) picks another for one command, by its ID or its name, and `kantel org use` picks one for every command after:

```sh
kantel org list                      # your accounts; * marks the one commands act in
kantel new --account Acme            # this one command, in Acme
kantel org use Acme                  # every command from now on
kantel org use personal              # back to your personal account (or --clear)
```

To find sandboxes wherever they are, `kantel list --every-account` lists each account's, with an ACCOUNT column; add `--mine` for only the ones you made, and `--all` for the stopped ones too.

```
ACCOUNT   ID              NAME           TYPE     STATE    BY
personal  sbx_nltrmmaccl  mine-personal  isolate  running  Ann
Acme      sbx_g76bfzmqw6  toms-shared    isolate  running  Tom
Acme      sbx_q6qe3cst3z  mine-at-acme   isolate  running  Ann
```

The rest of an account is yours to run from here too, as far as your role allows: `kantel org show`, `kantel org set --name … --visibility … --personal-tokens allowed|blocked`, `kantel org usage`, `kantel org leave` and `kantel org delete`, `kantel member list|role|rm` (a member by user ID or email) and `kantel invite list|create|revoke`. Each acts on the account commands act in. An organisation can [block personal tokens](/accounts/organisations/#personal-access-tokens); then its members use the console or one of its API keys there.

Two things need you at the console, not a token: approving another device's sign-in, and deleting your account.

## A first sandbox

```sh
kantel new --type microvm --name fix-login-bug --label ticket=PROJ-12
```

```
Created sbx_g2yy5jhyqr (fix-login-bug): microvm, 4 vCPU, 2 GB memory, 20 GB disk, running.
  Run a command:  kantel exec fix-login-bug -- echo hello
  Open a shell:   kantel ssh fix-login-bug
  Auto-stop:      in 1h; to keep it on: kantel extend fix-login-bug 4h, or never
  Stop it:        kantel stop fix-login-bug
```

It waits until the sandbox runs; add `--no-wait` to answer at once. If it can't start, such as when the hosts are full, `kantel new` says why and exits `1`; the sandbox is kept, in error, and `kantel resume <sandbox>` tries again. Without `--type`, you get a microVM where a host you may use offers one, or an isolate where none does, and it says so; `--type isolate` asks for an isolate. See [Isolates and microVMs](/sandboxes/types/). `kantel upgrade <sandbox>` turns an isolate into a microVM with the same ID and files when the work needs one, and `kantel new --auto-upgrade` makes an isolate that does it by itself when a command needs it; `--from` and `--auto-upgrade-from` [upgrade it into a snapshot](/sandboxes/types/#upgrade-into-a-snapshot). `--from <snapshot>` starts it from a [saved snapshot](/snapshots/saved/), `--template <template>` makes a microVM from a [template](/concepts/#templates) where the deployment has them on (`kantel template list` shows the account's), `--env K=V` sets a variable every command sees, `--env <env>` starts it from an [environment](#environments-and-protected-variables), and `--port 3000` gives a port a URL as soon as it runs.

A microVM's machine is a named size (`--size large`) or a shape of its own (`--vcpus 8 --memory 16`, in GB). Which sizes there are, and what each holds, is up to the hosts: `kantel sizes` lists them, with the most `--vcpus` and `--memory` may ask for. Give one of the two and the other is the default size's, or the nearest to it that goes with the one you gave. On app.kantel.dev the sizes are `small`, `default` (4 vCPU, 2 GB) and `large` (4 vCPU, 8 GB); a large monorepo's type-check needs about 16 GB, so ask for that shape. From a snapshot, a sandbox is the machine the snapshot was taken of, unless you give `--size` or `--vcpus` and `--memory`: a snapshot of the disk alone (what `kantel snapshot save` keeps unless you add `--memory`) starts at any of them, as in `kantel new --from monorepo-ci --vcpus 8 --memory 16`. A snapshot that holds its sandbox's memory has that sandbox's machine, and Kantel refuses another before it makes anything.

Copy your project in, run its tests, and copy a result out:

```sh
kantel push sbx_g2yy5jhyqr .
kantel exec sbx_g2yy5jhyqr -- 'cd my-app && npm ci && npm test'
kantel scp sbx_g2yy5jhyqr:my-app/coverage.json .
```

It stops by itself after the time its `Auto-stop` line gives, an hour unless you say otherwise, and whatever runs in it ends. Before a longer job, move that with `kantel extend <sandbox> 4h` (from now), or turn it off with `never`. `kantel info` says when it comes.

Stop it when you're done. Its disk is kept, and it costs nothing while it's stopped:

```sh
kantel stop sbx_g2yy5jhyqr
kantel resume sbx_g2yy5jhyqr
```

`stop` waits until the sandbox has stopped, as `new`, `start`, `resume`, `recover`, `restart`, `move`, `upgrade` and `fork` wait until it runs, and exits `1` if it couldn't be stopped. `--no-wait` answers at once.

`kantel resume` is the first to try when a sandbox is in error: it keeps what memory there is. `kantel recover` is for one that runs and isn't answering, or that `resume` couldn't start. When a sandbox isn't working, `kantel info` says what to type next, and so does a `start`, `resume` or `recover` that ends in error.

Wherever a command takes a `<sandbox>`, give its ID or its name. An ID always wins. A name is looked up in the account you act in, stopped sandboxes included, and when several share it the command lists them and does nothing. `kantel new --name` says so when it takes a name another sandbox has; `kantel rename <sandbox> <name>` gives one of them another.

`kantel list` shows your running sandboxes, and says on stderr how many it leaves out and in which state (`--all` for those too, `--mine` for only your own, not the ones others share in an organisation, and `--on <host>` for those on one host), `kantel info <sandbox>` one of them, `kantel fork <sandbox> --count 3` makes copies (and exits `1` if any couldn't start), and `kantel delete <sandbox> --yes` erases one for good. `stop`, `start`, `resume`, `recover`, `restart` and `delete` take several: `kantel stop web api worker`.

`kantel restart <sandbox>` stops a sandbox and starts it again: its files and [exposed ports](/sandboxes/public-ports/) stay, its running programs end. A paused one is refused, since a restart would lose its memory.

A restart keeps the base image the sandbox has, as a running sandbox's is never changed under it. Where the deployment tracks base images (experimental), `kantel info` says when a sandbox's is outdated and whether security fixes wait, and `kantel restart <sandbox> --latest --yes` restarts it on the latest. Its disk and exposed ports are kept; its running programs end and its memory is lost, a paused one's too, so it asks first, or without a terminal needs `--yes`.

At a terminal, a command that can't be undone names what it is about and asks first, and anything but a yes changes nothing and exits `1`: `delete`, `snapshot rm`, `env delete`, `org delete`, `org leave`, `hosts rm` and `restart --latest`. `--yes` (or `-y`) skips the question. Where there is nobody to ask (a script, a pipe, CI, a coding agent or `--json`), they need it: without it they change nothing, say what to run and exit `2`. `files rm` deletes a directory only with `-r`. `snapshot rm` and `env delete` didn't need `--yes` in earlier releases, so add it to scripts that use them; those releases refuse the flag as unknown.

## Running commands

`kantel exec` runs a command in a sandbox and waits for it. The command's output comes out on yours as it is written, and `kantel` exits with the command's exit code, so it works in scripts and `make` as the command would locally:

```sh
kantel exec sbx_g2yy5jhyqr 'cd app && npm test' || echo "tests failed"
```

One word is a shell command line, as above. Several words are a command and its arguments, which `kantel` quotes for you; put them after `--` when they have flags of their own:

```sh
kantel exec sbx_g2yy5jhyqr -- ls -la "my folder"
```

| Flag | What it does |
| --- | --- |
| `--cwd <dir>` | Run it in this directory instead of the sandbox user's home |
| `-e`, `--env K=V` | An environment variable for this command. Repeat it for more |
| `--timeout <time>` | Kill it after this long, in seconds or as `90s`, `5m` or `2h`, at most `24h`; it then exits `124`. Without it (or with `0`) a command has no limit on a microVM. An isolate stops one after 30 seconds unless this allows it longer, up to `10m` |
| `-d`, `--detach` | Start it, print its ID and answer at once: for servers and long jobs. It runs until it ends or its sandbox stops |
| `--stdin` | Send your terminal's input to the command: UTF-8 text only. Anything else is refused before the command starts; copy it in with `kantel scp` |

Ctrl+C ends the command in the sandbox as well as `kantel`, which exits `130`. So does closing the terminal, a termination signal, or whatever reads the output stopping, as `| head` does. When `kantel` has no chance to say so, because your computer sleeps or loses its connection for good, or `kantel` itself is killed outright, the command runs on until it ends or its sandbox stops: `kantel ps <sandbox>` lists it and `kantel kill <sandbox> <command>` ends it. To leave one running on purpose, start it with `--detach`.

### Servers and long jobs

A detached command keeps running after `kantel` answers. Follow it, see what is running, and stop it:

```sh
cmd=$(kantel exec sbx_g2yy5jhyqr -d -- 'cd app && npm run dev')
kantel logs sbx_g2yy5jhyqr              # the newest command's output so far, then more as it comes; Ctrl-C stops following
kantel logs sbx_g2yy5jhyqr "$cmd"       # one command's, as kantel attach does
kantel logs sbx_g2yy5jhyqr --tail 50 --no-follow   # its last 50 lines, without waiting for more
kantel ps sbx_g2yy5jhyqr                # the sandbox's commands, newest first
kantel kill sbx_g2yy5jhyqr "$cmd"
```

`kantel ps --json` has the end of each command's output, with `outputCut` where there is more; `attach` prints it from the start.

A kill can't arrive while the sandbox's host is out of reach, or while the sandbox is paused. `kantel kill` then says the command may still be running, and `kantel ps` shows it: kill it again once the host is back. On a paused sandbox, the kill goes as it resumes.

`logs` and `attach` exit with the command's exit code once it ends. Both take two flags:

- `--no-follow` prints what there is now and stops. It exits with the code of a command that has ended, and `0` for one still running, which it says on stderr. A script that needs to tell them apart reads `state` and `exitCode` from `--no-follow --json`.
- `--tail <n>` starts from the last `n` lines of the command's stdout, and of its stderr, and follows on from there. It looks at no more than the last 1 MiB of each, and reads only as much of it as those lines need. `--tail 0` starts with what comes next.

They print all Kantel keeps of the output: up to 64 MiB of each stream from a microVM, and the first 1 MiB from an isolate or a microVM whose host runs an older kantel-host ([what is kept, and where](/sandboxes/commands-and-files/#read-output-past-1-mib)). `kantel` says when some was cut: send a job's output to a file and copy the file out when it writes more than that.

`kantel exec` starts every command by its ID and follows it, so a command keeps running when its sandbox's host reconnects to Kantel or Kantel's gateway restarts, and `exec` and `attach` carry on following it, its output still coming as it is written. If `kantel` can't reach Kantel for two minutes, its own connection reset included, it stops following and exits `125` with the command's ID, which may still be running: `kantel attach <sandbox> <command>` picks it up again, from its output so far. If the start itself gets no answer, `kantel` can't know the ID and says so: `kantel ps <sandbox>` lists the command if it started. A host on a kantel-host from before this ends its commands when it reconnects, and says so in the command's stderr.

When Kantel itself refuses, `kantel` prints `kantel: <code>: <message>`, such as `kantel: conflict: …` for a stopped sandbox.

### Exit codes

Most commands exit `0` when they worked, `1` when they failed, `2` when `kantel` can't make sense of the command line, and `4` when it needs a credential that works.

`exec`, `attach`, `logs` and `ssh -- <command>` exit with the code of the command in the sandbox instead. When `kantel` itself fails, they exit `125`, whichever of those it was: a stopped sandbox, a name it doesn't know, a key that doesn't work, a mistyped flag or no connection. So a script can tell that its tests never ran from tests that failed:

```sh
kantel exec sbx_g2yy5jhyqr -- npm test
case $? in
  0) echo "passed" ;;
  125) echo "kantel couldn't run them" ;;
  *) echo "failed" ;;
esac
```

- A command may exit `125` itself, as `docker run` does. `kantel`'s own failures are on stderr, starting `kantel:`, or as `{"error": …}` with `--json`.
- `exec --status` and `exec --kill` don't pass a command's code on, so they exit as other commands do.
- In a microVM, `ssh -- <command>` is your computer's `ssh`, which exits `255` when it can't connect or loses its connection. `exec` is the better one for a script.
- Releases before this exited `1`, `2` or `4` for their own failures here too. A script that looks for those from these four commands needs `125`.

## Copying files

`kantel scp` copies between your machine and a sandbox, with `<sandbox-id>:<path>` naming the sandbox's side. A path without a leading `/` is under the sandbox user's home.

```sh
kantel scp ./report.txt sbx_g2yy5jhyqr:/home/user/       # a file into a directory
kantel scp sbx_g2yy5jhyqr:out.zip .                      # a file out
kantel scp -r ./site sbx_g2yy5jhyqr:/srv/site            # a directory in
kantel scp -r sbx_g2yy5jhyqr:build ./build               # a directory out
```

`kantel push <sandbox> [dir]` copies a directory, the current one by default, to `/home/user/<its name>` (or `--to <path>`). In a git repository it sends the files git tracks and the new ones `.gitignore` doesn't leave out, so `node_modules`, build output and `.git` stay behind. Executable bits are kept; files you deleted locally stay in the sandbox.

Push also leaves credentials behind, at any depth, and names each one it skips on stderr:

- Always: `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.netrc`, `.pypirc` and `.docker/config.json`, even when git tracks them.
- Unless git tracks the file: `.claude`, `.codex` and `.cursor`, which hold agents' sign-ins, `.npmrc`, and `.env` files such as `.env.local`. `.env.example`, `.env.sample` and `.env.template` go. A project's committed `.claude/settings.json` goes; your untracked `.claude/settings.local.json` doesn't.
- Links that resolve outside the directory, or to a file left out above.

`--no-default-excludes` sends the first two groups too; links outside the directory never go. Push refuses a directory inside one it leaves out, such as `~/.ssh`, unless you add `--no-default-excludes`. It refuses your home directory, or a directory holding it or Kantel's config directory (`~/.config/kantel`), unless you add `--allow-home`; even then Kantel's config directory, which holds your API key, stays behind, and nothing inside it is ever pushed.

### Syncing a git checkout

When the sandbox already has a clone of your repository, such as one made from a [saved snapshot](/snapshots/saved/) with its dependencies installed and its build caches warm, `kantel sync <sandbox>` sends only the difference. Push sends every file, which takes minutes on a monorepo of 20,000 ([#726](https://github.com/lleverage-ai/kantel/issues/726)); sync sends one patch against the commit the clone started from:

```sh
kantel sync sbx_g2yy5jhyqr                            # this repository, to /home/user/<its name>
kantel sync sbx_g2yy5jhyqr ~/src/app --to /srv/app    # another repository, to another clone
```

```
Synced /home/user/lleverage in sbx_g2yy5jhyqr (467 files changed: a 2.5 MiB patch, 812 KiB sent) on 9540593c20 (.kantel-base-sha) in 2.4s. Both trees are 24ec943e03.
```

The commit it diffs against, the base, is the first of:

1. `--base <commit>`.
2. The checkout's `.kantel-base-sha` file, for a checkout whose HEAD has moved on since it was made.
3. The `git.base` [label](/snapshots/saved/#record-what-it-holds-and-how-fresh-it-is) on the snapshot the sandbox was made from.
4. The checkout's HEAD.

Your repository must have the base too: when it doesn't, sync says so, and `git fetch origin <commit>` gets it.

Here, sync stages your working tree in a copy of your index, so yours isn't touched, and with objects of its own, so nothing it reads is left in your repository: your tracked changes, deletions and mode changes, and the new files `.gitignore` doesn't leave out. `git diff-tree --binary` from the base to that tree is the patch, binary files and links included. It goes up gzipped. In the sandbox, one command runs `git clean -fd`, which keeps the files the checkout's `.gitignore` leaves out, such as `node_modules` and build output, then `git reset --hard <base>` and `git apply --index`. Two syncs into one checkout take turns. Last, it checks that `git write-tree` names the same tree on both sides, and that the files match the index. Anything else in the checkout is lost: its own commits, changes and untracked files.

It fails, and says which, when no base is recorded, when the base isn't in your repository or the sandbox's clone, when the patch doesn't apply, and when the trees don't match after it. A failure before the patch applies leaves the checkout as it was; one after the reset leaves it at the base.

Sync leaves out what push would, but only among the files that changed: credentials, and new `.claude`, `.codex`, `.cursor`, `.npmrc` and `.env` files. Each stays at the base's version, and is named on stderr; `--no-default-excludes` sends them. As push does, it refuses a repository in Kantel's config directory or in one it leaves out, such as `.ssh`, and your home directory, or one that holds it, without `--allow-home`; Kantel's own config never goes, whatever the flags. It sends the whole repository, whichever of its directories you name, but not what's in submodules or a repository inside it, and Git LFS files go as their pointers. It needs a microVM with git, gzip and flock, which Kantel's image has.

Both push and scp go through Kantel's files API, so they work on isolates as well as microVMs and need no SSH. A file over 1 MiB comes out in one stream, or in ranged reads where its host can't stream files (an isolate, an older host or Kantel), and goes in in raw parts, or in smaller ones that a command in the sandbox joins where the host doesn't take those. In a sandbox, a file already at the path is replaced only once the whole new one is there, and so is a link, which isn't followed. A directory goes into a microVM as one gzipped tar, sent as it is made. The tar is unpacked aside before any of it is put in place, so one that doesn't all arrive changes nothing there. Up to 6 files, of at most 1 MiB together, go one by one instead, as does anything into an isolate, or where the sandbox can't unpack a tar: if that fails part way, the files already sent stay. With `scp -r`, a microVM packs a directory's files of up to 1 MiB in one gzipped tar in its `/tmp`, which goes once they're here, and the larger ones follow by themselves; an isolate, or an image without GNU tar, sends every file by itself, as does a microVM that can't pack the directory within 10 minutes, and `kantel` says so. The tar is kept in a hidden temporary file on the disk you copy to until all of it has been checked, so a damaged one changes nothing there; that disk needs room for it as well as for the files. `kantel files` (`ls`, `cat`, `put`, `get`, `rm`) works on one file at a time, and `files put` sends at most 1 MiB. `files put --no-replace` writes only where nothing is, and then takes a file of any size into a microVM.

## Ports, SSH, desktop and browser

```sh
kantel port expose sbx_g2yy5jhyqr 3000          # an HTTPS URL for port 3000, with a token in it
kantel port expose sbx_g2yy5jhyqr 3000 --public # one anyone can open
kantel ssh sbx_g2yy5jhyqr                       # a shell: SSH in a microVM, a pseudo-shell in an isolate
kantel ssh sbx_g2yy5jhyqr -- uname -a           # one command, with its exit code
kantel desktop sbx_g2yy5jhyqr                   # opens its desktop in your browser
kantel browser sbx_g2yy5jhyqr                   # starts Chromium: opens its live view, prints its CDP URL
```

- `port expose` prints the port's [URL](/sandboxes/public-ports/). Unless `--public`, it carries a token: anyone with the whole URL can open it. `kantel port list <sandbox>` shows a sandbox's ports and `kantel port hide <sandbox> <port>` stops one working.
- `ssh` makes a key pair the first time and keeps it under `~/.config/kantel/ssh/`. After `--` it runs that command instead of a shell; `--print` prints the `ssh` command that connects instead of running it. `--public-key ~/.ssh/id_ed25519.pub` lets in your own key. An isolate has no SSH, so there `ssh` is a pseudo-shell over the commands API that upgrades to a microVM and SSH when a command needs one. See [SSH](/sandboxes/ssh/).
- `desktop` and `browser` open their page when you're at a terminal, and only print it otherwise or with `--print`. The URLs carry short-lived tokens. Drive the browser with [Playwright](/sandboxes/desktop-and-browser/#drive-it-with-playwright) and the CDP URL `browser` prints.

## Environments and protected variables

An [environment](/sandboxes/environments/) holds the variables, secret files, repositories and egress rules a new sandbox starts with. A protected variable never enters the sandbox: it gets a `kph_…` placeholder, which the egress proxy swaps for the value only in requests to the destinations you bind it to.

```sh
kantel env create work
printf '%s' "$GH_TOKEN" | kantel env set work GH_TOKEN --value-stdin --protected --bind api.github.com
kantel env set work NODE_ENV=development
kantel new --env work
```

- `env set` takes the environment first, or as `--env <env>`. `--bind <domain>[/path-prefix][:METHOD,METHOD]` says where a protected value may go, such as `api.openai.com/v1/:POST,GET`; repeat it for more. `--value-stdin` reads the value from stdin, which keeps it out of your shell's history and the process list.
- Setting a protected variable again with a new value rotates it: running sandboxes keep their placeholder and send the new value. It stays protected unless you give `--plain`, and it keeps the bindings the variable has when the new value is written, including any changed since. If someone removed it or made it plain in the meantime, the rotation is refused rather than saving the new value unprotected. `--keep-value` with new `--bind`s changes where it may go without entering it again.
- `env show <env>` shows a plain variable's value, but for a protected one only `protected` and its bindings. No command prints a protected value, with or without `--json`.
- `env file <env> <path>` adds a secret file from `--from <file>` or stdin, with `--mode` (default `0600`), and `env file rm` removes one. `env repo add <env> <url> [--path] [--ref]` clones a repository into new sandboxes, and `env repo rm` stops it.
- `env grant <env> allow|deny <domain> [--method M]… [--path P]…` adds an [egress rule](/sandboxes/egress-proxy/#rules-for-an-environment-or-one-sandbox) for the environment's sandboxes, and `grant <sandbox> …` one for a single sandbox. `env grant rm` and `grant rm` remove one by its ID. Each of these edits sends the list as it read it, and Kantel refuses the write if the list changed in between, so the command reads it again and redoes the edit rather than undoing someone else's change. The domain `*` is every domain.
- `egress <sandbox>` prints the sandbox's [egress log](/sandboxes/environments/#the-egress-log): each request's time, method, domain and path, whether it was allowed, the refusal's code or the rule that decided, and the protected variables swapped in. `--denied` shows refusals only.
- `egress policy` shows what every sandbox in the account may reach, as the console's Egress page does, and `egress policy set <anything|allowed|nothing>` chooses it. `egress policy allow <domain>…` and `egress policy deny <domain>…` add to its lists, and take off them with `--remove`.

An environment is named by its name or its `env_…` ID.

## Coding agents

In a project, run:

```sh
kantel agent setup
```

For each coding agent it finds on this computer, it writes Kantel's block into `AGENTS.md` (read by Codex, pi and Cursor) or `CLAUDE.md` (Claude Code), replacing an older one and leaving the rest of each file alone, installs a `kantel` skill in `.agents/skills/kantel/` (Codex and pi) or `.claude/skills/kantel/` (Claude Code), and registers Kantel's [MCP server](/tools/mcp-server/) where the agent takes one. They tell the agent when to use a sandbox and how, with the commands on this page. `--for claude` (or `codex`, `cursor`, `pi`) names the agents, `--no-mcp` leaves the MCP server out, `--global` sets up every project, without the `.md` files, and `--dry-run` only shows what it would do. Nothing it writes holds a key: the agent uses your sign-in, or a key of its own in `KANTEL_API_KEY`:

```sh
kantel key create coding-agent --preset agent --expires-days 30
```

To do it by hand, `kantel agent show` prints each agent's setup. See [Set up an agent by hand](/coding-agents-by-hand/).

## Output for scripts

Every command takes `--json`, which prints Kantel's answer as it is, as the [API reference](/api/reference/) describes it:

```sh
id=$(kantel new --type microvm --json | jq -r .id)
kantel exec "$id" -- uname -a
kantel stop "$id"
```

In fish, use `set id (kantel new --type microvm --json | jq -r .id)`.

When Kantel can't be reached, or a proxy in front of it fails (a 502, 503 or 504 that isn't Kantel's own answer), `kantel` sends a call again that is safe to send twice: any read, such as `info`, `list` or a poll, and a create, fork or command, which carry an `Idempotency-Key` so Kantel does them once. It waits 0.5, 1, 2 and 4 seconds between the five tries, then [fails](#exit-codes) saying why. Other changes, such as `stop`, `delete` or a file's write, are sent once, since the first may have happened.

## Commands

`kantel help` shows the everyday commands and the groups, `kantel help --all` lists every command, and `kantel help <command>` (or `--help` after one) shows its flags; the [command reference](/tools/cli-reference/) has them all. `ls` is short for `list` and `rm` for `delete`. The first CLI's spellings, such as `kantel sandbox create` and `kantel sandbox get`, still work.

| Group | Commands |
| --- | --- |
| Signing in | `login [--key-stdin] [--no-browser] [--wait] [--account-key]`, `logout`, `whoami`, `token list`, `token create [--preset] [--scope]… [--only <account>]…`, `token revoke` |
| [Accounts and organisations](/accounts/organisations/) | `org list`, `org use <account>`, `org show`, `org create [--visibility] [--use]`, `org join`, `org set`, `org usage [--days]`, `org leave --yes`, `org delete --yes`, `member list`, `member role`, `member rm`, `invite list`, `invite create [--email] [--role]`, `invite revoke` |
| [Sandboxes](/sandboxes/lifecycle/) | `new [--size S \| --vcpus N --memory GB] [--from <snapshot> \| --template <template>]`, `sizes`, `list [--all] [--mine] [--every-account]`, `info`, `start`, `stop [--pause] [--no-wait]`, `resume`, `recover`, `restart [--latest --yes]`, `fork [--count N]`, `delete --yes`, `extend <sandbox> [time\|never]`, `rename <sandbox> <name>`, `usage` |
| [Commands](/sandboxes/commands-and-files/) | `exec [-d] [--timeout <time>]`, `attach`, `ps`, `kill` |
| [Files](/sandboxes/commands-and-files/) | `scp [-r]`, `push`, `sync`, `files ls`, `files cat`, `files put`, `files get`, `files rm` |
| [GitHub Actions runners](/sandboxes/github-runners/) (experimental) | `runners list`, `runners show [github]`: the queue, the runners and why jobs wait |
| [Ports](/sandboxes/public-ports/), [SSH](/sandboxes/ssh/), [desktop and browser](/sandboxes/desktop-and-browser/) | `port expose <sandbox> <port>`, `port list`, `port hide`, `ssh`, `desktop`, `browser` |
| [Snapshots](/snapshots/history/) | `snapshot list`, `snapshot info <id or name>`, `snapshot take`, `snapshot save <sandbox> <name> [--label k=v]…`, `snapshot files`, `snapshot rm <id or name> --yes` |
| [Templates](/concepts/#templates) (experimental) | `template list`: what `kantel new --template` makes microVMs from |
| [Environments](/sandboxes/environments/) and [egress](/sandboxes/egress-proxy/) | `env list [sandbox]`, `env create`, `env show`, `env delete --yes`, `env set [--protected] [--bind …] [--value-stdin] [--keep-value]`, `env unset`, `env file`, `env file rm`, `env repo add`, `env repo rm`, `env grant`, `env grant rm`, `egress [--denied]`, `grant`, `grant rm` |
| [API keys](/accounts/api-keys/) | `key list`, `key create`, `key rotate`, `key revoke` |
| [Webhooks](/monitoring/webhooks/), events and [OpenTelemetry](/monitoring/opentelemetry/) | `webhook list`, `webhook create`, `webhook rm`, `webhook test`, `events`, `telemetry get`, `telemetry set`, `telemetry rm` |
| [Your own hosts](/own-hosts/) (experimental): machines of your own | `hosts add [name]`, `hosts list`, `hosts info`, `hosts drain [--off]`, `hosts rm` |
| [Coding agents](/coding-agents/) | `agent setup`, `agent show`, `mcp` |
| This command | `update [--check] [--version V] [--force]`, `version`, `help`, `completion` |

`kantel key create agent --preset agent` makes a key for a coding agent and prints its secret once. The other presets are `ci`, `read-only` and `admin`; `--scope` picks scopes one by one, `--sandbox` limits the key to one sandbox and `--expires-days` sets when it stops working.

Listing and joining hosts moved to the operators' command: `kantel-admin host list` and `kantel-admin host add`. See [Hosts](/hosts/).

<!-- Sources: apps/cli/internal/kantel/update.go, apps/cli/internal/kantel/notice.go, apps/cli/install-cli.sh, apps/cli/internal/kantel/environments.go, auth.go, transfer.go, agents.go, session.go; device sign-in: packages/compute/src/credentials.ts (startDeviceLogin, approveDeviceLogin) -->
