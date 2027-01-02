// What went on in a sandbox: its events, its commands and what they printed.

import { HOUR, MINUTE } from "../../primitives/format.ts";
import type {
	CommandEnd,
	CommandOutputSource,
	CommandStream,
	Sandbox,
	SandboxCommand,
	SandboxEvent,
	SandboxesSource,
} from "../compute-model.ts";
import { homeFolder } from "../model/sandbox.ts";
import { VIEWER } from "./accounts.ts";
import { nextId } from "./ids.ts";
import { API_SERVER } from "./sandbox-samples.ts";
import { type FixtureState, find } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

/** What happened to a sandbox, newest first. */
const EVENTS: readonly SandboxEvent[] = [
	{
		id: "evt_2",
		at: FIXTURE_NOW - 26 * MINUTE,
		type: "sandbox.oom_kill",
		reason: "It ran out of memory (4 GB), and its kernel killed a process. Give it more memory, or run less at once.",
	},
	{ id: "evt_1", at: FIXTURE_NOW - 3 * HOUR, type: "sandbox.running" },
];

/** What a sandbox lost with its host has on top. */
const lostEvent = (box: Sandbox, now: number): SandboxEvent => ({
	id: `evt_lost_${box.id}`,
	at: now - MINUTE,
	type: "sandbox.lost",
	reason: "its host stayed disconnected past the deadline, and was counted as lost",
});

const numbered = (count: number, line: (at: number) => string): string =>
	`${Array.from({ length: count }, (_, at) => line(at + 1)).join("\n")}\n`;

/** A sample command, with all it printed, as Kantel keeps it. */
type SampleCommand = Omit<SandboxCommand, "outputCut">;

/** What a sample's list has of its output: as much of its end as the gateway answers. */
export const LISTED_OUTPUT = 4096;
const listed = (command: SampleCommand): SandboxCommand => ({
	...command,
	stdout: command.stdout.slice(-LISTED_OUTPUT),
	stderr: command.stderr.slice(-LISTED_OUTPUT),
	outputCut: command.stdout.length > LISTED_OUTPUT || command.stderr.length > LISTED_OUTPUT,
});

