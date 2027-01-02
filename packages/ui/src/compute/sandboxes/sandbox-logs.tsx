// A sandbox's Logs tab: one timeline, newest first, of the commands that ran in it and what happened to it (made,
// snapshots taken, stopped, short of memory, lost). A command opens in place with its output, which is followed while
// it runs, and has Stop on its row. Follow is on from the start while the sandbox runs: every few seconds, while the
// page is on screen, it asks for the commands started since the newest it has and those it last saw running. Over the
// timeline, Run a command starts one, which is then a row like any other, opened.
//
// Each part has a file of its own: which entries there are (`logs-timeline.ts`), reading the commands
// (`use-commands.ts`), what someone typed and sent, which outlasts this tab (`command-runs.ts`), the Run box
// (`run-command.tsx`), and the rows (`log-table.tsx` on a wide screen, `log-phone-rows.tsx` on a phone).

import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "../../primitives/button.tsx";
import { SegmentedControl } from "../../primitives/controls.tsx";
import { useReloadOn } from "../../primitives/load.ts";
import { useOnScreenTimer } from "../../primitives/page-shown.ts";
import { Skeleton } from "../../primitives/spinner.tsx";
import { Notice } from "../../primitives/surface.tsx";
import { Switch } from "../../primitives/switch.tsx";
import { ActionNotice } from "../action-notice.tsx";
import { CommandOutput } from "../command-output-view.tsx";
import type { CommandLine, Sandbox, SandboxCommand, SandboxesSource, SnapshotsSource } from "../compute-model.ts";
import { ShowMore, useHistory } from "../history.tsx";
import { useKeepPlace } from "../keep-place.ts";
import { homeFolder } from "../model/sandbox.ts";
import { messageOf } from "../parts.tsx";
import { RUN_BOX, type RunsWatcher, recentLines } from "./command-runs.ts";
import { commandRunsOf } from "./kept-command-runs.ts";
import { type LogRowsProps, StopCommand } from "./log-parts.tsx";
import { LogPhoneRows } from "./log-phone-rows.tsx";
import { LogTable } from "./log-table.tsx";
import { failed, historiesShown, type LogFilter, sandboxTimeline, shownIn } from "./logs-timeline.ts";
import { RanIn } from "./ran-in.tsx";
import { RunCommand } from "./run-command.tsx";
import { UnansweredRuns } from "./unanswered-runs.tsx";
import { settled, useCommands } from "./use-commands.ts";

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

/** What a history that hasn't been read has: one array, so that what is made of it isn't made again each time. */
const NONE: readonly never[] = [];

/** How a command ended, as it is said aloud. */
const endedText = ({ command, state, exitCode }: SandboxCommand): string =>
	state === "exited" && exitCode !== undefined ? `${command} has ended with exit ${exitCode}` : `${command} has ended`;

