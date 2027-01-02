// Reading an account's sandboxes for the Sandboxes page, with what the page changed shown until a read has it, and what
// changed elsewhere read again as it does.

import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLoad } from "../../primitives/load.ts";
import {
	FOLLOWED_LIST_POLL_MS,
	type Sandbox,
	type SandboxesSource,
	sandboxesPollMs,
	sandboxMoving,
} from "../compute-model.ts";
import { keepSame } from "../list-groups.ts";
import {
	keepSandboxes,
	ListKeeper,
	type LocalChange,
	lastSandboxes,
	localLeft,
	useFollowSandboxes,
	useReadOnTimer,
} from "../live-sandboxes.ts";
import { ChangeCounter, changeTaken } from "./sandbox-selection.ts";

const NO_SANDBOXES: readonly Sandbox[] = [];

/** The list as it was last read, starting from the last visit's, with its reads numbered as each begins. */
function useListRead(source: SandboxesSource, accountId: string) {
	const [last] = useState(() => lastSandboxes(source, accountId));
	// The list's reads, counted as each begins, and which one each answer came from.
	const reads = useRef({ begun: 0, of: new WeakMap<readonly Sandbox[], number>() }).current;
	const { state, reload, pending } = useLoad<readonly Sandbox[]>(
		async (show, signal) => {
			reads.begun += 1;
			const read = reads.begun;
			const answered = (boxes: readonly Sandbox[]) => {
				reads.of.set(boxes, read);
				return boxes;
			};
			let firstShown = false;
			return answered(
				await source.list(
					accountId,
					(soFar) => {
						const next = answered(soFar);
						// Show the first page urgently so rows appear at once; later pages yield to keep fetching and typing responsive.
						if (!firstShown) {
							firstShown = true;
							show(next);
						} else {
							startTransition(() => show(next));
						}
					},
					signal,
				),
			);
		},
		[source, accountId],
		{ last: last?.sandboxes },
	);
	const listed = state.status === "ready" ? state.value : undefined;
	// More is on its way: of this read, or of the last visit's, which was left before its end.
	const partial =
		state.status === "ready" && (state.partial === true || (last?.partial === true && listed === last.sandboxes));
	return { state, listed, partial, reload, pending, reads };
}

/**
 * What keeps the list up with its account through `show`. What this page changed shows at once; a bulk stop's answer
 * passes what it asked, so it doesn't undo a change (a delete) that came after it.
 */
function listKeeping(
	source: SandboxesSource,
	readList: () => void,
	changes: ChangeCounter,
	show: (id: string, box: Sandbox | null) => void,
	listSize: () => number,
) {
	const change = (box: Sandbox | null, id: string, asked?: number) => {
		const taken = changeTaken(changes, id, asked);
		if (taken.show) show(id, box);
		if (taken.reload) keeper.changed();
	};
	const keeper = new ListKeeper({
		readList,
		read: async (id) => {
			const asked = changes.ask(id);
			const box = await source.get(id);
			change(box.deleted === true ? null : box, id, asked);
		},
		gone: (id) => change(null, id),
		listSize,
	});
	return { keeper, change, asked: (id: string) => changes.ask(id) };
}

/**
 * Whether `listed` is already newest-first with no repeated IDs: the common shape of pages from Kantel's API, which
 * needs neither a map nor a full sort.
 */
function isOrderedUnique(listed: readonly Sandbox[]): boolean {
	if (listed.length <= 1) return true;
	const seen = new Set<string>();
	let prev = Number.POSITIVE_INFINITY;
	for (const box of listed) {
		if (!(box.createdAt <= prev) || seen.has(box.id)) return false;
		seen.add(box.id);
		prev = box.createdAt;
	}
	return true;
}

/**
 * Merges `local` changes over `listed`, newest first, keeping each unchanged sandbox as the same object as in `last`
 * so only rows that changed are drawn again. Skips the map, full sort and equality walk when `listed` is already
 * ordered and unique, nothing is local, and `last` is an identical-reference prefix (as later pages of one read are).
 */
