// A history read as far as someone looks: its newest part when it opens, and the next each time they ask for more. For a
// sandbox's commands and snapshots, and a webhook's deliveries, which grow for as long as they are kept, and for a folder.

import { type DependencyList, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { type Loaded, useLoad } from "../primitives/load.ts";
import type { HistoryPage } from "./compute-model.ts";
import { messageOf } from "./parts.tsx";

/** What a list read in parts holds: each known by its ID, or a file or folder by its path. */
type Listed = { readonly id: string } | { readonly path: string };
const keyOf = (item: Listed): string => ("id" in item ? item.id : item.path);

/**
 * `newest` read again, with what had been `read` past it. Nothing in common means another history, or more new entries
 * than a page holds: it starts over. An entry gone from `newest`'s span was deleted.
 */
export function joinHistory<T extends Listed>(
	newest: HistoryPage<T>,
	read: HistoryPage<T> | undefined,
): HistoryPage<T> {
	const ids = new Set(newest.items.map(keyOf));
	const last = read?.items.findLastIndex((item) => ids.has(keyOf(item))) ?? -1;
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

/** `useLoad` for a history. What was read past its newest part goes when `deps` change: it's another history's. */
export function useHistory<T extends Listed>(
	load: () => Promise<HistoryPage<T>>,
	deps: DependencyList,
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
	const joined = useMemo(() => (state.status === "ready" ? joinHistory(state.value, read) : undefined), [state, read]);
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
