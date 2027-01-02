// Starting and stopping commands from a sandbox's page, where Kantel's answer may be lost on the way back. One whose
// start wasn't answered is kept with the key it was sent under, and every other try at it goes under that key, so what
// it started is answered and it never runs twice. Once nobody can say what became of it, its line isn't sent again until
// the person dismisses it: a new key would run it a second time.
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
	/**
	 * Nobody can say any more whether it started: its key is too old, or Kantel holds it for a start that never finished.
	 * Its line isn't sent again until the person dismisses it (`CommandRuns.letGo`).
	 */
	readonly unknowable?: true;
}

export type RunOutcome =
	| { readonly started: SandboxCommand }
	| { readonly unanswered: UnansweredRun }
	/** It didn't start: why. */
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

/** Whether Kantel has its key for a start that never finished, which it neither answers for nor starts again. */
const heldForGood = (error: unknown): boolean =>
	(error as { details?: { idempotencyKey?: unknown } } | undefined)?.details?.idempotencyKey === "held";

/** Starts `line`, or tries `earlier`, which is the same line unanswered, again. Sends nothing if that is unknowable. */
export async function startRun(
	start: (line: CommandLine, key: string) => Promise<SandboxCommand>,
	line: CommandLine,
	earlier: UnansweredRun | undefined,
	now: number,
): Promise<RunOutcome> {
	if (earlier !== undefined && (earlier.unknowable === true || now - earlier.firstAt > TRIED_AGAIN_FOR_MS)) {
		return { unanswered: { ...earlier, unknowable: true } };
	}
	const { key, firstAt } = earlier ?? { key: newRequestKey(), firstAt: now };
	try {
		return { started: await start(line, key) };
	} catch (error) {
		const said = messageOf(error, "Kantel couldn't run it.");
		if (heldForGood(error)) return { unanswered: { line, key, firstAt, why: said, unknowable: true } };
		if (!mayBeDone(error) && !(earlier !== undefined && refusedUnread(error))) return { refused: said };
		// What the browser says of a request with no answer is no help to anyone.
		const answered = error instanceof Object && "status" in error;
		const why = answered ? `${said.replace(/[.\s]+$/, "")}.` : "Kantel didn't answer.";
		return { unanswered: { line, key, firstAt, why } };
	}
}

/** How many of the last commands Up goes back through. */
const RECALLED_MAX = 50;

/** A line from the list of commands, and the ID of the command that ran it: who started that says what is known of it. */
export type RecordedLine = Pick<SandboxCommand, "id" | "command" | "cwd">;

/** The last commands run in a sandbox, newest first, each once for each folder it ran in, as it last ran there. */
export function recentLines(commands: readonly SandboxCommand[]): readonly RecordedLine[] {
	const lines: RecordedLine[] = [];
	for (const { id, command, cwd } of [...commands].sort((a, b) => b.startedAt - a.startedAt)) {
		if (lines.length === RECALLED_MAX) break;
		const line = { id, command, ...(cwd === undefined ? {} : { cwd }) };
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
	/** Set while the box holds a line put there from the list (`CommandRuns.fill`), edited or not. */
	readonly from?: {
		/** The ID of the command that ran the line. */
		readonly commandId: string;
		/** The person has changed the line or its folder since. */
		readonly edited: boolean;
		/** What was in the box before, which is there again once this line has started or been taken out. */
		readonly replaced: TypedRun;
	};
}

/**
 * What to know before the line in the box is sent. `may have started`: an earlier run of it is unknowable, so it isn't
 * sent until that is dismissed. `may differ`: it came from a command that may have had more to it than its line.
 */
export type Doubt = "may have started" | "may differ";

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
	/** Takes what the person typed. Emptying a box that was filled from the list is `putBack`. */
	readonly type: (change: Partial<Pick<TypedRun, "command" | "folder">>) => void;
	/** Puts a line from the list in the box to be looked at, and keeps what the person had typed there. */
	readonly fill: (line: RecordedLine, home: string) => void;
	/** Takes out a line that `fill` put there: the box is as it was before, its folder too. */
	readonly putBack: () => void;
	readonly doubt: (home: string) => Doubt | undefined;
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
	 * none. Nor had an unanswered run of the same line, and sending that again only finds out what became of it, until
	 * that is unknowable.
	 */
	readonly canRepeat: (command: RecordedLine, home: string) => boolean;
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
	const putBack = () => {
		if (typed.from !== undefined) setTyped(typed.from.replaced);
	};
	const type = (change: Partial<Pick<TypedRun, "command" | "folder">>) => {
		const to = { ...typed, ...change };
		if (to.command === typed.command && to.folder === typed.folder) return;
		if (to.from === undefined) setTyped(to);
		else if (to.command === "") putBack();
		else setTyped({ ...to, from: { ...to.from, edited: true } });
	};
	const fill = ({ id, command, cwd }: RecordedLine, home: string) => {
		// A line from the list that the person has edited is theirs by now, and is kept as what they typed is.
		const untouched = typed.from !== undefined && (!typed.from.edited || typed.command.trim() === "");
		const replaced = untouched && typed.from !== undefined ? typed.from.replaced : typed;
		setTyped({
			command,
			folder: cwd === home ? undefined : cwd,
			from: { commandId: id, edited: false, replaced },
		});
	};
	const lineOf = ({ command, folder }: TypedRun, home: string): CommandLine => ({
		command,
		cwd: folderOf(folder ?? home, home),
	});
	const unansweredOf = (line: CommandLine) => state.unanswered.find((run) => sameLine(run.line, line));
	const without = (key: string) => state.unanswered.filter((run) => run.key !== key);
	const canRepeat = ({ id, command, cwd }: RecordedLine, home: string) => {
		const earlier = unansweredOf({ command, cwd: cwd ?? home });
		return earlier === undefined ? startedIds.has(id) : earlier.unknowable !== true;
	};
	const doubt = (home: string): Doubt | undefined => {
		const line = lineOf(typed, home);
		if (unansweredOf(line)?.unknowable === true) return "may have started";
		if (typed.from === undefined || canRepeat({ id: typed.from.commandId, ...line }, home)) return undefined;
		return "may differ";
	};

	const start = async (line: CommandLine, pressed: string, home: string) => {
		if (state.starting !== undefined) return;
		set({ starting: pressed, failure: undefined });
		const earlier = unansweredOf(line);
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
		// stays. What the line took the place of is there again, unless that is the same line.
		let left = typed;
		while (sameLine(lineOf(left, home), line)) left = left.from?.replaced ?? { command: "", folder: left.folder };
		if (left !== typed) setTyped(left);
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
		putBack,
		doubt,
		start,
		stop,
		letGo: (key) => set({ unanswered: without(key) }),
		dismissFailure: () => set({ failure: undefined }),
		startedHere: (commandId) => startedIds.has(commandId),
		canRepeat,
	};
}
