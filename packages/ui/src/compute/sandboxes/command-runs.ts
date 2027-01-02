// Starting a command from a sandbox's page, where Kantel's answer may be lost on the way back. One whose start wasn't
// answered is kept with the key it was sent under, and every other try at it goes under that key, so what it started is
// answered and it never runs twice. Once the key can't be counted on, it isn't sent again at all.

import { mayBeDone } from "../../primitives/load.ts";
import { newRequestKey } from "../../primitives/request-key.ts";
import type { CommandLine, SandboxCommand } from "../compute-model.ts";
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
