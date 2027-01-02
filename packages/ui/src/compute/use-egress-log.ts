// An egress log as a page reads it: its newest part, the next each time someone asks for more, and while followed what
// has been logged since.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { keepRead, lastRead, useLoad } from "../primitives/load.ts";
import type { EgressLogEntry, EgressLogPage, EgressSource, ReadNewerEgress } from "./compute-model.ts";
import { ALL_EGRESS, type EgressLogFilters, sameEgressFilters } from "./egress/egress-filters.ts";
import { FOLLOWED_MAX, useFollow } from "./follow.ts";

/** How long after the last key a search is asked for. */
const TYPING_MS = 300;

/** Entries from several reads, newest first, each once. Of two at one time, the one read first stays first. */
export function joinedLog<T extends { readonly id: string; readonly at: number }>(...parts: readonly (readonly T[])[]) {
	return [...new Map(parts.flat().map((entry) => [entry.id, entry])).values()].sort((a, b) => b.at - a.at);
}

const NONE: readonly EgressLogEntry[] = [];

/**
 * What has been logged since `page` was read, while `on`. Following stops with the page it began from: a page read again
 * starts afresh.
 */
function useNewerEgress(
	page: { readonly newer?: ReadNewerEgress } | undefined,
	on: boolean,
	again: () => void,
): readonly EgressLogEntry[] {
	const [since, setSince] = useState<{
		readonly of: unknown;
		readonly items: readonly EgressLogEntry[];
	}>();
	// Kept in a ref so an empty Follow poll advances its cursor without redrawing the log.
	const next = useRef<{ readonly of: unknown; readonly read: ReadNewerEgress }>(undefined);
	const known = since !== undefined && since.of === page ? since : undefined;
	const reader = next.current !== undefined && next.current.of === page ? next.current.read : page?.newer;
	useFollow(
		on && reader !== undefined,
		{
			read: async (signal) =>
				(next.current !== undefined && next.current.of === page ? next.current.read : page?.newer)?.(signal),
			take: (read) => {
				next.current = { of: page, read: read.newer };
				if (read.items.length === 0) return;
				const items = joinedLog(read.items, known?.items ?? NONE);
				if (items.length > FOLLOWED_MAX) again();
				else setSince({ of: page, items });
			},
			again,
		},
		[page],
	);
	return known?.items ?? NONE;
}

export interface EgressLogRead {
	/** What has been read, newest first: with some that the filters now leave out, where Kantel wasn't asked again. */
	readonly entries?: readonly EgressLogEntry[];
	/** It is the whole log, whatever the filters. */
	readonly whole: boolean;
	/** Whether what the filters leave is still being read. */
	readonly pending: boolean;
	readonly error?: unknown;
	readonly reload: () => void;
	/** Reads further back; absent once all of it is read. */
	readonly more?: () => void;
	readonly reading: boolean;
	readonly failed?: unknown;
	/** Whether Kantel can say what is new, for Follow: until a read says it can't. */
	readonly followed: boolean;
	readonly unread: readonly string[];
}

/**
 * An account's log under `filters`. What an earlier read had shows at once, filtered here, while Kantel is asked: for a
 * search once the typing stops, and not at all where the page read has the whole log.
 */
