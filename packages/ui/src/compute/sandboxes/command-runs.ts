// Starting and stopping commands from a sandbox's page, where Kantel's answer may be lost on the way back. One whose
// start wasn't answered is kept with the key it was sent under, and every other try at it goes under that key, so what
// it started is answered and it never runs twice. Once the key can't be counted on, it isn't sent again at all.
//
// `createCommandRuns` holds what someone has typed, sent and not been answered for one sandbox. That is the person's,
// not the Logs tab's: they may look at another tab or another page while a command starts, and if its key went with the
// tab, the same line sent again would run it a second time. `kept-command-runs.ts` says how long one is kept.

import { mayBeDone } from "../../primitives/load.ts";
import { newRequestKey } from "../../primitives/request-key.ts";
import type { CommandEnd, CommandLine, SandboxCommand } from "../compute-model.ts";
import { messageOf } from "../parts.tsx";

/** One that may have started: nothing has said either way. */
export interface UnansweredRun {
	readonly line: CommandLine;
	readonly key: string;
	/** When it was first sent: its key is kept from then. */
	readonly firstAt: number;
	/** What became of the last try, as a sentence. */
	readonly why: string;
}

export type RunOutcome =
	| { readonly started: SandboxCommand }
	| { readonly unanswered: UnansweredRun }
	/** It didn't start, or can't be tried under its key again: why, and what to do. */
	| { readonly refused: string };

/** How long after its first try one is sent again: Kantel keeps a key for 24 hours from when it gets it. */
export const TRIED_AGAIN_FOR_MS = 23 * 3_600_000;

/** Whether they are the same run: both say their folder as its record would (`folderOf`), so a row is known by it too. */
export const sameLine = (a: CommandLine, b: CommandLine): boolean => a.command === b.command && a.cwd === b.cwd;

/** Whether it was turned away before its key was looked at, which says nothing of an earlier try. */
function refusedUnread(error: unknown): boolean {
	const { status } = (error ?? {}) as { status?: unknown };
	return status === 401 || status === 403 || status === 404 || status === 429;
}

/** Starts `line`, or tries `earlier`, which is the same line unanswered, again. */
export async function startRun(
	start: (line: CommandLine, key: string) => Promise<SandboxCommand>,
	line: CommandLine,
	earlier: UnansweredRun | undefined,
	now: number,
): Promise<RunOutcome> {
	if (earlier !== undefined && now - earlier.firstAt > TRIED_AGAIN_FOR_MS) {
		return {
			refused: "It may have started, too long ago for Kantel to say. Check the list before you run it again.",
		};
	}
	const { key, firstAt } = earlier ?? { key: newRequestKey(), firstAt: now };
	try {
		return { started: await start(line, key) };
	} catch (error) {
		const said = messageOf(error, "Kantel couldn't run it.");
		if (!mayBeDone(error) && !(earlier !== undefined && refusedUnread(error))) return { refused: said };
		// What the browser says of a request with no answer is no help to anyone.
		const answered = error instanceof Object && "status" in error;
		const why = answered ? `${said.replace(/[.\s]+$/, "")}.` : "Kantel didn't answer.";
		return { unanswered: { line, key, firstAt, why } };
	}
}

/** How many of the last commands Up goes back through. */
const RECALLED_MAX = 50;

/** The last commands run in a sandbox, newest first, each once for each folder it ran in. */
export function recentLines(commands: readonly SandboxCommand[]): readonly CommandLine[] {
	const lines: CommandLine[] = [];
	for (const { command, cwd } of [...commands].sort((a, b) => b.startedAt - a.startedAt)) {
		if (lines.length === RECALLED_MAX) break;
		const line = { command, ...(cwd === undefined ? {} : { cwd }) };
		if (!lines.some((each) => sameLine(each, line))) lines.push(line);
	}
	return lines;
}

/**
 * The folder someone typed, from the root, written as Kantel writes it in the command's record: with no `.`, `..` or
 * doubled slash. One that isn't from the root starts at `home`, as does `~`, and none is `home` itself.
 */
