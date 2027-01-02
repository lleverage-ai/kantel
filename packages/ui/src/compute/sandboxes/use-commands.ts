// A sandbox's commands as its Logs tab has them: read a page at a time as far back as someone looks, and brought up to
// date while Follow is on. Reads can be answered in any order, so how a command ended, once seen, is never undone by an
// older read that still has it running.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { afterOnScreen, usePageShown } from "../../primitives/page-shown.ts";
import type { SandboxCommand, SandboxesSource } from "../compute-model.ts";
import { FOLLOWED_MAX, useFollow } from "../follow.ts";
import { useHistory } from "../history.tsx";

/** How many commands are asked for by ID at once: the API takes 4,096 characters of IDs. */
const SETTLED_AT_ONCE = 50;
/** How long after one try to settle a lost sandbox's commands the next comes: doubled each time, up to the last. */
const SETTLE_MS = { first: 2_000, last: 60_000 };
/** Whether how it ended is as it will stay: not while it runs, nor while it was killed and may. */
export const settled = ({ state, mayBeRunning }: SandboxCommand): boolean =>
	state !== "running" && mayBeRunning !== true;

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
 * may have started in the same millisecond as the newest, so that time is asked for again, but for those of it that
 * have ended: with nothing new there is then nothing to send.
 *
 * `unread`: those of them run from here that no read has had yet. They say nothing of what else had started by then, so
 * the newest is the newest of the others. With none but those, all is asked for.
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
export function useCommands(
	source: Pick<SandboxesSource, "history">,
	sandboxId: string,
	following: boolean,
	lost: boolean,
) {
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
	// What was read since stays until the whole has been read again, however long that takes, and then goes but for
	// what came meanwhile, which may be newer.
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
