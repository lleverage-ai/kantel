// A sandbox's Logs tab: one timeline, newest first, of the commands that ran in it and what happened to it (made,
// snapshots taken, stopped, short of memory, lost). A command opens in place with its output, followed while it runs. A
// table on a wide screen, rows on a phone. One that runs has Stop on its row. Follow, on from the start while the sandbox runs, asks every few seconds,
// while the page is on screen, for the commands started since the newest it has and those it last saw running. Run a
// command, over them (`run-command.tsx`), starts one, which is then a row like any other, opened. Run again, on an opened
// one that has ended, starts the same line in the same folder.

import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { useNow } from "../../primitives/clock.ts";
import { SegmentedControl } from "../../primitives/controls.tsx";
import { keepingFocus } from "../../primitives/focus.ts";
import { duration } from "../../primitives/format.ts";
import { AlertIcon, ChevronDownIcon, ChevronRightIcon } from "../../primitives/icons.tsx";
import { keepRead, lastRead, useReloadOn } from "../../primitives/load.ts";
import { EventIcon } from "../../primitives/lucide.tsx";
import { afterOnScreen, useOnScreenTimer, usePageShown } from "../../primitives/page-shown.ts";
import { SideScroll } from "../../primitives/side-scroll.tsx";
import { Skeleton } from "../../primitives/spinner.tsx";
import { Badge, StatusLabel } from "../../primitives/status.tsx";
import { Notice } from "../../primitives/surface.tsx";
import { Switch } from "../../primitives/switch.tsx";
import { ActionNotice } from "../action-notice.tsx";
import { CommandOutput } from "../command-output-view.tsx";
import type {
	CommandLine,
	Sandbox,
	SandboxCommand,
	SandboxEvent,
	SandboxesSource,
	SandboxSnapshot,
	SnapshotsSource,
} from "../compute-model.ts";
import { FOLLOWED_MAX, useFollow } from "../follow.ts";
import { type HistoryRead, ShowMore, useHistory } from "../history.tsx";
import { useKeepPlace } from "../keep-place.ts";
import { homeFolder } from "../model/sandbox.ts";
import { messageOf, table, tableFrame } from "../parts.tsx";
import { folderOf, recentLines, sameLine, startRun, type UnansweredRun } from "./command-runs.ts";
import { RunCommand } from "./run-command.tsx";
import type { SandboxNotice } from "./sandbox-actions.tsx";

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

const FILTERS: readonly { value: LogFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "commands", label: "Commands" },
	{ value: "events", label: "Events" },
];

/** How many open commands are followed at once, newest first: each holds one of the few connections a browser makes. */
const OPEN_FOLLOWED = 3;

/** When the events are read again soon after the sandbox changes, and how often in any case. */
const EVENT_WRITTEN_MS: readonly number[] = [2_000, 10_000];
const EVENTS_AGAIN_MS = 60_000;