const SAMPLE_COMMANDS: readonly SampleCommand[] = [
	{
		id: "cmd_6",
		command: "npm run dev",
		cwd: "/home/user/app",
		startedAt: FIXTURE_NOW - 2 * MINUTE,
		state: "running",
		by: "Tom Davies",
		stdout: "> app@1.4.0 dev\n> vite --host\n\n  VITE v7.2.1  ready in 412 ms\n\n  Local:   http://localhost:3000/\n",
		stderr: "",
	},
	{
		id: "cmd_5",
		command: "npm test",
		cwd: "/home/user/app",
		startedAt: FIXTURE_NOW - 3 * MINUTE,
		durationMs: 41_200,
		state: "exited",
		exitCode: 0,
		by: "GitHub Actions",
		stdout:
			"> app@1.4.0 test\n> vitest run\n\n Test Files  38 passed (38)\n      Tests  412 passed (412)\n   Duration  39.84s\n",
		stderr: "",
	},
	{
		id: "cmd_4b",
		command: "pnpm build",
		cwd: "/home/user/app",
		startedAt: FIXTURE_NOW - 9 * MINUTE,
		durationMs: 18_300,
		state: "exited",
		exitCode: 1,
		by: "Claude Code on Tom's laptop",
		stdout:
			"> tsc -p tsconfig.build.json\nsrc/routes/sandboxes.ts(212,7): error TS2322: Type 'string | undefined' is not assignable to type 'string'.\nFound 1 error in src/routes/sandboxes.ts:212\n",
		stderr: " ELIFECYCLE  Command failed with exit code 1.\n",
	},
	{
		id: "cmd_4a",
		command: "cp .env.example .env",
		cwd: "/home/user/app",
		startedAt: FIXTURE_NOW - 16 * MINUTE,
		durationMs: 40,
		state: "exited",
		exitCode: 0,
		by: "Tom Davies",
		stdout: "",
		stderr: "",
	},
	{
		id: "cmd_4",
		command: "docker compose logs -f db",
		cwd: "/home/user/app",
		startedAt: FIXTURE_NOW - 18 * MINUTE,
		durationMs: 66_100,
		state: "killed",
		exitCode: 137,
		by: "Tom Davies",
		stdout: "db-1  | database system is ready to accept connections\n",
		stderr: "",
	},
	{
		id: "cmd_3",
		command: "npm ci --loglevel verbose",
		cwd: "/home/user/app",
		startedAt: FIXTURE_NOW - 19 * MINUTE,
		durationMs: 22_870,
		state: "exited",
		exitCode: 0,
		by: "Tom Davies",
		stdout: `${numbered(2_400, (at) => `npm http fetch GET 200 https://registry.npmjs.org/package-${at} ${20 + (at % 90)}ms (cache miss)`)}\nadded 2400 packages in 22s\n`,
		stderr: "",
	},
	{
		id: "cmd_2",
		command: "git clone https://github.com/lleverage-ai/kantel app",
		cwd: "/home/user",
		startedAt: FIXTURE_NOW - 21 * MINUTE,
		durationMs: 3_400,
		state: "exited",
		exitCode: 0,
		by: "Claude Code on Tom's laptop",
		stdout: "",
		stderr: "Cloning into 'app'...\n",
	},
	// From before Kantel kept who ran a command.
	{
		id: "cmd_1",
		command: "node --version",
		startedAt: FIXTURE_NOW - 22 * MINUTE,
		durationMs: 90,
		state: "exited",
		exitCode: 0,
		by: "",
		stdout: "v24.16.0\n",
		stderr: "",
	},
];

/** How long a command run here takes. */
const RUN_MS = 1_200;

export const COMMANDS: readonly SandboxCommand[] = SAMPLE_COMMANDS.map(listed);

/**
 * The sample commands' output, read and followed as the API has it: a running one prints a line every second, after the
 * `printed` it had before.
 */
export function sampleCommandOutput(printed = 0): CommandOutputSource {
	const openedAt = Date.now();
	const textOf = (commandId: string, stream: CommandStream): string => {
		const command = SAMPLE_COMMANDS.find(({ id }) => id === commandId);
		if (command === undefined) throw new Error("No such command");
		if (command.state !== "running" || stream === "stderr") return command[stream];
		const lines = printed + Math.floor((Date.now() - openedAt) / 1000);
		return `${command.stdout}${lines === 0 ? "" : numbered(lines, (at) => `GET /api/sandboxes 200 in ${10 + ((at * 7) % 40)}ms`)}`;
	};
	const part = (commandId: string, stream: CommandStream, offset: number, length: number) => {
		const bytes = new TextEncoder().encode(textOf(commandId, stream));
		const from = Math.min(offset, bytes.length);
		return { bytes: bytes.slice(from, from + length), offset: from, size: bytes.length, truncated: false };
	};
	return {
		read: async (_id, commandId, stream, { offset, length, last }) => {
			if (last === undefined) return part(commandId, stream, offset, length);
			return part(commandId, stream, Math.max(0, part(commandId, stream, 0, 0).size - last), last);
		},
		follow: async (_id, commandId, from, signal) => {
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 1000);
				signal.addEventListener("abort", () => {
					clearTimeout(timer);
					resolve();
				});
			});
			const stdout = part(commandId, "stdout", from.stdout, 1024 * 1024);
			return { end: { state: "running" }, ...(stdout.bytes.length === 0 ? {} : { stdout }) };
		},
	};
}