export function useEgressLog(
	source: Pick<EgressSource, "log">,
	accountId: string,
	filters: EgressLogFilters,
	following: boolean,
): EgressLogRead {
	const { show, sandbox, search } = filters;
	const wanted = useMemo((): EgressLogFilters => ({ show, sandbox, search }), [show, sandbox, search]);
	const [asked, setAsked] = useState(wanted);
	const lastKey = asked.sandbox === "" ? `egress log ${accountId}` : `egress log ${accountId} ${asked.sandbox}`;
	// Which log each page read is of, and whether nothing was asked of it: as another is asked for, the last one's page is
	// still there for a render.
	const reads = useRef(new WeakMap<EgressLogPage, { readonly key: string; readonly all: boolean }>());
	const last = lastRead<EgressLogPage>(source, lastKey);
	if (last !== undefined) reads.current.set(last, { key: lastKey, all: true });
	const all = sameEgressFilters(asked, { ...ALL_EGRESS, sandbox: asked.sandbox });
	const { state, reload, pending } = useLoad(
		async (_show, signal) => {
			const page = await source.log(accountId, asked, signal);
			reads.current.set(page, { key: lastKey, all });
			return page;
		},
		[source, accountId, asked],
		{ last },
	);
	const its = state.status === "ready" ? reads.current.get(state.value) : undefined;
	const page = state.status === "ready" && its?.key === lastKey ? state.value : undefined;
	const keep = its?.all === true;
	const [older, setOlder] = useState<{ readonly of: unknown; readonly page: EgressLogPage }>();
	const [reading, setReading] = useState(false);
	const [failed, setFailed] = useState<{ readonly of: unknown; readonly error: unknown }>();
	// A sandbox's whole log covers show/search filters on that sandbox alone; switching sandbox still asks Kantel.
	const whole = page?.whole === true && (asked.sandbox === "" || asked.sandbox === wanted.sandbox);
	const changing = !sameEgressFilters(asked, wanted) && !whole;
	const typing = search !== asked.search;
	useEffect(() => {
		if (!changing) return;
		const timer = setTimeout(() => setAsked(wanted), typing ? TYPING_MS : 0);
		return () => clearTimeout(timer);
	}, [changing, typing, wanted]);

	const ready = !pending && !changing && (state.status !== "ready" || state.stale === undefined);
	const newer = useNewerEgress(page, following && ready, reload);
	const past = older !== undefined && older.of === page ? older.page : undefined;
	const read = useMemo(
		() => (page === undefined ? undefined : joinedLog(newer, page.items, past?.items ?? NONE)),
		[page, newer, past],
	);
	// What everyone who comes back sees first: only of this scope's log unfiltered, or its gaps would show as the log's.
	useEffect(() => {
		if (page !== undefined && read !== undefined && !pending && keep)
			keepRead(source, lastKey, { ...page, items: read });
	}, [source, lastKey, page, read, pending, keep]);

	const moreAbort = useRef<{ readonly of: unknown; readonly controller: AbortController } | undefined>(undefined);
	useEffect(() => {
		if (moreAbort.current !== undefined && moreAbort.current.of !== page) {
			moreAbort.current.controller.abort();
			moreAbort.current = undefined;
			setReading(false);
		}
		return () => {
			moreAbort.current?.controller.abort();
			moreAbort.current = undefined;
		};
	}, [page]);

	const next = (past ?? page)?.more;
	const more = useCallback(async () => {
		if (next === undefined) return;
		moreAbort.current?.controller.abort();
		const controller = new AbortController();
		const active = { of: page, controller };
		moreAbort.current = active;
		setReading(true);
		setFailed(undefined);
		try {
			const part = await next(controller.signal);
			if (controller.signal.aborted) return;
			setOlder({ of: page, page: { ...part, items: [...(past?.items ?? NONE), ...part.items] } });
		} catch (error) {
			if (controller.signal.aborted) return;
			setFailed({ of: page, error });
		} finally {
			if (moreAbort.current === active) {
				moreAbort.current = undefined;
				setReading(false);
			}
		}
	}, [next, page, past]);
	const settled = !pending && !changing && (state.status !== "ready" || page !== undefined);
	return {
		...(read === undefined ? {} : { entries: read }),
		whole,
		pending: !settled,
		...(state.status === "error" ? { error: state.error } : {}),
		reload,
		...(next === undefined || !settled ? {} : { more: () => void more() }),
		reading,
		...(failed === undefined || failed.of !== page ? {} : { failed: failed.error }),
		followed: page === undefined || page.newer !== undefined,
		unread: page?.unread ?? [],
	};
}
