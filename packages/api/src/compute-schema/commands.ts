/** Commands, their output and following them. */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { cursor, id, limit, nextCursor } from "./common.ts";
import { FileEncoding } from "./files.ts";
import { CreatedBy } from "./sandboxes.ts";

/** The longest a start is held for its command's end (`waitMs`). */
export const RUN_MAX_WAIT_MS = 5_000;

/** The longest limit a command someone waits for may be given, and any of an isolate's (its runtime's `MAX_WALL`). */
export const RUN_MAX_TIMEOUT_MS = 600_000;
/** The longest a microVM's detached command may be given, which needs none at all. */
export const RUN_MAX_DETACHED_TIMEOUT_MS = 86_400_000;

export const RunCommandBody = Type.Object(
	{
		command: Type.String({
			minLength: 1,
			description: "A shell command line, run with `bash -lc` (or the isolate's shell).",
		}),
		cwd: Type.Optional(
			Type.String({
				description: "Default: a microVM's `/home/user` or an isolate's `/workspace`. A relative path starts there.",
			}),
		),
		env: Type.Optional(Type.Record(Type.String(), Type.String())),
		stdin: Type.Optional(Type.String()),
		timeoutMs: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: RUN_MAX_DETACHED_TIMEOUT_MS,
				description:
					"Default 30 000; at most 600 000 (10 minutes), or 86 400 000 (24 hours) for a detached command in a microVM, " +
					"which has no limit unless this gives one.",
			}),
		),
		detached: Type.Optional(
			Type.Boolean({
				description:
					"Start it and answer at once; it runs with no time limit unless `timeoutMs` gives one. Read it back by its ID.",
			}),
		),
		waitMs: Type.Optional(
			Type.Integer({
				minimum: 0,
				maximum: RUN_MAX_WAIT_MS,
				description:
					"For a detached command: hold the answer up to this long for its end, so a short one's output comes with " +
					"it. One still running then is answered `running`, to follow by its ID.",
			}),
		),
	},
	{ title: "RunCommandBody" },
);

export const CommandState = Type.Union(
	[Type.Literal("running"), Type.Literal("exited"), Type.Literal("killed"), Type.Literal("timed_out")],
	{ title: "CommandState" },
);

export const Command = Type.Object(
	{
		id: id("The command's ID, such as `cmd_9a8b7c`."),
		sandboxId: Type.String(),
		command: Type.String(),
		cwd: Type.Optional(Type.String()),
		state: CommandState,
		exitCode: Type.Optional(Type.Integer()),
		stdout: Type.String({
			description:
				"Its output, up to 1 MiB; `truncated` says if there was more. While it runs, its output so far where its sandbox reports it (a microVM on a current kantel-host), and empty elsewhere.",
		}),
		stderr: Type.String(),
		truncated: Type.Boolean(),
		outputCut: Type.Optional(
			Type.Boolean({
				description:
					"In a list: `stdout` or `stderr` here is only the end of what Kantel keeps (`outputBytes`). " +
					"`readCommandOutput` reads the rest, and `getCommand` answers up to 1 MiB of each.",
			}),
		),
		mayBeRunning: Type.Optional(
			Type.Literal(true, {
				description:
					"It, or the command its sandbox's upgrade ran it again as (`rerunAs`), is `killed`, but its sandbox hasn't been " +
					"told yet (its host was out of reach, or it is paused), so it may still be running. Kill it again to tell it " +
					"again. Absent once it has been told or the sandbox has stopped since, and from a gateway before it.",
			}),
		),
		startedAt: Timestamp,
		endedAt: Type.Optional(Timestamp),
		durationMs: Type.Optional(Type.Integer()),
		createdBy: Type.Optional(CreatedBy),
		needsMicrovm: Type.Optional(
			Type.Object(
				{
					command: Type.String({ description: "What it ran that an isolate doesn't have, such as `tar`." }),
					reason: Type.String({ description: "Why, in one sentence." }),
					inferred: Type.Optional(
						Type.Boolean({
							description:
								"Read by Kantel from the shell's answer (exit 127 and its message), not said by the isolate's " +
								"runtime: a hint only. A command can print that text itself, so `autoUpgrade` never acts on it.",
						}),
					),
				},
				{
					title: "CommandNeedsMicrovm",
					description:
						"In an isolate: the command failed because it ran something an isolate doesn't have. Upgrade the sandbox " +
						"(`upgradeSandbox`) and run it again, or give the sandbox `autoUpgrade`.",
				},
			),
		),
		terminated: Type.Optional(
			Type.Union([Type.Literal("cpu"), Type.Literal("memory"), Type.Literal("wall")], {
				title: "CommandTermination",
				description:
					"In an isolate: its runtime stopped the command for using too much CPU time (`cpu`), memory (`memory`) or " +
					"wall time (`wall`).",
			}),
		),
		rerunAs: Type.Optional(
			Type.String({
				description:
					"It answered `needsMicrovm` and its sandbox upgraded itself (`autoUpgrade`): the ID of the command run " +
					"again in the microVM.",
			}),
		),
		rerunOf: Type.Optional(
			Type.String({
				description:
					"It is a command run again in the microVM its sandbox was just upgraded to (`autoUpgrade`): the ID of the " +
					"command that answered `needsMicrovm` in the isolate.",
			}),
		),
	},
	{ title: "Command" },
);

export const CommandPage = Type.Object({ items: Type.Array(Command), nextCursor }, { title: "CommandPage" });

/** The most of the end of each stream a list answers for a command, in bytes, and how much it does unless asked. */
export const LIST_OUTPUT_MAX_BYTES = 64 * 1024;

export const LIST_OUTPUT_DEFAULT_BYTES = 4 * 1024;