export function SandboxLogs({
	source,
	snapshots,
	sandbox,
	now,
	narrow = false,
	toRun = false,
	initialOpen,
}: {
	source: Pick<SandboxesSource, "history" | "events" | "commandOutput" | "runCommand" | "stopCommand">;
	snapshots: Pick<SnapshotsSource, "history">;
	sandbox: Sandbox;
	now: number;
	narrow?: boolean;
	/** Someone came here to run a command: the Run box has focus from the start. */
	toRun?: boolean;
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
	// But an event is written after its change shows, however long after where a write had to be tried again, and
	// nothing says when: so they are also read now and then, while they are on screen.
	useOnScreenTimer(happened.reload, happened.pending ? undefined : EVENTS_AGAIN_MS, happened.lastRead);

	// Only what is shown is waited for, so one history that can't be read leaves the other to be seen.
	const needed = [
		...(filter === "events" ? [] : [ran.state]),
		...(filter === "commands" ? [] : [taken.state, happened.state]),
	];
	const unread = needed.find((state) => state.status === "error");
	const loading = needed.some((state) => state.status === "loading") || (filter !== "events" && commands === undefined);
	const { id, createdAt, createdBy, forkedFrom } = sandbox;
	const { from, ...further } = historiesShown(filter, ran, taken, happened);
	// Each list is the same array until it is read again, which `taken.state` and `happened.state` around it are not.
	const snapshotsTaken = taken.state.status === "ready" ? taken.state.value : NONE;
	const events = happened.state.status === "ready" ? happened.state.value : NONE;
	const timeline = useMemo(
		() => sandboxTimeline({ id, createdAt, createdBy, forkedFrom }, commands ?? NONE, snapshotsTaken, events, from),
		[id, createdAt, createdBy, forkedFrom, commands, snapshotsTaken, events, from],
	);
	const entries = useMemo(() => timeline.filter((entry) => shownIn(entry, filter)), [timeline, filter]);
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
	const runs = commandRunsOf(source, sandbox.id);
	const { starting, unanswered, stopping, failure } = useSyncExternalStore(runs.subscribe, runs.state, runs.state);
	const [said, setSaid] = useState("");
	/** How many times each command has been stopped: what it printed up to its end is read again after each. */
	const [stops, setStops] = useState<ReadonlyMap<string, number>>(new Map());
	/** What had focus as a run was asked for from this list. Undefined for one asked for before the list was opened. */
	const pressedOn = useRef<Element | null>(undefined);
	/** The row to go to once it is there: a command run again from further down starts above what is on screen. */
	const goTo = useRef<string>(undefined);
	/** The Run box's field. */
	const box = useRef<HTMLTextAreaElement>(null);
	const watcher = useRef<RunsWatcher>(undefined);
	watcher.current = {
		onStarted: (command, pressed) => {
			// Someone who has gone on elsewhere is left there. Safari gives a pressed button no focus: then nothing has
			// it.
			const stayed = document.activeElement === pressedOn.current || document.activeElement === document.body;
			if (pressed !== RUN_BOX && pressedOn.current !== undefined && stayed) goTo.current = command.id;
			takeStarted(command);
			// Where it can be seen, whatever was shown.
			setFilter((current) => (current === "events" ? "all" : current));
			setOpened((current) => new Set([...(current ?? startsOpen.current ?? []), command.id]));
			setSaid(`${command.command} has started`);
		},
		onStopped: (command) => {
			take([command]);
			// Follow may have seen the end first, without the last of what the command printed: that is still to be
			// read.
			setStops((current) => new Map(current).set(command.id, (current.get(command.id) ?? 0) + 1));
			if (command.mayBeRunning !== true) setSaid(`${command.command} has ended`);
		},
	};
	useEffect(
		() =>
			runs.watch({
				onStarted: (...started) => watcher.current?.onStarted(...started),
				onStopped: (stopped) => watcher.current?.onStopped(stopped),
			}),
		[runs],
	);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only as it opens.
	useEffect(() => {
		if (toRun) box.current?.focus();
	}, []);
	const home = homeFolder(sandbox.kind);
	const start = (line: CommandLine, pressed: string) => {
		pressedOn.current = document.activeElement;
		return runs.start(line, pressed, home);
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
	const canStop = source.stopCommand !== undefined && sandbox.state === "running";
	const canRun = source.runCommand !== undefined && sandbox.noCommands !== true;
	const takesCommands =
		(sandbox.state === "starting" || (sandbox.state === "running" && sandbox.unresponsive === undefined)) &&
		sandbox.hostUnreachable !== true;
	const recent = useMemo(() => recentLines(commands ?? NONE), [commands]);
	const runAgain = (command: SandboxCommand) => {
		// With its folder, as the Run box sends it, so that a run unanswered from there is known here as the same one.
		const line = { command: command.command, cwd: command.cwd ?? home };
		if (runs.canRepeat(command, home)) return void start(line, command.id);
		runs.fill(command, home);
		box.current?.focus();
	};
	// Not while it is being told: until its host answers, it is always so.
	const untold = canStop
		? (commands ?? []).filter(({ id, mayBeRunning }) => mayBeRunning === true && !stopping.has(id)).length
		: 0;
	const detailId = (id: string) => `${details}-${id}`;
	const rows: LogRowsProps = {
		entries,
		now,
		open,
		onToggle: toggle,
		detailId,
		stopOf: (command) =>
			canStop && !settled(command) ? (
				<StopCommand command={command} busy={stopping.has(command.id)} onStop={() => void runs.stop(command)} />
			) : null,
		detailOf: (command) => (
			<>
				<RanIn
					command={command}
					starting={starting}
					repeats={runs.canRepeat(command, home)}
					onRunAgain={canRun && takesCommands ? runAgain : undefined}
				/>
				<CommandOutput
					source={source.commandOutput}
					sandboxId={sandbox.id}
					command={command}
					live={followed.some(({ id }) => id === command.id)}
					stops={stops.get(command.id) ?? 0}
					onScreen={shown}
					onEnded={(ended) => {
						take([ended]);
						if (runs.startedHere(ended.id)) setSaid(endedText(ended));
					}}
				/>
			</>
		),
	};

	return (
		<div ref={list} className="flex min-w-0 flex-col gap-3 [overflow-anchor:none]">
			{canRun ? (
				<RunCommand
					runs={runs}
					field={box}
					run={(line) => start(line, RUN_BOX)}
					available={takesCommands}
					starting={sandbox.state === "starting"}
					busy={starting !== undefined}
					home={home}
					recent={recent}
					narrow={narrow}
				/>
			) : null}
			<UnansweredRuns
				unanswered={unanswered}
				starting={starting}
				available={takesCommands}
				onTryAgain={({ line, key }) => void start(line, key)}
				onDismiss={runs.letGo}
			/>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<SegmentedControl label="Show" options={FILTERS} value={filter} onChange={setFilter} />
				<Switch label="Follow" checked={following} onChange={setFollow} disabled={sandbox.state !== "running"} />
			</div>
			{failure === undefined ? null : (
				<ActionNotice notice={{ level: "error", text: failure }} onDismiss={runs.dismissFailure} />
			)}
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
				<LogPhoneRows {...rows} />
			) : (
				<LogTable {...rows} />
			)}
			{unread !== undefined || loading ? null : <ShowMore of={further} />}
		</div>
	);
}