/** How many commands are asked for by ID at once: the API takes 4,096 characters of IDs. */
const SETTLED_AT_ONCE = 50;
/** How long after one try to settle a lost sandbox's commands the next comes: doubled each time, up to the last. */
const SETTLE_MS = { first: 2_000, last: 60_000 };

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
const readTo = <T,>({ state, more }: HistoryRead<T>, at: (entry: T) => number): number => {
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

const shownIn = (entry: LogEntry, filter: LogFilter): boolean =>
	filter === "all" || (filter === "commands" ? entry.kind === "command" : entry.kind === "event");

/** "14:02:11" today, "2 Nov 14:02" before. */
function timeText(at: number, now: number): string {
	const when = new Date(at);
	const today = new Date(now).toDateString() === when.toDateString();
	return today
		? when.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
		: `${when.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${when.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

const failed = (entry: LogEntry): boolean =>
	entry.kind === "command" &&
	(entry.command.state === "timed_out" || (entry.command.state === "exited" && (entry.command.exitCode ?? 0) !== 0));

/** Whether how it ended is as it will stay: not while it runs, nor while it was killed and may. */
const settled = ({ state, mayBeRunning }: SandboxCommand): boolean => state !== "running" && mayBeRunning !== true;

/**
 * A command as it was read, and as another read has it, which may be an older one: an end stands, and only whether it
 * may still run moves on, with the output there was, which may be a follower's to the end.
 */
function laterOf(was: SandboxCommand, now: SandboxCommand): SandboxCommand {
	if (was.state === "running") return now;
	if (settled(was) || now.state === "running") return was;
	const { stdout, stderr, outputCut } = was;
	return { ...now, stdout, stderr, outputCut };
}

/** Commands as first read, with what was read of them since, and those started since. An end, once seen, stands. */
export function broughtUpToDate(
	read: readonly SandboxCommand[],
	since: ReadonlyMap<string, SandboxCommand>,
): readonly SandboxCommand[] {
	const known = new Set(read.map(({ id }) => id));
	return [
		...[...since.values()].filter(({ id }) => !known.has(id)),
		...read.map((command) => {
			const later = since.get(command.id);
			return later === undefined ? command : laterOf(command, later);
		}),
	];
}

/** What was read since, with `items` read now. Answers come in any order: an end seen stands, with its output. */
export function withRead(
	since: ReadonlyMap<string, SandboxCommand>,
	items: readonly SandboxCommand[],
): ReadonlyMap<string, SandboxCommand> {
	const next = new Map(since);
	for (const item of items) {
		const was = next.get(item.id);
		next.set(item.id, was === undefined ? item : laterOf(was, item));
	}
	return next;
}

/** What of `since` was read after it was `old`. */
export const readAfter = (
	since: ReadonlyMap<string, SandboxCommand>,
	old: ReadonlyMap<string, SandboxCommand>,
): ReadonlyMap<string, SandboxCommand> => new Map([...since].filter(([id, command]) => old.get(id) !== command));

/**
 * What to ask for to bring `commands` up to date: those started since the newest, and those that ran, or may. Another
 * may have started in the same millisecond as the newest, so that time is asked for again, but for those of it that have
 * ended: with nothing new there is then nothing to send.
 *
 * `unread`: those of them run from here that no read has had yet. They say nothing of what else had started by then, so the
 * newest is the newest of the others. With none but those, all is asked for.
 */
export function newerThan(commands: readonly SandboxCommand[], unread: ReadonlySet<string> = new Set()) {
	const read = commands.filter(({ id }) => !unread.has(id));
	if (read.length === 0) return undefined;
	const since = Math.max(...read.map(({ startedAt }) => startedAt));
	const ids = (of: (command: SandboxCommand) => boolean) => commands.filter(of).map(({ id }) => id);
	return {
		since,
		also: ids((command) => !settled(command)),
		// As many as are asked for at once: any past them are only read again.
		except: ids((command) => settled(command) && command.startedAt === since).slice(0, SETTLED_AT_ONCE),
	};
}

/**
 * A lost sandbox's commands: none runs, whatever was read of it. Its loss kills each that did, but is recorded before
 * they are, so one last read as running shows as killed until its own end is read (`readSettled`).
 */
export const endedByLoss = (commands: readonly SandboxCommand[]): readonly SandboxCommand[] =>
	commands.map((command) => (command.state === "running" ? { ...command, state: "killed" } : command));

/** Reads each of `commands` last seen running as it is now, however many and however old, and those started since. */
export async function readSettled(
	source: Pick<SandboxesSource, "history">,
	sandboxId: string,
	commands: readonly SandboxCommand[],
	take: (items: readonly SandboxCommand[]) => void,
	unread?: ReadonlySet<string>,
): Promise<void> {
	const newer = newerThan(commands, unread);
	if (newer === undefined) return;
	for (let at = 0; at < newer.also.length; at += SETTLED_AT_ONCE) {
		let page = await source.history(sandboxId, {
			...newer,
			also: newer.also.slice(at, at + SETTLED_AT_ONCE),
		});
		take(page.items);
		while (page.more !== undefined) {
			page = await page.more();
			take(page.items);
		}
	}
}

/**
 * A sandbox's commands, read as far as someone looks, and while `following` brought up to date as Follow does. Those of
 * a `lost` one are read until the end of each is, and none shows as running meanwhile.
 */
function useCommands(source: Pick<SandboxesSource, "history">, sandboxId: string, following: boolean, lost: boolean) {
	const ran = useHistory(() => source.history(sandboxId), [source, sandboxId]);
	const [since, setSince] = useState<ReadonlyMap<string, SandboxCommand>>(new Map());
	const read = ran.state.status === "ready" ? ran.state.value : undefined;
	const recorded = useMemo(() => (read === undefined ? undefined : broughtUpToDate(read, since)), [read, since]);
	const commands = useMemo(() => (lost && recorded !== undefined ? endedByLoss(recorded) : recorded), [lost, recorded]);
	const latest = useRef(recorded);
	latest.current = recorded;
	const take = useCallback((items: readonly SandboxCommand[]) => {
		setSince((current) => withRead(current, items));
	}, []);
	/** Those run from here that no read of the history has had yet (`newerThan`). */
	const unread = useRef<ReadonlySet<string>>(new Set());
	const had = useCallback((items: readonly SandboxCommand[]) => {
		if (unread.current.size === 0) return;
		const ids = new Set(items.map(({ id }) => id));
		unread.current = new Set([...unread.current].filter((id) => !ids.has(id)));
	}, []);
	useEffect(() => had(read ?? []), [read, had]);
	const takeStarted = useCallback(
		(command: SandboxCommand) => {
			unread.current = new Set(unread.current).add(command.id);
			take([command]);
		},
		[take],
	);
	const { reload } = ran;
	// What was read since stays until the whole has been read again, however long that takes, and then goes but for what
	// came meanwhile, which may be newer.
	const latestSince = useRef(since);
	latestSince.current = since;
	const replacing = useRef<ReadonlyMap<string, SandboxCommand>>(undefined);
	const again = useCallback(() => {
		replacing.current = latestSince.current;
		reload();
	}, [reload]);
	// Not while the whole is being read, or couldn't be: `useLoad` tries that again itself, and says so.
	const ready = ran.state.status === "ready" && ran.state.stale === undefined && !ran.pending;
	useLayoutEffect(() => {
		const old = replacing.current;
		if (!ready || old === undefined) return;
		replacing.current = undefined;
		setSince((current) => readAfter(current, old));
	}, [ready]);
	const shown = usePageShown();
	useFollow(
		following && ready,
		{
			// None to have when it is more at once than a page holds.
			read: async () => {
				const newer = await source.history(sandboxId, newerThan(latest.current ?? [], unread.current));
				if (newer.more !== undefined) return undefined;
				had(newer.items);
				return newer.items;
			},
			take,
			again,
		},
		[source, sandboxId],
	);
	useEffect(() => {
		if (following && since.size > FOLLOWED_MAX) again();
	}, [following, since.size, again]);
	const unsettled = lost && recorded?.some(({ state }) => state === "running") === true;
	useEffect(() => {
		if (!unsettled) return;
		let live = true;
		let cancel: (() => void) | undefined;
		const settle = async (wait: number) => {
			// One that can't be read now is with the next try.
			await readSettled(
				source,
				sandboxId,
				latest.current ?? [],
				(items) => {
					if (live) take(items);
				},
				unread.current,
			).catch(() => {});
			if (live) cancel = afterOnScreen(Date.now() + wait, () => void settle(Math.min(wait * 2, SETTLE_MS.last)));
		};
		cancel = afterOnScreen(0, () => void settle(SETTLE_MS.first));
		return () => {
			live = false;
			cancel?.();
		};
	}, [unsettled, source, sandboxId, take]);
	return { ran, commands, take, takeStarted, shown, reload: again };
}

/** How long a running command has run, ticking on from the page's own time. */
function RunningFor({ since, now }: { since: number; now: number }) {
	const tick = useNow(1000);
	const first = useRef({ now, tick });
	return <>{duration(first.current.now - since + (tick - first.current.tick))}</>;
}

const took = (command: SandboxCommand, now: number) =>
	command.state === "running" ? (
		<RunningFor since={command.startedAt} now={now} />
	) : command.durationMs === undefined ? null : (
		duration(command.durationMs)
	);

/** Stops one command: its row says how it ended, and takes the focus this had. */
function StopCommand({ command, busy, onStop }: { command: SandboxCommand; busy: boolean; onStop: () => void }) {
	const box = useRef<HTMLSpanElement>(null);
	// However it ends, by this or by itself, there is nothing left here to press.
	useLayoutEffect(() => {
		const button = box.current?.querySelector("button") ?? null;
		const row = box.current?.closest("[data-log]");
		return () => {
			if (button !== null && document.activeElement === button) {
				row?.querySelector<HTMLElement>("button[aria-expanded]")?.focus();
			}
		};
	}, []);
	return (
		// No height of its own: a row that lost some as its command ended would move the rows someone is reading.
		<span ref={box} className="flex h-0 flex-none items-center">
			<Button size="xs" aria-label={`Stop ${command.command}`} busy={busy} onClick={onStop}>
				Stop
			</Button>
		</span>
	);
}

/** How a command stands: Running, or how it ended. `named`: a phone's, with no column to say what the number is. */
function Outcome({ command, named = false }: { command: SandboxCommand; named?: boolean }) {
	if (command.state === "running") return <StatusLabel status="working">Running</StatusLabel>;
	if (command.state === "timed_out") return <Badge tone="error">Timed out</Badge>;
	if (command.state === "killed") return <span className="text-muted">Killed</span>;
	if (command.exitCode === undefined) return null;
	if (command.exitCode !== 0) return <Badge tone="error">{`${named ? "Exit " : ""}${command.exitCode}`}</Badge>;
	return named ? null : <span className="text-faint">0</span>;
}

/** How a command ended, as it is said aloud. */
const endedText = ({ command, state, exitCode }: SandboxCommand): string =>
	state === "exited" && exitCode !== undefined ? `${command} has ended with exit ${exitCode}` : `${command} has ended`;

/** What happened, whole: its reason is what says what to do. */
function EventText({ entry }: { entry: Extract<LogEntry, { kind: "event" }> }) {
	const Icon = entry.bad === true ? AlertIcon : EventIcon;
	return (
		<span className="flex min-w-0 flex-1 items-start gap-2 text-md text-muted">
			<Icon size="sm" className={`mt-0.5 flex-none ${entry.bad === true ? "text-status-error" : ""}`} />
			<span className="min-w-0 wrap-anywhere">{entry.text}</span>
		</span>
	);
}

/** A command, as the button that opens its output. */
function CommandButton({
	command,
	open,
	detailId,
	onToggle,
}: {
	command: SandboxCommand;
	open: boolean;
	detailId: string;
	onToggle: () => void;
}) {
	const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
	return (
		<button
			type="button"
			className="kt-focusable flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-xs text-left font-mono text-code text-fg"
			aria-expanded={open}
			aria-controls={open ? detailId : undefined}
			title={command.command}
			onClick={onToggle}
		>
			<Chevron size="sm" className="flex-none text-faint" />
			<span className="truncate">{command.command}</span>
		</button>
	);
}

/** A command as a sentence names it: the start of its first line. */
const NAMED_MAX = 80;
const shortLine = (command: string): string => {
	const [first = "", ...rest] = command.trim().split("\n");
	return rest.length === 0 && first.length <= NAMED_MAX ? first : `${first.slice(0, NAMED_MAX)}…`;
};

/** What was pressed, where it was the field's Run. */
const FIELD = "field";

const head = "h-control-md border-b border-border px-2 py-0 label-caps whitespace-nowrap text-muted";
const cell = "border-b border-border px-2 py-2 align-middle";

export function SandboxLogs({
	source,
	snapshots,
	sandbox,
	now,
	narrow = false,
	initialOpen,
}: {
	source: Pick<SandboxesSource, "history" | "events" | "commandOutput" | "runCommand" | "stopCommand">;
	snapshots: Pick<SnapshotsSource, "history">;
	sandbox: Sandbox;
	now: number;
	narrow?: boolean;
	/** Show these open first: for a story. */
	initialOpen?: readonly string[];
}) {
	const [filter, setFilter] = useState<LogFilter>("all");
	const [follow, setFollow] = useState(true);
	const following = follow && sandbox.state === "running";
	const lost = sandbox.state === "lost";
	const {
		ran,
		commands,
		take,
		takeStarted,
		shown,
		reload: readCommands,
	} = useCommands(source, sandbox.id, following, lost);
	const taken = useHistory(
		() => snapshots.history(sandbox.id, sandbox.accountId),
		[snapshots, sandbox.id, sandbox.accountId],
	);
	const happened = useHistory(
		() => source.events(sandbox.id, sandbox.accountId),
		[source, sandbox.id, sandbox.accountId],
	);
	const reload = useCallback(() => {
		readCommands();
		taken.reload();
		happened.reload();
	}, [readCommands, taken.reload, happened.reload]);
	const readLoss = useCallback(() => {
		ran.reload();
		taken.reload();
		happened.reload();
	}, [ran.reload, taken.reload, happened.reload]);
	// Opened or closed by the person; the newest failure as they are first read starts open, and later ones don't.
	const [opened, setOpened] = useState<ReadonlySet<string> | undefined>(() =>
		initialOpen === undefined ? undefined : new Set(initialOpen),
	);
	const startsOpen = useRef<ReadonlySet<string>>(undefined);
	const details = useId();
	// A stop (or a save) adds a snapshot, and its event, and a stop ends its commands.
	useReloadOn(sandbox.snapshot?.id, reload);
	// Its page reads the sandbox as it changes, and most of what the events are about shows in it. A loss can take a
	// snapshot, and one more command may have started before it; what was read of the others since stands.
	useReloadOn(
		[sandbox.state, sandbox.kind, sandbox.unresponsive, sandbox.oomKills].join(),
		lost ? readLoss : happened.reload,
		EVENT_WRITTEN_MS,
	);
	// But an event is written after its change shows, however long after where a write had to be tried again, and nothing
	// says when: so they are also read now and then, while they are on screen.
	useOnScreenTimer(happened.reload, happened.pending ? undefined : EVENTS_AGAIN_MS, happened.lastRead);

	// Only what is shown is waited for, so one history that can't be read leaves the other to be seen.
	const needed = [
		...(filter === "events" ? [] : [ran.state]),
		...(filter === "commands" ? [] : [taken.state, happened.state]),
	];
	const unread = needed.find((state) => state.status === "error");
	const loading = needed.some((state) => state.status === "loading") || (filter !== "events" && commands === undefined);
	const { from, ...further } = historiesShown(filter, ran, taken, happened);
	const timeline = sandboxTimeline(
		sandbox,
		commands ?? [],
		taken.state.status === "ready" ? taken.state.value : [],
		happened.state.status === "ready" ? happened.state.value : [],
		from,
	);
	const entries = timeline.filter((entry) => shownIn(entry, filter));
	// The same one whatever is shown.
	if (commands !== undefined) {
		startsOpen.current ??= new Set(
			sandboxTimeline(sandbox, commands, [], [])
				.filter(failed)
				.slice(0, 1)
				.map((entry) => entry.id),
		);
	}
	const open = opened ?? startsOpen.current ?? new Set();
	const list = useRef<HTMLDivElement>(null);
	useKeepPlace(list, { ids: entries.map(({ id }) => id).join(), of: filter, opened });
	const toggle = (id: string) => {
		const next = new Set(open);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		setOpened(next);
	};
	const followed = entries
		.filter((entry) => entry.kind === "command" && entry.command.state === "running" && open.has(entry.id))
		.slice(0, OPEN_FOLLOWED);
	const output = (command: SandboxCommand) => (
		<CommandOutput
			source={source.commandOutput}
			sandboxId={sandbox.id}
			command={command}
			live={followed.some(({ id }) => id === command.id)}
			stops={stops.get(command.id) ?? 0}
			onScreen={shown}
			onEnded={(ended) => {
				take([ended]);
				if (ranHere.current.has(ended.id)) setSaid(endedText(ended));
			}}
		/>
	);
	const canStop = source.stopCommand !== undefined && sandbox.state === "running";
	const [notice, setNotice] = useState<SandboxNotice>();
	const [said, setSaid] = useState("");
	/** Those being stopped here, and how many times each has been. */
	const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
	const [stops, setStops] = useState<ReadonlyMap<string, number>>(new Map());
	const stop = async ({ mayBeRunning: _, ...command }: SandboxCommand) => {
		setNotice(undefined);
		setStopping((current) => new Set(current).add(command.id));
		try {
			const end = await source.stopCommand?.(sandbox.id, command.id);
			if (end === undefined || end.state === "running") return;
			take([{ ...command, ...end }]);
			// Whoever saw its end first, Follow or this, what it printed up to it is still to be read.
			setStops((current) => new Map(current).set(command.id, (current.get(command.id) ?? 0) + 1));
			if (end.mayBeRunning !== true) setSaid(`${command.command} has ended`);
		} catch (caught) {
			setNotice({ level: "error", text: messageOf(caught, `Kantel couldn't stop ${command.command}. Try again.`) });
		} finally {
			setStopping((current) => new Set([...current].filter((id) => id !== command.id)));
		}
	};
	/** Those run from here, whose end is said to who can't see it come. */
	const ranHere = useRef(new Set<string>());
	const { runCommand } = source;
	const takesCommands =
		(sandbox.state === "starting" || (sandbox.state === "running" && sandbox.unresponsive === undefined)) &&
		sandbox.hostUnreachable !== true;
	const home = homeFolder(sandbox.kind);
	// Someone who looks at another tab, or another page, comes back to the folder they were working in.
	const folderKey = `run in ${sandbox.id}`;
	const [folder, setFolder] = useState(() => lastRead<string>(source, folderKey));
	const keepFolder = (to: string | undefined) => {
		setFolder(to);
		keepRead(source, folderKey, to);
	};
	const [draft, setDraft] = useState("");
	/** What is in the field and its folder, as they are once an answer comes. */
	const typed = useRef<CommandLine>({ command: "" });
	typed.current = { command: draft, cwd: folderOf(folder ?? home, home) };
	const recent = useMemo(() => recentLines(commands ?? []), [commands]);
	/** Those run from here that may have started, until Kantel says, or someone lets one go. */
	const [unanswered, setUnanswered] = useState<readonly UnansweredRun[]>([]);
	const letGo = (key: string) => setUnanswered((current) => current.filter((each) => each.key !== key));
	// One at a time, by what was pressed: the field, a row's ID or an unanswered one's key. The ref is for a second press
	// before the first shows.
	const [running, setRunning] = useState<string>();
	const onItsWay = useRef(false);
	/** The row to go to once it is there: one run from further down starts above what is on screen. */
	const goTo = useRef<string>(undefined);
	/** Starts `line`, or finds out about the one of it that wasn't answered. */
	const start = async (line: CommandLine, pressed: string): Promise<void> => {
		if (runCommand === undefined || onItsWay.current) return;
		onItsWay.current = true;
		setRunning(pressed);
		setNotice(undefined);
		const button = document.activeElement;
		const earlier = unanswered.find((each) => sameLine(each.line, line));
		const outcome = await startRun((...one) => runCommand(sandbox.id, ...one), line, earlier, Date.now());
		onItsWay.current = false;
		setRunning(undefined);
		if ("unanswered" in outcome) {
			const { unanswered: run } = outcome;
			setUnanswered((current) => [...current.filter(({ key }) => key !== run.key), run]);
			return;
		}
		if (earlier !== undefined) letGo(earlier.key);
		if ("refused" in outcome) {
			setNotice({ level: "error", text: outcome.refused });
			return;
		}
		const { started } = outcome;
		// Someone who has gone on elsewhere is left there. Safari gives a pressed button no focus, and then nothing has it.
		const stayed = document.activeElement === button || document.activeElement === document.body;
		if (pressed !== FIELD && stayed) goTo.current = started.id;
		ranHere.current.add(started.id);
		takeStarted(started);
		// Left there it would be one Enter from running twice. What was typed meanwhile is the next one.
		if (sameLine(typed.current, line)) setDraft("");
		// Where it can be seen, whatever was shown.
		setFilter((current) => (current === "events" ? "all" : current));
		setOpened((current) => new Set([...(current ?? startsOpen.current ?? []), started.id]));
		setSaid(`${line.command} has started`);
	};
	useEffect(() => {
		if (goTo.current === undefined) return;
		const row = [...(list.current?.querySelectorAll<HTMLElement>("[data-log]") ?? [])].find(
			({ dataset }) => dataset.log === goTo.current,
		);
		if (row === undefined) return;
		goTo.current = undefined;
		row.querySelector<HTMLElement>("button[aria-expanded]")?.focus();
	});
	const runAgain = ({ id, command, cwd }: SandboxCommand) =>
		// With its folder, as the field sends it, so that one unanswered from there is known here.
		start({ command, cwd: cwd ?? home }, id);
	/** Over what an opened command printed: where it ran, and, once it has ended, running it again. */
	const ranIn = (command: SandboxCommand) => {
		const again = runCommand !== undefined && sandbox.noCommands !== true && takesCommands;
		// One whose host couldn't be told to stop it may still run: it is stopped first.
		const offered = again && settled(command);
		if (command.cwd === undefined && !offered) return null;
		return (
			// As tall without the button as with it: it comes as the command ends, under what someone is reading.
			<div className="flex min-h-control-xs min-w-0 items-center justify-between gap-3 pb-2">
				<span className="min-w-0 truncate text-sm text-muted" title={command.cwd}>
					{command.cwd === undefined ? null : (
						<>
							In <span className="font-mono text-code">{command.cwd}</span>
						</>
					)}
				</span>
				{offered ? (
					<Button
						size="xs"
						aria-label={`Run ${command.command} again`}
						busy={running === command.id}
						disabled={running !== undefined && running !== command.id}
						onClick={() => void runAgain(command)}
					>
						Run again
					</Button>
				) : null}
			</div>
		);
	};
	const stopOf = (command: SandboxCommand) =>
		canStop && !settled(command) ? (
			<StopCommand command={command} busy={stopping.has(command.id)} onStop={() => void stop(command)} />
		) : null;
	// Not while it is being told: until its host answers, it is always so.
	const untold = canStop
		? (commands ?? []).filter(({ id, mayBeRunning }) => mayBeRunning === true && !stopping.has(id)).length
		: 0;
	const detailId = (id: string) => `${details}-${id}`;

	return (
		<div ref={list} className="flex min-w-0 flex-col gap-3 [overflow-anchor:none]">
			{runCommand === undefined || sandbox.noCommands === true ? null : (
				<RunCommand
					run={(line) => start(line, FIELD)}
					draft={draft}
					onDraft={setDraft}
					available={takesCommands}
					starting={sandbox.state === "starting"}
					busy={running !== undefined}
					home={home}
					folder={folder}
					onFolder={keepFolder}
					recent={recent}
					narrow={narrow}
				/>
			)}
			{unanswered.map(({ line, key, why }) => (
				<Notice
					key={key}
					level="error"
					action={
						<span className="flex gap-1">
							<Button
								size="xs"
								busy={running === key}
								disabled={(running !== undefined && running !== key) || !takesCommands}
								onClick={() => void start(line, key)}
							>
								Try again
							</Button>
							<Button size="xs" variant="ghost" onClick={() => keepingFocus(() => letGo(key))}>
								Dismiss
							</Button>
						</span>
					}
				>
					{why} <span className="font-mono text-code">{shortLine(line.command)}</span> may have started. Try again to
					find out: it won't run twice.
				</Notice>
			))}
			<div className="flex flex-wrap items-center justify-between gap-3">
				<SegmentedControl label="Show" options={FILTERS} value={filter} onChange={setFilter} />
				<Switch label="Follow" checked={following} onChange={setFollow} disabled={sandbox.state !== "running"} />
			</div>
			{notice === undefined ? null : <ActionNotice notice={notice} onDismiss={() => setNotice(undefined)} />}
			{untold === 0 ? null : (
				<Notice level="warning">
					{untold === 1
						? "A stopped command may still be running: its host couldn't be told. Press Stop to try again."
						: `${untold} stopped commands may still be running: their host couldn't be told. Press Stop on each to try again.`}
				</Notice>
			)}
			<p role="status" className="kt-sr-only">
				{said}
			</p>
			{unread !== undefined ? (
				<Notice
					level="error"
					action={
						<Button size="sm" onClick={reload}>
							Try again
						</Button>
					}
				>
					{messageOf(unread.error, `Kantel couldn't read ${sandbox.name}'s logs.`)}
				</Notice>
			) : loading ? (
				<Skeleton lines={5} />
			) : entries.length === 0 ? (
				<p className="m-0 text-sm text-muted">
					{filter === "commands" ? "No commands have run in it yet." : "Nothing yet."}
				</p>
			) : narrow ? (
				<ul className="m-0 flex list-none flex-col p-0">
					{entries.map((entry) => (
						<li key={entry.id} className="flex min-w-0 flex-col gap-1 border-b border-border py-3" data-log={entry.id}>
							<span className="flex min-w-0 items-center gap-2">
								{entry.kind === "command" ? (
									<CommandButton
										command={entry.command}
										open={open.has(entry.id)}
										detailId={detailId(entry.id)}
										onToggle={() => toggle(entry.id)}
									/>
								) : (
									<EventText entry={entry} />
								)}
								{entry.kind === "command" ? (
									<span className="flex flex-none items-center gap-2 empty:hidden">
										<Outcome command={entry.command} named />
										{stopOf(entry.command)}
									</span>
								) : null}
							</span>
							<span className="flex min-w-0 flex-wrap gap-x-3 text-sm text-muted">
								<span className="tabular-nums">{timeText(entry.at, now)}</span>
								{(entry.kind === "command" ? entry.command.by : entry.by) === "" ? null : (
									<span>{entry.kind === "command" ? entry.command.by : entry.by}</span>
								)}
								{entry.kind === "command" ? (
									<span className="tabular-nums empty:hidden">{took(entry.command, now)}</span>
								) : null}
							</span>
							{entry.kind === "command" && open.has(entry.id) ? (
								<div id={detailId(entry.id)} className="min-w-0 pt-1">
									{ranIn(entry.command)}
									{output(entry.command)}
								</div>
							) : null}
						</li>
					))}
				</ul>
			) : (
				<SideScroll className={tableFrame}>
					<table className={table}>
						<thead>
							<tr>
								<th className={`${head} w-24`} scope="col">
									Time
								</th>
								<th className={head} scope="col">
									Command
								</th>
								<th className={head} scope="col">
									By
								</th>
								<th className={`${head} text-right`} scope="col">
									Exit
								</th>
								<th className={`${head} text-right`} scope="col">
									Took
								</th>
							</tr>
						</thead>
						<tbody>
							{entries.map((entry) => {
								const isOpen = entry.kind === "command" && open.has(entry.id);
								return (
									<Fragment key={entry.id}>
										{/* A command is one target: a click anywhere on its row opens it, as its button does from the keyboard. */}
										<tr
											className={`${isOpen ? "bg-hover" : "hover:bg-hover"} ${entry.kind === "command" ? "cursor-pointer" : ""}`}
											data-log={entry.id}
											onClick={
												entry.kind === "event"
													? undefined
													: (event) => {
															if (!(event.target as HTMLElement).closest("button, a")) toggle(entry.id);
														}
											}
										>
											<td className={`${cell} font-mono text-code whitespace-nowrap text-faint tabular-nums`}>
												{timeText(entry.at, now)}
											</td>
											<td className={`${cell} max-w-0 w-full`}>
												{entry.kind === "event" ? (
													<EventText entry={entry} />
												) : (
													<CommandButton
														command={entry.command}
														open={isOpen}
														detailId={detailId(entry.id)}
														onToggle={() => toggle(entry.id)}
													/>
												)}
											</td>
											<td className={`${cell} whitespace-nowrap text-muted`}>
												{entry.kind === "command" ? entry.command.by : entry.by}
											</td>
											<td className={`${cell} text-right whitespace-nowrap tabular-nums`}>
												{entry.kind === "command" ? (
													<span className="flex items-center justify-end gap-2">
														<Outcome command={entry.command} />
														{stopOf(entry.command)}
													</span>
												) : null}
											</td>
											<td className={`${cell} text-right whitespace-nowrap text-faint tabular-nums`}>
												{entry.kind === "command" ? took(entry.command, now) : null}
											</td>
										</tr>
										{isOpen ? (
											<tr id={detailId(entry.id)}>
												<td className="border-b border-border" />
												<td className="border-b border-border px-2 pt-2 pb-3" colSpan={4}>
													{ranIn(entry.command)}
													{output(entry.command)}
												</td>
											</tr>
										) : null}
									</Fragment>
								);
							})}
						</tbody>
					</table>
				</SideScroll>
			)}
			{unread !== undefined || loading ? null : <ShowMore of={further} />}
		</div>
	);
}
