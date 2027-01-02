// What a sandbox's Logs tab lists: its commands, and what happened to it, as one timeline. Which entries there are, in
// what order, and how far back they go while some of them haven't been read yet. `sandbox-logs.tsx` shows them.

import type { Sandbox, SandboxCommand, SandboxEvent, SandboxSnapshot } from "../compute-model.ts";
import type { HistoryRead } from "../history.tsx";

export type LogFilter = "all" | "commands" | "events";

/** One line of the timeline: a command, or something that happened to the sandbox. */
export type LogEntry =
	| { readonly kind: "command"; readonly id: string; readonly at: number; readonly command: SandboxCommand }
	| {
			readonly kind: "event";
			readonly id: string;
			readonly at: number;
			readonly text: string;
			readonly by: string;
			/** It went wrong. */
			readonly bad?: boolean;
	  };

/**
 * What the timeline says of an event Kantel recorded, and whether it is bad news. It leaves the others out: the
 * timeline has the sandbox's making and its snapshots already, and other tabs have the rest.
 */
const EVENTS: Readonly<Record<string, { readonly words: string; readonly bad?: true }>> = {
	"sandbox.oom_kill": { words: "Out of memory", bad: true },
	"sandbox.error": { words: "Failed", bad: true },
	"sandbox.degraded": { words: "Degraded", bad: true },
	"sandbox.recovered": { words: "Recovered" },
	"sandbox.upgraded": { words: "Upgraded to a microVM" },
	"sandbox.lost": { words: "Lost", bad: true },
	"sandbox.recreated": { words: "Made again on another host" },
};

/**
 * The timeline, newest first: the commands, the sandbox being made (from its environment, or forked), each snapshot in
 * its history, a stop's as Stopped, and what else happened to it. Nothing from before `from`, where one of them isn't
 * read yet.
 */
export function sandboxTimeline(
	sandbox: Pick<Sandbox, "id" | "createdAt" | "createdBy" | "forkedFrom">,
	commands: readonly SandboxCommand[],
	snapshots: readonly SandboxSnapshot[],
	events: readonly SandboxEvent[],
	from = 0,
): readonly LogEntry[] {
	// Its environments aren't named: an attach or a detach changes them after it's made, and Overview lists them.
	const made = sandbox.forkedFrom !== undefined ? `Forked from ${sandbox.forkedFrom}` : "Created";
	const entries: LogEntry[] = [
		...commands.map((command) => ({ kind: "command" as const, id: command.id, at: command.startedAt, command })),
		{ kind: "event", id: `made-${sandbox.id}`, at: sandbox.createdAt, text: made, by: sandbox.createdBy },
		...snapshots.map((snap) => ({
			kind: "event" as const,
			id: snap.id,
			at: snap.takenAt,
			text: snap.reason === "stop" ? "Stopped, snapshot taken" : "Snapshot taken",
			by: "Kantel",
		})),
		...events.flatMap(({ id, at, type, reason }) => {
			const known = EVENTS[type];
			if (known === undefined) return [];
			const { words, bad = false } = known;
			// A memory kill's reason begins by saying so.
			const text = reason === undefined ? words : type === "sandbox.oom_kill" ? reason : `${words}: ${reason}`;
			return [
				{
					kind: "event" as const,
					id,
					at,
					text,
					by: "Kantel",
					bad,
				},
			];
		}),
	];
	return entries.filter((entry) => entry.at >= from).sort((a, b) => b.at - a.at);
}

/** How far back a history is read: to the last entry of it, or all the way. */
const readTo = <T>({ state, more }: HistoryRead<T>, at: (entry: T) => number): number => {
	const last = state.status === "ready" && more !== undefined ? state.value.at(-1) : undefined;
	return last === undefined ? 0 : at(last);
};

/**
 * What a filter shows of the commands, the snapshots and the events, each read back to a time of its own: from the
 * latest of those it shows, as before that one's entries would show without the others'. `more` reads on from there.
 */
export function historiesShown(
	filter: LogFilter,
	ran: HistoryRead<Pick<SandboxCommand, "startedAt">>,
	taken: HistoryRead<Pick<SandboxSnapshot, "takenAt">>,
	happened: HistoryRead<Pick<SandboxEvent, "at">>,
): Pick<HistoryRead<unknown>, "more" | "reading" | "failed"> & { readonly from: number } {
	const shown = [
		...(filter === "events" ? [] : [{ ...ran, to: readTo(ran, ({ startedAt }) => startedAt) }]),
		...(filter === "commands"
			? []
			: [
					{ ...taken, to: readTo(taken, ({ takenAt }) => takenAt) },
					{ ...happened, to: readTo(happened, ({ at }) => at) },
				]),
	];
	const from = Math.max(...shown.map(({ to }) => to));
	const next = shown.flatMap(({ to, more }) => (more === undefined || to < from ? [] : [more]));
	const failed = shown.find((history) => history.failed !== undefined)?.failed;
	return {
		from,
		reading: shown.some(({ reading }) => reading),
		...(failed === undefined ? {} : { failed }),
		...(next.length === 0
			? {}
			: {
					more: () => {
						for (const more of next) more();
					},
				}),
	};
}

/** Whether a filter shows an entry. */
export const shownIn = (entry: LogEntry, filter: LogFilter): boolean =>
	filter === "all" || (filter === "commands" ? entry.kind === "command" : entry.kind === "event");
/** Whether it is a command that went wrong. */
export const failed = (entry: LogEntry): boolean =>
	entry.kind === "command" &&
	(entry.command.state === "timed_out" || (entry.command.state === "exited" && (entry.command.exitCode ?? 0) !== 0));
