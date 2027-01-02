---
title: MCP server
description: Connect Claude Code, Codex, Cursor or any MCP client to Kantel with kantel mcp, the tools it offers, and what an agent's key lets it do.
sidebar:
  badge:
    text: Experimental
    variant: caution
---

:::caution[Experimental]
The MCP server calls Kantel's compute API, which every control plane serves. Its tools may still change.
:::

`kantel mcp` is an [MCP](https://modelcontextprotocol.io/) server that gives a coding agent tools to make sandboxes, run commands and move files in them, open their ports and browsers, and save snapshots. It's part of the [`kantel` command](/tools/cli/): the agent's client starts it and talks to it over stdin and stdout, and it calls your control plane with the key in its environment.

## Before you start

1. [Install the `kantel` command](/tools/cli/#install-it), so `kantel` is on your `PATH`.
2. Make the agent a key of its own with the `agent` preset. It can make, drive, stop and snapshot sandboxes, but can't delete them or change your account:

   ```sh
   kantel key create agent --preset agent
   ```

   It prints the key's secret once. Put it in `KANTEL_API_KEY` for the commands below:

   ```sh
   export KANTEL_API_KEY=ksk_...
   ```

In the commands below, put your control plane's address in place of `http://127.0.0.1:58090`. `kantel agent show` prints the same setup with the address you're signed in to filled in, and never with a key in it. Each starts `kantel` by name, so it needs `kantel` on the `PATH` the client starts it with, not `npx kantel`: the command isn't on npm. If `kantel` isn't on your `PATH`, `kantel agent show` says so and prints the setup with its full path instead.

## Claude Code

```sh
claude mcp add kantel -e KANTEL_URL=http://127.0.0.1:58090 -e KANTEL_API_KEY=$KANTEL_API_KEY -- kantel mcp
```

That adds it for the project you're in. To have it in every project, start with `claude mcp add --scope user kantel` instead. `claude mcp list` shows whether it connects.

Claude Code waits for a tool call as long as `MCP_TOOL_TIMEOUT` says, which is about 28 hours when it isn't set, so Kantel's longest waits fit. If you've set it lower, give Kantel its own limit: add `"timeout": 660000` (milliseconds) to the `kantel` entry in `~/.claude.json` or `.mcp.json`.

## Codex

```sh
codex mcp add kantel --env KANTEL_URL=http://127.0.0.1:58090 --env KANTEL_API_KEY=$KANTEL_API_KEY -- kantel mcp
```

Codex gives a tool call 60 seconds unless told otherwise, and a Kantel tool can wait up to 10 minutes. `codex mcp add` has no flag for it, so add `tool_timeout_sec = 660` under `[mcp_servers.kantel]` in `~/.codex/config.toml`. Or add all of it there yourself, with the key's secret in place of `ksk_...`:

```toml
[mcp_servers.kantel]
command = "kantel"
args = ["mcp"]
env = { KANTEL_URL = "http://127.0.0.1:58090", KANTEL_API_KEY = "ksk_..." }
tool_timeout_sec = 660
```

## Cursor and other clients

Most MCP clients take a JSON entry like this one. For Cursor it goes in `.cursor/mcp.json` in a project, or `~/.cursor/mcp.json` for every project:

```json
{
  "mcpServers": {
    "kantel": {
      "command": "kantel",
      "args": ["mcp"],
      "env": { "KANTEL_URL": "http://127.0.0.1:58090", "KANTEL_API_KEY": "ksk_..." }
    }
  }
}
```

If your client has a tool timeout, make it at least 660 seconds.

pi doesn't take MCP servers. It uses the `kantel` command through its shell instead: see [Use from your coding agent](/coding-agents/).

## Tools

| Tool | What it does |
| --- | --- |
| `sandbox_create` | Make a sandbox and wait until it runs. The agent chooses `type`, `isolate` or `microvm`, and the tool's description says when each fits. A microVM's machine is a `size`, or `vcpus` and `memoryGb`, with `diskGb` for its disk; `from` starts it from a snapshot, whose type it takes, `template` makes a microVM from one of the account's [templates](/concepts/#templates), where the deployment has them on, and `environments` with some of the account's environments |
| `sandbox_list`, `sandbox_get` | The account's sandboxes, a page at a time with `cursor` and only those with given `labels` if asked, or one with its state, capabilities and stop time |
| `sandbox_stop`, `sandbox_resume` | Stop one, keeping its disk (`pause` keeps a microVM's memory too), and bring it back. It brings back one in error too; with `recover` it restarts the machine of one that is stuck, or that a resume couldn't start, and with `latestBase` it restarts one on the latest base image, which loses its memory |
| `sandbox_extend` | Have a running sandbox stop so many minutes from now, instead of when it was going to |
| `sandbox_rename` | Give a sandbox another name |
| `sandbox_upgrade` | Turn an isolate into a microVM with the same ID, files (in `/home/user/workspace`, `/workspace` linked there), env and egress rules, and wait until it runs. It takes the same `size`, `vcpus`, `memoryGb` and `diskGb`. The tool's description tells the agent to use it when a command needs a microVM, and `autoUpgrade` on `sandbox_create` has an isolate do it by itself. `from` (and `autoUpgradeFrom` on `sandbox_create`) starts the microVM from a snapshot of one, such as the project's prepared one |
| `sandbox_fork` | Copies of a sandbox, `count` at a time |
| `sandbox_delete` | Delete one for good. An `agent` key isn't allowed to |
| `sandbox_exec` | Run a command line and wait for it: its exit code, stdout and stderr, each cut to about 64 KiB. With `detached`, start it and answer its ID at once |
| `command_get`, `command_list`, `command_kill` | A command's state and output, waiting up to `waitMs` for it to end, or the part of its stdout or stderr from an `offset`; a sandbox's commands, a page at a time with `cursor`; mark one killed |
| `file_read`, `file_write`, `file_list` | A sandbox's files, as text or base64: a read answers 64 KiB, or `length` bytes from `offset`, and says when there is more; a write is up to 1 MiB, and with `ifAbsent` is made only where nothing is; a directory's entries come a page at a time with `cursor` |
| `port_expose` | An HTTPS URL for a port in the sandbox |
| `sandbox_egress` | The sandbox's [outbound requests](/sandboxes/environments/#the-egress-log), newest first: allowed or denied, and by which rule, with the rules that apply to it; only the refused ones with `denied` |
| `snapshot_save`, `snapshot_list` | Save a sandbox's state under a name, and list saved snapshots or one sandbox's history, a page at a time with `cursor` |
| `browser_open`, `desktop_open` | URLs to watch and drive a microVM's browser or desktop, and the browser's CDP URL |

A tool's `sandboxId` takes a sandbox's name too, where only one in the account has it.

When Kantel refuses a call, such as `sandbox_delete` with an `agent` key or `browser_open` on an isolate, the tool answers with Kantel's error code and message rather than failing, so the agent can read what went wrong and try something else.

The tools leave out what a sandbox costs: where a deployment has set no prices, the API's figures aren't real ones. `kantel usage` shows the cost where it has.

## Long calls

A command that needed a microVM says so in its answer (`needsMicrovm`), with what to do: `sandbox_upgrade`, then run it again. In an isolate with `autoUpgrade`, `sandbox_exec` answers the command run again in the microVM (`rerunOf`), and `command_get` on a detached one that was run again names the new one (`rerunAs`).

`sandbox_exec` waits up to its `timeoutMs`: 30 seconds unless the agent asks for more, and at most 10 minutes (24 hours for a microVM's detached command, which isn't waited for), after which the command is killed. `sandbox_create`, `sandbox_fork`, `sandbox_upgrade` and `sandbox_resume` wait until the sandbox runs, `sandbox_stop` until it has stopped (unless `wait` is `false`), and `snapshot_save` until the snapshot is saved.

While a call waits, the server sends the client a progress notification every 15 seconds if the request asked for them with a progress token. Claude Code counts these against its idle timeout, but not its tool timeout. When the client cancels a call, the server stops waiting and sends no answer. What it started carries on: a command runs to its own timeout.

For a command that might outlast the client's tool timeout, the agent runs `sandbox_exec` with `detached`, which answers the command's ID at once. `command_get` with `waitMs` then waits up to that long for it to end, and answers its exit code and output. If it's still running, the answer says so and tells the agent to call `command_get` again. `command_list` finds a command whose call the client gave up on.

A detached command has no time limit unless `sandbox_exec` gives it a `timeoutMs`, but it ends when its sandbox stops, as one does by itself after an hour unless `sandbox_extend` gives it longer or `autoStopMinutes` said otherwise. `command_kill` stops it and every process it started. On a host whose kantel-host predates `exec-control`, the old limits still apply: a detached command ends after about 2 minutes on a microVM, and `command_kill` only marks it killed, so end it with `sandbox_exec` too, such as `pkill -f`. A kill also doesn't arrive while the sandbox's host is out of reach, or while it is paused, when it goes as the sandbox resumes. `command_kill` and `command_get` say when a killed command may still be running, and what to do. An isolate runs a command for at most 30 seconds unless its `timeoutMs` says otherwise, detached or not.

## Check it by hand

The server speaks newline-delimited JSON-RPC on stdin and stdout, so you can try it without an agent:

```sh
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"check","version":"1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | KANTEL_URL=http://127.0.0.1:58090 kantel mcp | jq -r 'select(.id == 2) | .result.tools[].name'
```

It prints the tool names above. A wrong key shows up only when a tool runs: the tool answers `unauthenticated`.

<!-- Sources (99a1829a): packages/cli/src/mcp.ts, packages/cli/src/agents.ts, packages/cli/README.md; tools/list and tools/call run against packages/compute/src/serve.ts -->
