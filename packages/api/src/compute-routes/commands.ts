/** Commands. */
import {
	Command,
	CommandFollow,
	CommandOutput,
	CommandPage,
	CommandPath,
	FollowCommandQuery,
	ListCommandsQuery,
	ReadCommandOutputQuery,
	RunCommandBody,
	SandboxPath,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { describe, readErrors, scope } from "./common.ts";

export const runCommand = defineRoute({
	operationId: "runCommand",
	method: "POST",
	path: "/sandboxes/{sandboxId}/commands",
	tag: "commands",
	summary: "Run a command",
	description: describe(
		"Runs a command line in a running sandbox and answers when it ends, with its exit code and output, or at",
		"`timeoutMs` (`timed_out`, the command killed). `detached` answers at once and lets it run with no limit unless",
		"`timeoutMs` gives one. A call to a sandbox that is starting waits for it to run, up to 60 seconds, apart from",
		"`timeoutMs`. A stopped, paused or failed sandbox is `conflict`, with a `SandboxNotRunning` in `details`: resume it",
		"first.",
		scope("exec"),
	),
	params: SandboxPath,
	body: RunCommandBody,
	idempotent: true,
	answer: { status: 200, description: "The command, ended (or running, when detached).", schema: Command },
	errors: ["invalid", "forbidden", "not_found", "conflict", "unavailable"],
});

export const listCommands = defineRoute({
	operationId: "listCommands",
	method: "GET",
	path: "/sandboxes/{sandboxId}/commands",
	tag: "commands",
	summary: "List a sandbox's commands",
	description: describe(
		"Its commands, newest first, also while it is stopped or `lost`, each with the end of its output (`outputBytes`): one with",
		"more says so (`outputCut`). A page is about 4 MiB at most, so it may hold fewer than `limit`; `nextCursor` goes on.",
		scope("exec"),
	),
	params: SandboxPath,
	query: ListCommandsQuery,
	answer: { status: 200, description: "A page of commands.", schema: CommandPage },
	errors: readErrors,
});

export const getCommand = defineRoute({
	operationId: "getCommand",
	method: "GET",
	path: "/sandboxes/{sandboxId}/commands/{commandId}",
	tag: "commands",
	summary: "Get a command",
	description: describe(
		"Its state, and once it has ended its exit code and output. While it runs, its output so far, where its sandbox",
		"reports it (a microVM on a current kantel-host), detached or not.",
		scope("exec"),
	),
	params: CommandPath,
	answer: { status: 200, description: "The command.", schema: Command },
	errors: readErrors,
});

export const readCommandOutput = defineRoute({
	operationId: "readCommandOutput",
	method: "GET",
	path: "/sandboxes/{sandboxId}/commands/{commandId}/output",
	tag: "commands",
	summary: "Read a command's output",
	description: describe(
		"Any part of a command's stdout or stderr, up to 1 MiB a read, by `offset` and `length`, while it runs and after",
		"it ends. A microVM keeps 64 MiB of each stream on its own disk until it is deleted, through stops and its",
		"machine failing; read it while the sandbox runs, as files are (a stopped one is `conflict`, with a",
		"`SandboxNotRunning`, unless the command exited and its own `stdout` and `stderr` hold all of it, as UTF-8).",
		"Elsewhere, and once it is `lost`, it reads what the command holds: its first 1 MiB.",
		scope("exec"),
	),
	params: CommandPath,
	query: ReadCommandOutputQuery,
	answer: { status: 200, description: "The part read.", schema: CommandOutput },
	errors: ["invalid", "forbidden", "not_found", "conflict"],
});

export const followCommand = defineRoute({
	operationId: "followCommand",
	method: "GET",
	path: "/sandboxes/{sandboxId}/commands/{commandId}/follow",
	tag: "commands",
	summary: "Follow a command",
	description: describe(
		"A command's state and what is new of its output, in one answer that is held until there is something to say: more",
		"of a stream than the offset given, or the command's end, or `waitMs`. Call it again from each part's `offset` plus",
		"its length until the command is no longer `running`. With no offsets it waits for the end alone. Prefer it to",
		"calling `getCommand` on a timer. Output shows within about a second while it comes, and within about two after a",
		"quiet spell. Too many held at once, for a sandbox or a caller, is `exhausted`: call `getCommand` every few seconds",
		"instead.",
		scope("exec"),
	),
	params: CommandPath,
	query: FollowCommandQuery,
	answer: { status: 200, description: "Its state, and its new output.", schema: CommandFollow },
	errors: ["invalid", "forbidden", "not_found", "conflict", "exhausted"],
});

export const killCommand = defineRoute({
	operationId: "killCommand",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}/commands/{commandId}",
	tag: "commands",
	summary: "Kill a command",
	description: describe(
		"Ends a running command and the processes it started; one that has ended is answered as it is. Where its host's",
		"kantel-host is too old to stop it, it is marked killed all the same and its `stderr` says it may still be running.",
		scope("exec"),
	),
	params: CommandPath,
	answer: { status: 200, description: "The command.", schema: Command },
	errors: readErrors,
});

export const commandRoutes = {
	runCommand,
	listCommands,
	getCommand,
	readCommandOutput,
	followCommand,
	killCommand,
} as const;
