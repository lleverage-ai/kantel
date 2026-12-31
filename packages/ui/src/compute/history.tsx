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
	/** Reads the next part; absent once all of it is read. */
	readonly more?: () => void;
	/** Whether the next part is on its way. */
	readonly reading: boolean;
	/** Why the next part couldn't be read; `more` tries again. */
	readonly failed?: unknown;
}

/** `useLoad` for a history. */
export const useHistory = <T extends { readonly id: string }>(
	load: () => Promise<HistoryPage<T>>,
	deps: DependencyList,
): HistoryRead<T> => useParts(load, deps, joinHistory);

const joinFolder = <T,>(first: HistoryPage<T>, read: HistoryPage<T> | undefined): HistoryPage<T> => read ?? first;

/**
 * `useLoad` for a folder: every entry of every part, in the order they were read. One can come twice, where files were
 * made between two reads, with new ones before it: none is dropped, and the later of the two is the newer.
 */
export const useFolder = <T,>(load: () => Promise<HistoryPage<T>>, deps: DependencyList): HistoryRead<T> =>
	useParts(load, deps, joinFolder);

/**
 * `join` puts the first part and what was read since together, `read` having begun as the first part. It goes when
 * `deps` change: it's another list's.
 */
function useParts<T>(
	load: () => Promise<HistoryPage<T>>,
	deps: DependencyList,
	join: (first: HistoryPage<T>, read: HistoryPage<T> | undefined) => HistoryPage<T>,
): HistoryRead<T> {
	const { state, reload, pending } = useLoad(load, deps);
	const [read, setRead] = useState<HistoryPage<T>>();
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
	const joined = useMemo(() => (state.status === "ready" ? join(state.value, read) : undefined), [state, read, join]);
	if (state.status !== "ready") return { state, reload, pending, reading };
	const { items, more } = joined ?? state.value;
	const next =
		more === undefined
			? undefined
			: async () => {
					const asked = shown.current;
					setReading(true);
					setFailed(undefined);
					try {
						const part = await more();
						if (shown.current !== asked) return;
						setRead({ ...part, items: [...items, ...part.items] });
					} catch (error) {
						if (shown.current !== asked) return;
						setFailed(error);
					}
					setReading(false);
				};
	return {
		state: { status: "ready", value: items },
		reload,
		pending,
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