export const ListCommandsQuery = Type.Object(
	{
		limit,
		cursor,
		outputBytes: Type.Optional(
			Type.Integer({
				minimum: 0,
				maximum: LIST_OUTPUT_MAX_BYTES,
				description:
					"Answer at most this many bytes of the end of each command's `stdout` and `stderr`: default 4096, at most " +
					"65536. 0 answers none.",
			}),
		),
		since: Type.Optional(
			Type.Integer({
				description:
					"Only commands started at or after this time. To follow a list, ask from its newest command's `startedAt`, " +
					"with those last seen running in `also`, and those that had ended by then in `except`.",
			}),
		),
		also: Type.Optional(
			Type.String({
				maxLength: 4096,
				description:
					"With `since`: these commands too, whenever they started, after the others. Their IDs, separated by commas.",
			}),
		),
		except: Type.Optional(
			Type.String({
				maxLength: 4096,
				description:
					"With `since`: not these commands, which the caller has: their output is neither read nor answered. Their IDs, " +
					"separated by commas. A gateway from before it answers them all the same.",
			}),
		),
	},
	{ title: "ListCommandsQuery" },
);

export const CommandPath = Type.Object(
	{ sandboxId: id("The sandbox's ID."), commandId: id("The command's ID.") },
	{ title: "CommandPath" },
);

export const CommandStream = Type.Union([Type.Literal("stdout"), Type.Literal("stderr")], {
	title: "CommandStream",
	description: "One of a command's output streams. Reading, `stdout` is the default.",
});

export const ReadCommandOutputQuery = Type.Object(
	{
		stream: Type.Optional(CommandStream),
		encoding: Type.Optional(FileEncoding),
		offset: Type.Optional(Type.Integer({ minimum: 0, description: "Read from this byte (default 0)." })),
		length: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 1024 * 1024,
				description: "Read at most this many bytes: default, and at most, 1 MiB (1048576).",
			}),
		),
		last: Type.Optional(
			Type.Integer({
				minimum: 1,
				maximum: 1024 * 1024,
				description:
					"Read the stream's last this many bytes, or all of a shorter one, whatever `offset` and `length` say. A " +
					"gateway from before it goes by those.",
			}),
		),
	},
	{ title: "ReadCommandOutputQuery" },
);

export const CommandOutput = Type.Object(
	{
		commandId: Type.String(),
		stream: CommandStream,
		encoding: FileEncoding,
		content: Type.String({ description: "The part read: at most `length` bytes from `offset`." }),
		offset: Type.Integer({ description: "The byte `content` starts at. At `size`, it's empty." }),
		size: Type.Integer({
			description:
				"How many bytes of the stream Kantel keeps now. While the command runs it grows: read again from `offset` " +
				"plus the part's length.",
		}),
		ended: Type.Boolean({ description: "The command has ended, so `size` is the whole of what is kept." }),
		truncated: Type.Boolean({
			description:
				"Some of the stream may be missing past what is kept: it went past `limit` (or past what its sandbox keeps " +
				"in all), or the command ended with its machine, whose last output may not have reached the disk.",
		}),
		limit: Type.Integer({
			description:
				"The most of each stream Kantel keeps for this command: 64 MiB in a microVM on a current kantel-host, and " +
				"1 MiB (the command's own `stdout` and `stderr`) elsewhere.",
		}),
	},
	{
		title: "CommandOutput",
		description:
			"A part of at most 1 MiB of a command's stdout or stderr. Use `encoding=base64` for parts, as a cut can fall " +
			"inside a UTF-8 character.",
	},
);

/** The longest `followCommand` holds its answer, and how long it does unless asked: inside the 30 s to 100 s proxies give. */
export const FOLLOW_MAX_WAIT_MS = 25_000;

export const FOLLOW_DEFAULT_WAIT_MS = 20_000;

export const FollowCommandQuery = Type.Object(
	{
		stdoutOffset: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"Answer with stdout from this byte, as soon as there is more of it. Absent, stdout isn't answered.",
			}),
		),
		stderrOffset: Type.Optional(Type.Integer({ minimum: 0, description: "The same, for stderr." })),
		outputAtEnd: Type.Optional(
			Type.Boolean({
				description:
					"Wait for the command's end, however much it writes: its output from the offsets comes with that alone. A " +
					"gateway from before it answers as soon as there is more output.",
			}),
		),
		waitMs: Type.Optional(
			Type.Integer({
				minimum: 0,
				maximum: FOLLOW_MAX_WAIT_MS,
				description:
					"Hold the answer at most this many milliseconds: default 20000, at most 25000. 0 answers with what there is now.",
			}),
		),
	},
	{ title: "FollowCommandQuery" },
);

const {
	stdout: _stdout,
	stderr: _stderr,
	truncated: _truncated,
	outputCut: _outputCut,
	...commandStatus
} = Command.properties;

export const CommandStatus = Type.Object(commandStatus, {
	title: "CommandStatus",
	description: "A command without its output.",
});

export const CommandFollow = Type.Object(
	{
		command: CommandStatus,
		stdout: Type.Optional(CommandOutput),
		stderr: Type.Optional(CommandOutput),
	},
	{
		title: "CommandFollow",
		description:
			"A command's state, with each stream asked for by its offset, in base64. While it runs, a stream is there only " +
			"when there is more of it, or with `waitMs=0` whenever it could be read. Once it has ended, a stream that isn't there can't be read now: `readCommandOutput` " +
			"says why.",
	},
);

export type Command = Static<typeof Command>;
export type CommandOutput = Static<typeof CommandOutput>;
export type RunCommandBody = Static<typeof RunCommandBody>;