export function createActivityFixtures({
	sandboxes,
	gate,
	now,
	moved,
}: FixtureState): Pick<SandboxesSource, "events" | "history" | "commandOutput" | "runCommand" | "stopCommand"> {
	/** The sample commands stopped here, and how each ended. */
	const stopped = new Map<string, CommandEnd>();
	/** Those run here, by their sandbox's ID, newest first. Each ends after a moment, having said what it was. */
	const ran = new Map<string, { readonly command: SampleCommand; readonly endsAt: number; readonly key: string }[]>();
	const ranNow = ({ command, endsAt }: { readonly command: SampleCommand; readonly endsAt: number }): SampleCommand =>
		stopped.has(command.id)
			? { ...command, ...stopped.get(command.id) }
			: Date.now() < endsAt
				? command
				: { ...command, state: "exited", exitCode: 0, durationMs: RUN_MS, stdout: `You ran: ${command.command}\n` };
	const found = (commandId: string) => [...ran.values()].flat().find(({ command }) => command.id === commandId);
	const samples = sampleCommandOutput();
	const wholeOf = (text: string) => {
		const bytes = new TextEncoder().encode(text);
		return { bytes, offset: 0, size: bytes.length, truncated: false };
	};
	return {
		events: (id) =>
			gate(() => {
				const box = find(sandboxes, id, "sandbox");
				const items = box.id === API_SERVER.id ? EVENTS.map((event) => moved(event, ["at"])) : [];
				return { items: box.state === "lost" ? [lostEvent(box, now()), ...items] : items };
			}),
		history: (id, newer) =>
			gate(() => {
				const box = find(sandboxes, id, "sandbox");
				// Commands ran only in a sandbox that has been up: one starting for the first time has none yet.
				const here = (ran.get(id) ?? []).map((one) => listed(ranNow(one)));
				if (box.state === "starting" && box.snapshot === undefined) return { items: here };
				const samples = COMMANDS.map((command) => moved(command, ["startedAt"]))
					// A stop ends what ran.
					.map((command) =>
						command.state === "running" && box.state !== "running"
							? { ...command, state: "killed" as const, durationMs: MINUTE }
							: { ...command, ...stopped.get(command.id) },
					);
				const items = [...here, ...samples].filter(
					({ id, startedAt }) =>
						newer === undefined ||
						((startedAt >= newer.since || newer.also.includes(id)) && newer.except?.includes(id) !== true),
				);
				return { items };
			}),
		commandOutput: {
			read: async (id, commandId, stream, ...rest) => {
				const one = found(commandId);
				return one === undefined ? samples.read(id, commandId, stream, ...rest) : wholeOf(ranNow(one)[stream]);
			},
			follow: async (id, commandId, ...rest) => {
				const one = found(commandId);
				if (one === undefined) return samples.follow(id, commandId, ...rest);
				await new Promise((resolve) => setTimeout(resolve, one.endsAt - Date.now()));
				const { state, exitCode, durationMs, stdout } = ranNow(one);
				return { end: { state, ...{ exitCode, durationMs } } as CommandEnd, stdout: wholeOf(stdout) };
			},
		},
		runCommand: (id, { command, cwd }, key) =>
			gate(() => {
				const box = find(sandboxes, id, "sandbox");
				const before = ran.get(id)?.find((each) => each.key === key);
				if (before !== undefined) return listed(ranNow(before));
				const one = {
					key,
					command: {
						id: nextId("cmd"),
						command,
						cwd: cwd ?? homeFolder(box.kind),
						startedAt: now(),
						state: "running" as const,
						by: VIEWER.name,
						stdout: "",
						stderr: "",
					},
					endsAt: Date.now() + RUN_MS,
				};
				ran.set(id, [one, ...(ran.get(id) ?? [])]);
				return listed(one.command);
			}),
		// Only one that runs is ever stopped.
		stopCommand: (_id, commandId) =>
			gate(() => {
				const end = stopped.get(commandId) ?? { state: "killed", exitCode: 137, durationMs: 2 * MINUTE };
				stopped.set(commandId, end);
				return end;
			}),
	};
}
