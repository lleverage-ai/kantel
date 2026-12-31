// Reading the hosts and their pools for the Hosts page, with what the page changed shown until a read has it.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLoad } from "../primitives/load.ts";
import { usePageShown } from "../primitives/page-shown.ts";
import type { HostsSource, Pool } from "./compute-model.ts";
import type { HostsRead } from "./console-access.ts";

/** How long after a read the page reads the hosts again while one is updating, and otherwise. */
const UPDATE_POLL_MS = 5000;
const REFRESH_MS = 60_000;

/** The values of the last read by ID, with those changed here put over them: null is one removed. */
function useChanges<T extends { readonly id: string }>(listed: readonly T[] | undefined) {
	const [local, setLocal] = useState<ReadonlyMap<string, T | null>>(new Map());
	// Once a read has what this page changed, the page forgets its own copy.
	useEffect(() => {
		if (listed === undefined) return;
		setLocal((current) => (current.size === 0 ? current : new Map()));
	}, [listed]);
	const values = useMemo(() => {
		if (listed === undefined) return undefined;
		const byId = new Map(listed.map((value) => [value.id, value]));
		for (const [id, value] of local) {
			if (value === null) byId.delete(id);
			else byId.set(id, value);
		}
		return [...byId.values()];
	}, [listed, local]);
	// Last in the map, so the one changed last wins.
	const change = useCallback((id: string, value: T | null) => {
		setLocal((current) => {
			const next = new Map(current);
			next.delete(id);
			return next.set(id, value);
		});
	}, []);
	return { values, local, change };
}

/**
 * The hosts by name, read again while the page is open unless `poll` is off, and the pools with them (`reloadPools`), so
 * a pool made or a host moved elsewhere shows in its place.
 */
export function useHosts({ state, reload: reloadHosts, pending }: HostsRead, reloadPools: () => void, poll: boolean) {
	const reload = useCallback(() => {
		reloadHosts();
		reloadPools();
	}, [reloadHosts, reloadPools]);
	const listed = state.status === "ready" ? state.value : undefined;
	// Hosts changed here, ahead of the next read: a drain shows at once.
	const { values, change } = useChanges(listed);
	const hosts = useMemo(() => values?.toSorted((a, b) => a.name.localeCompare(b.name)), [values]);

	// Read again a while after each read settles: every few seconds while a host is updating, so it shows its new version
	// once it's back, or has its sandboxes moving off, so its row's count moves on, and otherwise every minute, so a host
	// that falls out of date (or a release the control plane read after this page's first read) shows without a reload.
	// Never while a read is under way, so a slow one isn't dropped, nor while the page is off screen: it is read as it is
	// shown again, where it would have been since.
	const awaiting = hosts?.some((host) => host.updating !== undefined || host.evacuation?.state === "running") ?? false;
	const shown = usePageShown();
	const readAt = useRef(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `state` is that there was another read.
	useEffect(() => {
		readAt.current = Date.now();
	}, [state]);
	useEffect(() => {
		if (!poll || !shown || pending || state.status !== "ready") return;
		const due = readAt.current + (awaiting ? UPDATE_POLL_MS : REFRESH_MS);
		const timer = setTimeout(reload, Math.max(0, due - Date.now()));
		return () => clearTimeout(timer);
	}, [awaiting, poll, shown, pending, reload, state]);

	return { hosts, failed: state.status === "error" ? state : undefined, reload, change };
}

/** The pools, where the source has them, read as the page opens, with the hosts from then on, and after each change here. */
export function usePools(source: HostsSource) {
	const { state, reload } = useLoad(
		() => (source.pools === undefined ? Promise.resolve(undefined) : source.pools.list()),
		[source],
	);
	// The last pools read: a later read that fails keeps them, so a pool chosen in Add host never quietly goes.
	const [lastPools, setLastPools] = useState<readonly Pool[]>();
	useEffect(() => {
		if (state.status === "ready") setLastPools(state.value);
	}, [state]);
	const listedPools = state.status === "ready" ? state.value : lastPools;
	const { values, local, change } = useChanges(listedPools);
	const pools = useMemo(() => {
		// One default: the pool last made the default here ends the one before.
		const chosen = [...local.values()].findLast((pool) => pool?.default === true);
		return values?.map((pool) =>
			chosen !== undefined && chosen !== null && pool.id !== chosen.id && pool.default
				? { ...pool, default: false }
				: pool,
		);
	}, [values, local]);
	return {
		pools,
		loading: source.pools !== undefined && state.status === "loading",
		/** The source has pools, but none could be read: the hosts are listed ungrouped, and Add host says so. */
		failed: source.pools !== undefined && state.status === "error" && listedPools === undefined ? state : undefined,
		reload,
		change: (id: string, pool: Pool | null) => {
			change(id, pool);
			reload();
		},
	};
}
