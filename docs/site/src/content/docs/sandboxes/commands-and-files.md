---
title: Commands and files
description: Run a command in a sandbox and read its exit code and output, run long commands in the background, and read, write, list and delete the sandbox's files.
sidebar:
  badge:
    text: Experimental
    variant: caution
---

:::caution[Experimental]
These routes are part of Kantel's API, which every control plane serves. Their shapes may still change.
:::

The examples use `KANTEL_URL`, `KANTEL_API_KEY` and the `kantel` client set up in [Create and manage sandboxes](/sandboxes/lifecycle/#before-you-start). Running commands needs a key with `exec`, and files need `files`. The sandbox must be running: a call made while it starts waits for it, and a call to a stopped one answers `409`, so resume it first. See [When the sandbox isn't running](#when-the-sandbox-isnt-running).

## Run a command

Send a command line. A microVM runs it with `bash -lc`, in the sandbox user's home (`/home/user`), and an isolate runs it in its own shell, in `/workspace`. A relative `cwd` or file path starts from the same place. The call answers when the command ends:

```sh
curl -s "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/commands" \
  -H "authorization: Bearer $KANTEL_API_KEY" \
  -H "content-type: application/json" \
  -d '{"command": "cd app && npm test", "timeoutMs": 120000}' | jq '{state, exitCode, stdout}'
```

```ts
const run = await kantel.runCommand("sbx_4kq9x2mt", { command: "cd app && npm test", timeoutMs: 120_000 });
if (run.exitCode !== 0) console.error(run.stderr);
```

The answer is a [Command](/api/reference/types/#command):

```json
{
  "id": "cmd_9a8b7c",
  "sandboxId": "sbx_4kq9x2mt",
  "command": "cd app && npm test",
  "state": "exited",
  "exitCode": 0,
  "stdout": "Tests: 42 passed, 42 total\n",
  "stderr": "",
  "truncated": false,
  "startedAt": 1793660400000,
  "endedAt": 1793660431200,
  "durationMs": 31200
}
```

Check `exitCode`, not the HTTP status: a command that fails still answers `200`, with its own exit code. Beside `command`, the body takes:

| Field | What it does |
| --- | --- |
| `cwd` | The directory to run in. Default the sandbox user's home |
| `env` | More environment variables, for this command only |
| `stdin` | Text to send to its standard input |
| `timeoutMs` | How long to wait. Default 30,000 (30 seconds), at most 600,000 (10 minutes). A detached command has no limit unless you give one, which in a microVM may be up to 86,400,000 (24 hours) |
| `detached` | Start it and answer at once. See [below](#long-commands-and-servers) |

A command still running at `timeoutMs` is killed, and the answer has `state: "timed_out"`. `stdout` and `stderr` each hold up to 1 MiB; when there was more, `truncated` is `true`, and you can [read the rest](#read-output-past-1-mib).

Commands are safe to retry with an `Idempotency-Key` header: a retry with the same key answers the first run and doesn't run it again, detached or not. The same key with another command is `422` with `refused`. If the first call failed part way or stopped answering, the command may have run: a retry with the same key is `409` `conflict` with `details.idempotencyKey: "held"`, and doesn't run it. List the sandbox's commands to see, then use a new key. Without a key, a retry that reached Kantel the first time runs the command twice, so send one with anything that isn't safe to run twice. The `kantel` CLI and its MCP server send one with every command. See [Safe retries](/api/reference/#safe-retries).

Writing a file needs no key: writing the same content again leaves the same file.

## Long commands and servers

A detached command answers at once, in `state: "running"`, and runs with no time limit unless you give it a `timeoutMs`. Use it for a dev server, a long build or an agent's own loop:

```sh
curl -s "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/commands" \
  -H "authorization: Bearer $KANTEL_API_KEY" \
  -H "content-type: application/json" \
  -d '{"command": "cd app && npm run dev -- --host 0.0.0.0 --port 3000", "detached": true}' | jq -r .id
```

Read it back by its ID for its state, its output so far while it runs (on a microVM, for any command, detached or not), and once it has ended its exit code and output (up to 1 MiB of each stream, as for any command; [read the rest](#read-output-past-1-mib) by range). Kill it when you're done:

```ts
const server = await kantel.runCommand("sbx_4kq9x2mt", {
	command: "cd app && npm run dev -- --host 0.0.0.0 --port 3000",
	detached: true,
});
const now = await kantel.getCommand("sbx_4kq9x2mt", server.id);
console.log(now.state, now.stdout);
await kantel.killCommand("sbx_4kq9x2mt", server.id); // state: "killed"
```

### Follow it as it runs

To show a command's output as it comes, or wait for it to end, call `followCommand` rather than `getCommand` on a timer. Kantel holds the call until there is more output than you have, or the command ends, or `waitMs` is up (20 seconds unless you say, at most 25), so a quiet command costs a few calls a minute and its end reaches you at once:

```ts
const read = { stdout: 0, stderr: 0 };
for (;;) {
	const { command, stdout, stderr } = await kantel.followCommand("sbx_4kq9x2mt", server.id, {
		stdoutOffset: read.stdout,
		stderrOffset: read.stderr,
	});
	for (const part of [stdout, stderr]) {
		if (part === undefined) continue;
		const bytes = Buffer.from(part.content, "base64");
		process[part.stream].write(bytes);
		read[part.stream] = part.offset + bytes.length;
	}
	if (command.state !== "running" && [stdout, stderr].every((part) => !part || read[part.stream] >= part.size)) break;
}
```

The answer is a [CommandFollow](/api/reference/types/#commandfollow): the command without its output, and each stream you gave an offset for, when there is more of it. Output shows within about a second while it comes, and within about two after a quiet spell. Leave the offsets out to wait for the end alone. With `outputAtEnd: true` beside them it waits for the end alone too, and answers it with the output from them. Once the command has ended, a stream that isn't in the answer can't be read now, and [`readCommandOutput`](#read-output-past-1-mib) says why. A gateway holds at most 32 of these calls for a sandbox and 256 for a caller at once; past that it answers `429` with `exhausted`, so call `getCommand` every few seconds instead. A control plane from before this route answers `404`.

`kantel exec`, `kantel attach` and the MCP server's `command_get` with `waitMs` follow commands this way.

A kill ends the command and every process it started. Killing a command that has already ended answers it as it is. A stop ends every running command, so after a resume from a stop, start your servers again. A paused sandbox's programs carry on when it resumes, and so do its commands: each stays `running` while it is paused, with its ID, and a detached one's status, output and kill work once it has resumed. A call waiting on a foreground one waits through the pause and gets its real output and exit code once it has resumed. A kill made while it is paused reaches the command as it resumes. Whatever lets a paused sandbox's memory go (a stop, a delete, a start rather than a resume, a restart on the latest base, or a move that restarts it) kills its running commands, and each one's `stderr` says why. A foreground command carries on through a pause only where the sandbox's kantel-host and guest image are recent enough; otherwise its call ends with the pause.

A detached command doesn't keep its sandbox running: the sandbox still stops at its `stopsAt` (see [auto-stop](/sandboxes/lifecycle/#auto-stop-and-extending)), so give a long job a sandbox with a later stop time, or none.

An isolate on a kantel-host runs a command in its own shell rather than as a process, so a command there stops after 30 seconds unless its `timeoutMs` says otherwise, detached or not.

On a self-hosted host, detached commands with no limit and kills that stop the process need a kantel-host that has them. On an older one, a detached command still stops at that host's own limit (2 minutes on a microVM), and a kill marks the command killed but can't stop its process. The command's `stderr` says so in either case. Upgrade the host's kantel-host to fix both.

## Read output past 1 MiB

A command's `stdout` and `stderr` hold the first 1 MiB of each stream. A microVM keeps more: up to 64 MiB of each of a command's streams, on the sandbox's own disk. Read any part of it by `offset` and `length`, while the command runs and after it ends, as you read a big file:

```sh
curl -s "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/commands/cmd_9a8b7c/output?stream=stdout&offset=1048576&encoding=base64" \
  -H "authorization: Bearer $KANTEL_API_KEY" | jq '{offset, size, ended, truncated}'
```

```ts
let offset = 0;
for (;;) {
	const part = await kantel.readCommandOutput("sbx_4kq9x2mt", "cmd_9a8b7c", { stream: "stdout", offset, encoding: "base64" });
	process.stdout.write(Buffer.from(part.content, "base64"));
	offset = part.offset + Buffer.from(part.content, "base64").length;
	if (offset >= part.size && part.ended) break;
	if (offset >= part.size) await new Promise((resolve) => setTimeout(resolve, 1000)); // still running
}
```

The answer is a [CommandOutput](/api/reference/types/#commandoutput). `stream` is `stdout` (the default) or `stderr`, and one read answers at most 1 MiB. `size` is how much of the stream is kept now, and grows while the command runs; `ended` says it has ended, so `size` is all there is. Read again from `offset` plus the part's length until you reach `size`. To start from the end, ask for the `last` so many bytes instead of a range (`last=65536`), and read back from the answer's `offset`. Use `encoding=base64` for parts, as a cut can fall inside a UTF-8 character. `truncated` says some of it may be missing past what is kept: the stream went past `limit`, the most kept of it, or past what the sandbox keeps in all, or the command ended with its machine.

What is kept, and where:

| | Kept | Where |
| --- | --- | --- |
| Each stream of a command | 64 MiB | The sandbox's own disk, read by root only (`/disk/kantel/commands`), so it counts against its disk |
| All of a sandbox's commands | 1 GiB, and 10,000 commands | A new command makes room by dropping the oldest ended commands' output. Commands running at once share the 1 GiB: a stream that would take it past is cut there |

It stays until the sandbox is deleted, through stops, restarts, moves and its machine failing: a machine that fails loses at most the last 2 seconds of output, which may not have reached the disk yet, so a command that ended with its machine reads as `truncated`. A snapshot keeps it with the rest of the disk.

Read it while the sandbox runs, as you read files: a call to a stopped one answers `409` with a [SandboxNotRunning](#when-the-sandbox-isnt-running), unless the command exited and its own `stdout` and `stderr` hold all of it (not `truncated`, and its output was UTF-8), when the answer comes from those. An isolate, and a microVM on a self-hosted kantel-host or guest image from before it, keep only the command's own 1 MiB: the route reads that, with `limit` 1 MiB.

`kantel exec` and `kantel attach` read a command's output this way for you, all Kantel keeps of it, and say where the rest is if the sandbox has stopped.

## Command history

A sandbox keeps its commands, newest first, and you can list them while it's stopped too:

```sh
curl -s "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/commands?limit=10" \
  -H "authorization: Bearer $KANTEL_API_KEY" | jq '.items[] | {id, command, state, exitCode}'
```

Each comes with the end of its `stdout` and `stderr`: 4096 bytes of each, or as many as `outputBytes` asks for, up to 65536 (0 for none). One with more than that has `outputCut` set; [read the rest](#read-output-past-1-mib) with its `output` route, or up to 1 MiB of each stream with `GET /v1/sandboxes/{id}/commands/{commandId}`. A page is about 4 MiB at most, so it may hold fewer commands than `limit`: go on with `nextCursor` until there is none.

`createdBy` says who ran it, to whoever did and to callers who may read the account's members and keys (`account:read`). Commands from before Kantel kept it have none.

To keep a list up to date, ask for what's new rather than all of it again: `since`, the newest command's `startedAt`, and `also`, the IDs of those that were still running, separated by commas.

## Read a file

Give a path, absolute or relative to the user's home. A file comes back as UTF-8 text, or as base64 with `encoding=base64` for binary files:

```sh
curl -s "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/files?path=app/package.json" \
  -H "authorization: Bearer $KANTEL_API_KEY" | jq -r .content
```

```ts
const file = await kantel.readFile("sbx_4kq9x2mt", { path: "app/package.json" });
const image = await kantel.readFile("sbx_4kq9x2mt", { path: "app/screenshot.png", encoding: "base64" });
const bytes = Buffer.from(image.content, "base64");
```

One read answers at most 1 MiB. Read a bigger file in parts with `offset` (the byte to start at) and `length` (at most 1048576): `size` in the answer is the whole file's, and `offset` where the part starts, so read again from `offset` plus the part's length until you reach `size`. Use `encoding=base64` for parts, as a cut can fall inside a UTF-8 character:

```sh
curl -s "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/files?path=out.tar.gz&encoding=base64&offset=1048576&length=1048576" \
  -H "Authorization: Bearer $KANTEL_API_KEY"
```

`kantel scp` and `kantel files get` read a big file this way for you.

## Write a file

A write makes the file's directories and replaces anything already at the path. Set `mode` for its permissions:

```sh
curl -s -X PUT "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/files" \
  -H "authorization: Bearer $KANTEL_API_KEY" \
  -H "content-type: application/json" \
  -d '{"path": "bin/setup.sh", "content": "#!/bin/sh\nnpm ci\n", "mode": "0755"}'
```

```ts
await kantel.writeFile("sbx_4kq9x2mt", { path: "bin/setup.sh", content: "#!/bin/sh\nnpm ci\n", mode: "0755" });
```

To write bytes, send them as base64 with `"encoding": "base64"`. One write takes at most 1 MiB; for a bigger file, write it in parts.

## Write a large file in parts

On a microVM, a file of any size up to 64 GiB goes up as raw bytes, with no base64, in parts of up to 64 MiB (67108864 bytes). Pick an `upload` ID of your own (8 to 64 letters, digits, `-` or `_`, such as a UUID), `PUT` each part as `application/octet-stream` at its `offset`, then complete the upload with the whole file's `size` and SHA-256:

```sh
upload=$(uuidgen)
split -b 64M -d workspace.tar.gz part.
offset=0
for part in part.*; do
  curl -s -X PUT "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/files/parts?path=workspace.tar.gz&upload=$upload&offset=$offset" \
    -H "authorization: Bearer $KANTEL_API_KEY" \
    -H "content-type: application/octet-stream" \
    --data-binary "@$part"
  offset=$((offset + $(stat -c %s "$part")))
done
curl -s -X POST "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/files/parts/complete" \
  -H "authorization: Bearer $KANTEL_API_KEY" \
  -H "content-type: application/json" \
  -d "{\"path\": \"workspace.tar.gz\", \"upload\": \"$upload\", \"size\": $offset, \"sha256\": \"$(sha256sum workspace.tar.gz | cut -d' ' -f1)\"}"
```

```ts
import { createHash } from "node:crypto";

const sha256 = createHash("sha256").update(bytes).digest("hex");
const upload = crypto.randomUUID();
const part = 64 * 1024 * 1024;
for (let offset = 0; offset < bytes.byteLength; offset += part) {
	await kantel.writeFilePart("sbx_4kq9x2mt", bytes.subarray(offset, offset + part), { path: "workspace.tar.gz", upload, offset });
}
await kantel.completeFileParts("sbx_4kq9x2mt", { path: "workspace.tar.gz", upload, size: bytes.byteLength, sha256 });
```

How it behaves:

- **Nothing is at the path until the completion.** The parts are kept beside the file, in the same directory, so they count against the sandbox's disk; a disk that fills is `exhausted`. The completion checks the parts come to `size` bytes with that SHA-256, and only then moves the file into place in one step, replacing what was there. A directory at the path is `conflict`.
- **A part may wait its turn.** The hosted service holds so much of each account's files at once, in parts and in one stream alike. A part past that waits, and after most of a minute it is refused with `429` `exhausted` and `details.retryAfterSeconds`: send it again then. A full disk is `exhausted` too, without `retryAfterSeconds`. A part whose sender sends nothing for a minute is ended.
- **A check that fails discards the upload.** Wrong size or SHA-256 is `invalid`, with nothing at the path: send the file again under a new `upload` ID.
- **Parts may come in any order, and several at once.** Sending a part again writes it again, so a part whose answer was lost can just be retried. A part after the upload was completed is `conflict`.
- **Completing again is safe.** While the path still has that size and SHA-256, a second completion answers as the first, so a lost answer can be asked for again. An upload that isn't known (never started, discarded or aborted) is `conflict`.
- **Uploads to the same path are separate.** Each `upload` ID has its own parts, and the last to complete wins.
- **The file is the sandbox user's**, with `mode` from the completion (default `0644`; `0000` is refused).
- **Abandoned uploads are cleaned up.** `DELETE /v1/sandboxes/{id}/files/parts?path=…&upload=…` (`abortFileParts`) discards one at once. An upload with no part for an hour is discarded, and so is every upload of a sandbox that stops without its memory; a stop that keeps memory keeps its uploads. A sandbox has at most 1024 uploads under way.

Isolates, a deployment's stand-in sandboxes (with no host of their own), an image made before this feature and a host whose kantel-host predates it answer `not_supported`. `kantel scp` writes a file over 1 MiB this way where it can't use a signed URL, and falls back to joining smaller base64 parts with a command where parts aren't taken (an isolate, an older host, image or Kantel).

## Move a file with a signed URL

On a microVM, a signed URL carries a file of any size as raw bytes in one request, with no API key: hand it to a script, or to `curl`. Ask for one to download from or to upload to, then `GET` it, or `PUT` the file to it:

```sh
url=$(curl -s -X POST "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/files/download-url" \
  -H "authorization: Bearer $KANTEL_API_KEY" \
  -H "content-type: application/json" \
  -d '{"path": "out/report.pdf"}' | jq -r .url)
curl -s -o report.pdf "$url"
```

```ts
const { url } = await kantel.createUploadUrl("sbx_4kq9x2mt", { path: "data.csv", ttlSeconds: 300 });
await fetch(url, { method: "PUT", body });
```

- **Treat it as a secret.** Anyone with the URL can use it, for that one file and that way only, until it expires: after 15 minutes unless you set `ttlSeconds`, at most an hour. It stops working sooner if whoever made it loses their access, such as when their key is revoked.
- **An upload is `0644`** unless you ask for its URL with a `mode`, such as `"0755"`. The answer says the `mode` it will have; one from before Kantel took it says none.
- **It always downloads.** A browser saves the file and never shows it as a page.
- **An upload lands whole or not at all.** A proxy in front of Kantel may limit how much one request carries; write a larger file in parts.
- **It ends if it stops moving.** A transfer that goes a minute with nothing taken or sent is ended; a slow one goes on.
- **Try again on `429` `exhausted`.** The hosted service streams a few files at a time for each account. Read the file in ranges, or write it in parts, meanwhile.

An isolate, a deployment's stand-in sandboxes and a host whose kantel-host predates it answer `not_supported`. So does an upload that reaches a gateway the sandbox's host isn't connected to, where a deployment runs several: write the file in parts there. `kantel scp` copies a file over 1 MiB this way, and in parts or ranged reads where it can't.

## List a directory

```sh
curl -s "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/files/list?path=app" \
  -H "authorization: Bearer $KANTEL_API_KEY" | jq '.items[] | {name, kind, size}'
```

Each entry is a `file`, `directory` or `symlink`, with its size and when it changed. Leave `path` out for the user's home. Long directories come in pages, like the sandbox list: 50 entries unless you ask for more with `limit` (up to 500), by name, so files made or deleted while you read them neither repeat an entry nor leave one out.

## Delete a file

A delete takes a file, or a directory and everything in it:

```sh
curl -s -X DELETE "$KANTEL_URL/v1/sandboxes/sbx_4kq9x2mt/files?path=app/node_modules" \
  -H "authorization: Bearer $KANTEL_API_KEY"
```

It answers `204` with no body.

## Files in a stopped sandbox

The file routes need a running sandbox. To read files from a stopped one without resuming it, read them from its newest snapshot: see [Browse a snapshot's files](/snapshots/history/#browse-a-snapshots-files).

## When the sandbox isn't running

Commands, files, ports, file URLs and archives need a running sandbox.

A call made while the sandbox is `starting`, such as a command sent straight after `resumeSandbox` with `"wait": false`, waits for it to run, then goes on as usual. The wait is up to 60 seconds and doesn't count against the command's `timeoutMs`. If the start fails, the call answers as for a sandbox in `error`. If the sandbox is still starting after 60 seconds, the call answers `409` with `sandbox_starting`: send it again.

Kantel never resumes a sandbox for such a call. Auto-stop is a lifetime from the sandbox's start, not idleness, so a call that resumed it would undo the stop you set. An [idle stop](/sandboxes/lifecycle/#idle-stop) has its own `stopReason`, `idle-stop`, and isn't resumed by a call either. A call to a sandbox that is `stopped`, `paused`, `stopping` or in `error` answers `409` `conflict`. Its `details` are a [SandboxNotRunning](/api/reference/types/#sandboxnotrunning): a stable `code`, the sandbox's `state`, the `stopReason` where Kantel recorded why it stopped, and a `hint`:

```json
{
  "error": {
    "code": "conflict",
    "message": "The sandbox is stopped (auto-stop); resume it first",
    "details": {
      "code": "sandbox_stopped",
      "sandboxId": "sbx_4kq9x2mt",
      "state": "stopped",
      "stopReason": "auto-stop",
      "hint": "Resume it with kantel resume sbx_4kq9x2mt or POST /v1/sandboxes/sbx_4kq9x2mt/resume, then try again"
    }
  }
}
```

| `details.code` | The sandbox is | What to do |
| --- | --- | --- |
| `sandbox_starting` | still starting after the call waited 60 seconds | Send the call again |
| `sandbox_stopping` | stopping | Once it has stopped, resume it |
| `sandbox_stopped` | stopped | Resume it |
| `sandbox_paused` | paused | Resume it |
| `sandbox_error` | in `error`: its start or its last operation failed | What its `nextStep` says: usually resume it |
| `sandbox_deleting` | being deleted | Use another sandbox |

`stopReason` is `auto-stop` when the sandbox reached its stop time, the rule's reason when Kantel stopped it, such as egress it couldn't apply, or what failed for a sandbox in `error`. A stop someone asked for has no `stopReason`. It is the sandbox's own `reason`, and not `details.reason`, which only a sandbox that can't be placed has. To resume, call `POST /v1/sandboxes/{sandboxId}/resume` (`resumeSandbox`) or run `kantel resume <id>`, then send the call again. In the SDK, the error is a `KantelApiError` with the details in `error.details`:

```ts
import { KantelApiError, type SandboxNotRunning } from "@kantel/api/sdk";

try {
  await kantel.runCommand("sbx_4kq9x2mt", { command: "npm test" });
} catch (error) {
  const details = error instanceof KantelApiError ? (error.details as SandboxNotRunning | undefined) : undefined;
  if (details?.code === "sandbox_stopped" || details?.code === "sandbox_paused") {
    await kantel.resumeSandbox("sbx_4kq9x2mt", { wait: true });
    await kantel.runCommand("sbx_4kq9x2mt", { command: "npm test" });
  } else throw error;
}
```

`kantel exec` and the other CLI commands print the error and, on the next line, what to run, such as `Resume it with: kantel resume sbx_4kq9x2mt`.

<!-- Sources (9cc20eb3): packages/api/src/compute-routes.ts:509-620, packages/api/src/compute-schema.ts:506-613; files in parts: packages/api/src/compute-routes.ts (writeFilePart, completeFileParts, abortFileParts), apps/host/internal/guest/parts.go; not-running calls: packages/compute/src/not-running.ts, packages/compute/src/sandbox-access.ts requireRunning -->
