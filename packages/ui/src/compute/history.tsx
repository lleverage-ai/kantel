// A history read as far as someone looks: its newest part when it opens, and the next each time they ask for more. For a
// sandbox's commands and snapshots, and a webhook's deliveries, which grow for as long as they are kept, and for a folder.

import { type DependencyList, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { type Loaded, useLoad } from "../primitives/load.ts";
import type { HistoryPage } from "./compute-model.ts";
import { messageOf } from "./parts.tsx";

/**
 * `newest` read again, with what had been `read` past it. Nothing in common means another history, or more new entries
 * than a page holds: it starts over. An entry gone from `newest`'s span was deleted.
 */
export function joinHistory<T extends { readonly id: string }>(
	newest: HistoryPage<T>,
	read: HistoryPage<T> | undefined,
): HistoryPage<T> {
	const ids = new Set(newest.items.map((item) => item.id));
	const last = read?.items.findLastIndex((item) => ids.has(item.id)) ?? -1;
	if (read === undefined || last < 0) return newest;
	return { ...read, items: [...newest.items, ...read.items.slice(last + 1)] };
}

export interface HistoryRead<T> {
	readonly state: Loaded<readonly T[]>;
	readonly reload: () => void;
	readonly pending: boolean;
	/** The last read of its newest part, whether it worked or not: another after each, for a timer to run from. */
	readonly lastRead: unknown;
	/** Reads the next part; absent once all of it is read. */
	readonly more?: () => void;
	/** Whether the next part is on its way. */
	readonly reading: boolean;
	/** Why the next part couldn't be read; `more` tries again. */
	readonly failed?: unknown;
}

/** What was read past a list's first part, with that part's entries before it, and the part it goes on from. */
interface ReadOn<T> {
	readonly from: HistoryPage<T>;
	readonly page: HistoryPage<T>;
}

const joinRead = <T extends { readonly id: string }>(first: HistoryPage<T>, read: ReadOn<T> | undefined) =>
	joinHistory(first, read?.page);

/** `useLoad` for a history: read again, only its newest part is, and what was read past it stays. */
export const useHistory = <T extends { readonly id: string }>(
	load: () => Promise<HistoryPage<T>>,
	deps: DependencyList,
): HistoryRead<T> => useParts(load, deps, joinRead);

/** A folder read again has every part shown in what it read, so what went on from an older read goes. */
const joinFolder = <T,>(first: HistoryPage<T>, read: ReadOn<T> | undefined): HistoryPage<T> =>
	read?.from === first ? read.page : first;

/**
 * `useLoad` for a folder: every entry of every part, in the order they were read. One can come twice, where files were
 * made between two reads, with new ones before it: none is dropped, and the later of the two is the newer. Read again,
 * as many parts are as were shown or asked for, and take the place of them all at once.
 *
 * `begins` is called as each read does, and what it answers once that read has every part: never for one that failed, or
 * that a newer one replaced.
 */
export const useFolder = <T,>(
	load: () => Promise<HistoryPage<T>>,
	deps: DependencyList,
	begins?: () => () => void,
): HistoryRead<T> =>
	useParts(
		async (parts, signal) => {
			const whole = begins?.();
			let { items, more } = await load();
			let read = 1;
			for (; more !== undefined && read < parts.current && !signal.aborted; read++) {
				const next = await more();
				items = [...items, ...next.items];
				more = next.more;
			}
			if (!signal.aborted) {
				parts.current = read;
				whole?.();
			}
			return { items, ...(more === undefined ? {} : { more }) };
		},
		deps,
		joinFolder,
		{ whole: true },
	);

/**
 * `join` puts the first part and what was read since together. That goes when `deps` change: it's another list's.
 * `load` is told how many parts are shown or on their way; `whole`: it reads them all.
 */
function useParts<T>(
	load: (parts: { current: number }, signal: AbortSignal) => Promise<HistoryPage<T>>,
	deps: DependencyList,
	join: (first: HistoryPage<T>, read: ReadOn<T> | undefined) => HistoryPage<T>,
	{ whole = false }: { readonly whole?: boolean } = {},
): HistoryRead<T> {
	const parts = useRef(1);
	// Before `useLoad`'s own effect, which reads the other list.
	useEffect(() => {
		parts.current = 1;
	}, [...deps]);
	const { state, reload, pending } = useLoad<HistoryPage<T>>((_, signal) => load(parts, signal), deps);
	const [read, setRead] = useState<ReadOn<T>>();
	const [reading, setReading] = useState(false);
	const [failed, setFailed] = useState<unknown>();
	const shown = useRef(0);
	useEffect(() => {
		setRead(undefined);
		setReading(false);
		setFailed(undefined);
		return () => {
			shown.current += 1;
		};
	}, [...deps]);
	const first = state.status === "ready" ? state.value : undefined;
	const latest = useRef(first);
	latest.current = first;
	const joined = useMemo(() => (first === undefined ? undefined : join(first, read)), [first, read, join]);
	if (state.status !== "ready") return { state, reload, pending, lastRead: state, reading };
	const { items, more } = joined ?? state.value;
	const next =
		more === undefined
			? undefined
			: async () => {
					const asked = shown.current;
					parts.current += 1;
					setReading(true);
					setFailed(undefined);
					try {
						const part = await more();
						if (shown.current !== asked) return;
						setRead({ from: state.value, page: { ...part, items: [...items, ...part.items] } });
					} catch (error) {
						if (shown.current !== asked) return;
						// A whole read since has that part, or its own reason.
						if (!whole || latest.current === first) {
							parts.current -= 1;
							setFailed(error);
						}
					}
					setReading(false);
				};
	return {
		state: { ...state, value: items },
		reload,
		pending,
		lastRead: state,
		reading,
		...(next === undefined ? {} : { more: () => void next() }),
		...(failed === undefined ? {} : { failed }),
	};
}

/** Under a history that goes on: Show more, and why when it couldn't. Nothing once all of it shows. */
export function ShowMore({ of }: { of: Pick<HistoryRead<unknown>, "more" | "reading" | "failed"> }) {
	if (of.more === undefined) return null;
	return (
		<div className="flex flex-wrap items-center gap-3">
			<Button size="sm" busy={of.reading} onClick={of.more}>
				Show more
			</Button>
			{of.failed === undefined ? null : (
				<span role="alert" className="text-sm text-status-error">
					{messageOf(of.failed, "Kantel couldn't read more.")}
				</span>
			)}
		</div>
	);
}