export function mergeSandboxes(
	listed: readonly Sandbox[],
	local: ReadonlyMap<string, LocalChange>,
	last: readonly Sandbox[],
): readonly Sandbox[] {
	if (local.size === 0 && isOrderedUnique(listed)) {
		if (last.length === 0) return listed;
		if (last.length <= listed.length && last.every((box, at) => box === listed[at])) {
			return last.length === listed.length ? last : listed;
		}
		return keepSame(last, listed);
	}
	const byId = new Map(listed.map((box) => [box.id, box]));
	for (const [id, { box }] of local) {
		if (box === null) byId.delete(id);
		else byId.set(id, box);
	}
	return keepSame(
		last,
		[...byId.values()].sort((a, b) => b.createdAt - a.createdAt),
	);
}

/**
 * The account's sandboxes, newest first, each the same object until something of it changes, so only its row is drawn
 * again. `pollMs`: how often they are read again while one is starting or stopping. `fixed`: the time doesn't move (a
 * story).
 */
export function useSandboxes(
	source: SandboxesSource,
	accountId: string,
	{ pollMs, fixed }: { readonly pollMs: number; readonly fixed: boolean },
) {
	const { state, listed, partial, reload, pending, reads } = useListRead(source, accountId);
	// Sandboxes made or changed here, ahead of the next read: a new one shows the moment New is pressed.
	const [local, setLocal] = useState<ReadonlyMap<string, LocalChange>>(new Map());
	const drawn = useRef(NO_SANDBOXES);
	const sandboxes = useMemo(() => {
		if (listed === undefined) return undefined;
		drawn.current = mergeSandboxes(listed, local, drawn.current);
		return drawn.current;
	}, [listed, local]);
	useEffect(() => {
		if (sandboxes !== undefined) keepSandboxes(source, accountId, { sandboxes, partial });
	}, [source, accountId, sandboxes, partial]);

	// Read again on a timer, the backstop to the live feed. Then forget what this page changed: the list has it now.
	useReadOnTimer(source, accountId, reload, {
		wait: sandboxes === undefined || pending ? undefined : sandboxesPollMs(sandboxes, pollMs, fixed),
		followedWait: FOLLOWED_LIST_POLL_MS,
		read: listed,
		answered: [...local.values()].some(({ box }) => box !== null && sandboxMoving(box.state)),
	});
	useEffect(() => {
		if (listed === undefined) return;
		setLocal((current) => localLeft(current, listed, partial, reads.of.get(listed) ?? 0));
	}, [listed, partial, reads]);

	const show = useCallback(
		(id: string, box: Sandbox | null) => setLocal((current) => new Map(current).set(id, { box, read: reads.begun })),
		[reads],
	);
	const changes = useRef(new ChangeCounter()).current;
	const { keeper, change, asked } = useMemo(
		() => listKeeping(source, reload, changes, show, () => drawn.current.length),
		[source, reload, changes, show],
	);
	// One that changed elsewhere (the CLI, the API, an auto-stop, its host going or coming back) is read again by itself,
	// and several with the list: after the read under way, which they never start again.
	useFollowSandboxes(source, accountId, (changed) => keeper.changed(changed));
	// biome-ignore lint/correctness/useExhaustiveDependencies: a read that ends before `pending` is drawn changes only `state`.
	useEffect(() => {
		keeper.reading(pending);
		// Left, or about to say again.
		return () => keeper.reading(true);
	}, [keeper, pending, state]);
	// A new sandbox in its placeholder's place.
	const replace = useCallback(
		(placeholder: string, box: Sandbox) =>
			setLocal((current) => {
				const next = new Map(current);
				next.delete(placeholder);
				return next.set(box.id, { box, read: reads.begun });
			}),
		[reads],
	);
	return {
		sandboxes,
		listed,
		partial,
		pending,
		failed: state.status === "error" ? state : undefined,
		reload,
		/** Shows a sandbox as an answer has it (null: deleted), unless it changed since `asked` read it. */
		change,
		asked,
		replace,
	};
}

export type SandboxesRead = ReturnType<typeof useSandboxes>;