export function folderOf(typed: string, home: string): string {
	const said = typed.trim().replace(/^~(?=\/|$)/, home);
	const parts: string[] = [];
	for (const part of (said.startsWith("/") ? said : `${home}/${said}`).split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return `/${parts.join("/")}`;
}

/** What is in the Run box, as it was typed. */
export interface TypedRun {
	readonly command: string;
	/** The folder to run it in. Undefined is the sandbox's home folder. */
	readonly folder: string | undefined;
	/**
	 * Set while the box holds a command from the list that ran elsewhere (`CommandRuns.fill`), edited or not, until it
	 * has started or the box is emptied. `replaced` is what someone had typed there before, if anything.
	 */
	readonly filled?: { readonly replaced: TypedRun | undefined } | undefined;
}

/** What is being done about a sandbox's commands, apart from what is being typed. */
export interface RunsState {
	/**
	 * What was pressed for the command whose start Kantel hasn't answered yet: the Run box (`RUN_BOX`), a command's own
	 * Run again (its ID) or an unanswered run's Try again (its key). Undefined while none is on its way.
	 */
	readonly starting: string | undefined;
	/** Runs that may have started, until Kantel says whether they did or the person dismisses them. */
	readonly unanswered: readonly UnansweredRun[];
	/** The IDs of the commands whose stop Kantel hasn't answered yet. */
	readonly stopping: ReadonlySet<string>;
	/** Why the last start or stop did nothing. */
	readonly failure: string | undefined;
}

export const RUN_BOX = "run box";

/** Hears what becomes of a sandbox's commands while its list is on screen. */
export interface RunsWatcher {
	/** `command` has started. `pressed` is what was pressed for it, as in `RunsState.starting`. */
	readonly onStarted: (command: SandboxCommand, pressed: string) => void;
	/** `command` has been stopped, and is as its stop left it. */
	readonly onStopped: (command: SandboxCommand) => void;
}

/** What someone has typed, sent and not been answered for one sandbox's commands. */
export interface CommandRuns {
	/** The same object until something is typed: apart from `state`, so a key pressed draws only the Run box again. */
	readonly typed: () => TypedRun;
	/** The same object until something in it changes. */
	readonly state: () => RunsState;
	readonly subscribe: (listener: () => void) => () => void;
	/**
	 * Hears of each start and stop as it is answered. Nobody hears of one answered while no list is on screen, and
	 * nobody has to: a list that opens later is read after Kantel recorded it, so it has it already.
	 */
	readonly watch: (watcher: RunsWatcher) => () => void;
	readonly type: (change: Partial<Pick<TypedRun, "command" | "folder">>) => void;
	/** Puts `line` in the box to be looked at, and keeps what was typed there, which `putBack` returns. */
	readonly fill: (line: CommandLine, home: string) => void;
	readonly putBack: () => void;
	/**
	 * Starts `line`, or finds out about the unanswered run of the same line. One at a time: does nothing while another
	 * is on its way. `home` is the sandbox's home folder.
	 */
	readonly start: (line: CommandLine, pressed: string, home: string) => Promise<void>;
	readonly stop: (command: SandboxCommand) => Promise<void>;
	/** Forgets an unanswered run, by its key. */
	readonly letGo: (key: string) => void;
	readonly dismissFailure: () => void;
	/** Whether a command was started from here, by its ID. */
	readonly startedHere: (commandId: string) => boolean;
	/**
	 * Whether sending `command`'s line again does what it did. A command started by the CLI, the API or an agent may
	 * have had environment variables, input or a time limit, which its record doesn't say. One started from here had
	 * none. Nor had an unanswered run of the same line, and sending that again only finds out what became of it.
	 */
	readonly canRepeat: (command: SandboxCommand, home: string) => boolean;
}

/** The two calls to Kantel a sandbox's commands need, each for that one sandbox. */
export interface RunCalls {
	readonly run: (line: CommandLine, key: string) => Promise<SandboxCommand>;
	readonly stop: (commandId: string) => Promise<CommandEnd>;
}

export function createCommandRuns(calls: RunCalls): CommandRuns {
	let typed: TypedRun = { command: "", folder: undefined };
	let state: RunsState = { starting: undefined, unanswered: [], stopping: new Set(), failure: undefined };
	const startedIds = new Set<string>();
	const listeners = new Set<() => void>();
	const watchers = new Set<RunsWatcher>();
	const changed = () => {
		for (const listener of listeners) listener();
	};
	const set = (change: Partial<RunsState>) => {
		state = { ...state, ...change };
		changed();
	};
	const setTyped = (to: TypedRun) => {
		typed = to;
		changed();
	};
	const type = (change: Partial<Pick<TypedRun, "command" | "folder">>) =>
		setTyped({ ...typed, ...change, ...(change.command === "" ? { filled: undefined } : {}) });
	const fill = ({ command, cwd }: CommandLine, home: string) => {
		const own = typed.filled === undefined ? typed : typed.filled.replaced;
		// A folder is often typed before the command: with none typed yet, it is a draft all the same.
		const replaced = own?.command.trim() === "" && own.folder === undefined ? undefined : own;
		setTyped({ command, folder: cwd === home ? undefined : cwd, filled: { replaced } });
	};
	const without = (key: string) => state.unanswered.filter((run) => run.key !== key);

	const start = async (line: CommandLine, pressed: string, home: string) => {
		if (state.starting !== undefined) return;
		set({ starting: pressed, failure: undefined });
		const earlier = state.unanswered.find((run) => sameLine(run.line, line));
		const outcome = await startRun(calls.run, line, earlier, Date.now());
		if ("unanswered" in outcome) {
			const { unanswered } = outcome;
			set({ starting: undefined, unanswered: [...without(unanswered.key), unanswered] });
			return;
		}
		const unanswered = earlier === undefined ? state.unanswered : without(earlier.key);
		if ("refused" in outcome) {
			set({ starting: undefined, unanswered, failure: outcome.refused });
			return;
		}
		startedIds.add(outcome.started.id);
		// Left in the box, it would be one Enter from running twice. What was typed meanwhile is the next command, and
		// stays.
		if (sameLine({ command: typed.command, cwd: folderOf(typed.folder ?? home, home) }, line)) {
			// What it took the place of in the box, where it was put there from the list, is there again.
			if (typed.filled?.replaced === undefined) type({ command: "" });
			else setTyped(typed.filled.replaced);
		}
		// The list first: React then draws the new row and the emptied box at once.
		for (const { onStarted } of watchers) onStarted(outcome.started, pressed);
		set({ starting: undefined, unanswered });
	};

	const stop = async ({ mayBeRunning: _, ...command }: SandboxCommand) => {
		if (state.stopping.has(command.id)) return;
		set({ stopping: new Set(state.stopping).add(command.id), failure: undefined });
		const answered = (change: Partial<RunsState> = {}) =>
			set({ stopping: new Set([...state.stopping].filter((id) => id !== command.id)), ...change });
		try {
			const end = await calls.stop(command.id);
			if (end.state !== "running") {
				for (const { onStopped } of watchers) onStopped({ ...command, ...end });
			}
			answered();
		} catch (error) {
			answered({ failure: messageOf(error, `Kantel couldn't stop ${command.command}. Try again.`) });
		}
	};

	return {
		typed: () => typed,
		state: () => state,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		watch: (watcher) => {
			watchers.add(watcher);
			return () => {
				watchers.delete(watcher);
			};
		},
		type,
		fill,
		putBack: () => {
			if (typed.filled?.replaced !== undefined) setTyped(typed.filled.replaced);
		},
		start,
		stop,
		letGo: (key) => set({ unanswered: without(key) }),
		dismissFailure: () => set({ failure: undefined }),
		startedHere: (commandId) => startedIds.has(commandId),
		canRepeat: ({ id, command, cwd }, home) =>
			startedIds.has(id) || state.unanswered.some((run) => sameLine(run.line, { command, cwd: cwd ?? home })),
	};
}
