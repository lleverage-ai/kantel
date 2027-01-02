---
title: Use from your coding agent
description: Let Claude Code, Codex, Cursor or pi make and drive Kantel sandboxes from your machine, set up with one command, kantel agent setup.
sidebar:
  badge:
    text: Experimental
    variant: caution
---

:::caution[Experimental]
The agent drives Kantel through the compute API, which every control plane serves. Its shapes may still change.
:::

A coding agent on your machine can do its risky or heavy work in a Kantel sandbox instead of on your laptop: run a test suite on a clean Linux, try a migration, start Docker, open a browser, or fork five copies to try five fixes. The agent stays where it is, and one command teaches it to use Kantel.

## Set it up

[Install the `kantel` command](/tools/cli/#install-it) and sign in with `kantel login`, if you haven't yet. Then, in your project:

```sh
kantel agent setup
```

That's all. It finds the coding agents on this computer (Claude Code, Codex, Cursor and pi) and sets up the project for each of them. To see every file and command first, add `--dry-run`. It asks before it changes anything outside the project, such as Codex's settings.

## Try it

Ask the agent something like: "Run this repository's tests in a Kantel sandbox and tell me what fails." It should make a sandbox, clone or copy the code in, run the tests, report, and stop the sandbox.

Claude Code asks, the first time it starts in the project, whether to use the project's MCP server: say yes.

## What it sets up

| For | Instructions | Skill | MCP server |
| --- | --- | --- | --- |
| Claude Code | `CLAUDE.md` | `.claude/skills/kantel/` | yes, for this project |
| Codex | `AGENTS.md` | `.agents/skills/kantel/` | yes, in your own settings, as Codex has no others |
| Cursor | `AGENTS.md` | | yes, in `.cursor/mcp.json` |
| pi | `AGENTS.md` | `.agents/skills/kantel/` | pi takes none: it runs `kantel` in its shell |

The instructions say when to use a sandbox, and go in a block of their own, with the rest of the file left alone. The skill says how, with the same `kantel` commands you use. The [MCP server](/tools/mcp-server/) gives the agent tools for the same things. Run `kantel agent setup` again after an update: it changes only what is out of date.

| Option | What it does |
| --- | --- |
| `--global` | Sets up every project: the skill goes under your home and the MCP server in your own settings, with no instructions files |
| `--no-mcp` | Leaves the MCP server out, so the agent uses the `kantel` command alone |
| `--for claude` | Sets up only that agent. Repeat it for more: `claude`, `codex`, `cursor` or `pi` |

## Give the agent a key of its own

This is optional. The agent uses your own sign-in until you give it a key, and nothing the setup writes holds one. A key with the `agent` preset is safer: it can make, drive, stop and snapshot sandboxes, but can't delete them or change your account.

```sh
kantel key create coding-agent --preset agent --expires-days 30
```

It prints the key's secret once. Set it as `KANTEL_API_KEY` where the agent runs, as [Set up an agent by hand](/coding-agents-by-hand/#1-give-the-agent-a-key) shows.

## Let it work without asking

- **Claude Code** asks before each tool call and each command. To let it use Kantel without asking, add `"mcp__kantel"` to `permissions.allow` in your settings, and `"Bash(kantel:*)"` for the `kantel` command. Give it [a key of its own](#give-the-agent-a-key-of-its-own) first: with your sign-in, the command can delete sandboxes too.
- **Codex** blocks network access from the commands it runs in its default sandbox, so there the `kantel` command can't reach Kantel. The MCP server isn't held to that. To use the command too, allow it in `~/.codex/config.toml`:

  ```toml
  [sandbox_workspace_write]
  network_access = true
  ```

- **pi** runs commands without a sandbox of its own, so it reaches Kantel as it is.

To set up another agent, one without the `kantel` command, or each part yourself, see [Set up an agent by hand](/coding-agents-by-hand/).

<!-- Sources (5040e8449): apps/cli/internal/kantel/agentsetup.go, apps/cli/internal/kantel/agents.go; agent setup and its --dry-run run in an empty home -->
