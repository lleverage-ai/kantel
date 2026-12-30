// A history read as far as someone looks: its newest part when it opens, and the next each time they ask for more. For a
// sandbox's commands and snapshots, and a webhook's deliveries, which grow for as long as they are kept.

import { type DependencyList, useState } from "react";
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
export function useHistory<T extends { readonly id: string }>(
	load: () => Promise<HistoryPage<T>>,
	deps: DependencyList,
): HistoryRead<T> {
	const { state, reload, pending } = useLoad(load, deps);
	const [read, setRead] = useState<HistoryPage<T>>();
	const [reading, setReading] = useState(false);
	const [failed, setFailed] = useState<unknown>();
	if (state.status !== "ready") return { state, reload, pending, reading };
	const { items, more } = joinHistory(state.value, read);
	const next =
		more === undefined
			? undefined
			: async () => {
					setReading(true);
					setFailed(undefined);
					try {
						const part = await more();
						setRead({ ...part, items: [...items, ...part.items] });
					} catch (error) {
						setFailed(error);
					} finally {
						setReading(false);
					}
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
