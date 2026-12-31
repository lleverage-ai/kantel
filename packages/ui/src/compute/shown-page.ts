// Code-split page loading: each page loads on demand, and the previous page stays on screen while the next one loads,
// so navigating never flashes a spinner or shifts the layout.

import { useEffect, useRef, useState } from "react";
import { isChunkLoadError, reloadForNewBuild } from "../primitives/stale-build.ts";
import type { ComputeAccount } from "./compute-model.ts";
import type { ComputePage, ComputeRoute } from "./compute-paths.ts";
import type { ConsoleAccess } from "./console-access.ts";
import {
	type ChunkModules,
	type ComputeChunkKey,
	chunkKeyForRoute,
	computeChunks,
	scheduleIdlePreload,
} from "./page-chunks.ts";

/** The chunk `key` names, once it has loaded, or why it couldn't be. No key loads nothing. */
export function useChunk<K extends ComputeChunkKey>(key: K | undefined) {
	// Moves on when the chunk has loaded, to show it, and to try again.
	const [turn, setTurn] = useState(0);
	const next = () => setTurn((turn) => turn + 1);
	const [failure, setFailure] = useState<{ readonly key: ComputeChunkKey; readonly error: unknown }>();
	const mod = key === undefined ? undefined : computeChunks.get(key);
	// biome-ignore lint/correctness/useExhaustiveDependencies: turn re-runs chunk loading on a manual retry.
	useEffect(() => {
		// Of an earlier load, of this chunk or another: asked for again, it is loaded again before it is said to have failed.
		setFailure(undefined);
		if (key === undefined || computeChunks.get(key) !== undefined) return;
		let live = true;
		void computeChunks.load(key).then(
			() => {
				if (live) next();
			},
			(error: unknown) => {
				if (isChunkLoadError(error)) reloadForNewBuild();
				if (live) setFailure({ key, error });
			},
		);
		return () => {
			live = false;
		};
	}, [key, turn]);
	return {
		mod,
		error: failure !== undefined && failure.key === key && mod === undefined ? failure.error : undefined,
		retry: next,
	};
}

/** A page with all it was shown with, which it keeps while the next one's chunk loads. */
export interface ShownPage {
	readonly key: ComputeChunkKey;
	readonly page: ComputePage;
	readonly route: ComputeRoute;
	readonly search: string;
	/** Its address, which a failure to draw it goes with. */
	readonly at: string;
	readonly mod: ChunkModules[ComputeChunkKey];
	/** The account it was shown in: one switched away from on the way out is still that page's. */
	readonly account: ComputeAccount | undefined;
}

/** The page on screen for the one asked for: that one once its chunk is loaded, and until then the last one shown. */
export function useShownPage(asked: Omit<ShownPage, "key" | "mod">) {
	const key = chunkKeyForRoute(asked.page, asked.route);
	const { mod, error, retry } = useChunk(key);
	const last = useRef<ShownPage>(undefined);
	if (mod !== undefined) last.current = { ...asked, key, mod };
	const shown = error === undefined ? last.current : undefined;
	return {
		/** The chunk of the page asked for. */
		key,
		shown,
		/** The page asked for is the one on screen. */
		ready: mod !== undefined,
		/** Why the page's chunk couldn't be loaded. */
		error,
		retry,
	};
}

/** Once the first page is ready, quietly preloads the main pages when the browser is idle so clicking them is instant. */
export function usePreloadMainPages(ready: boolean, open: ComputeChunkKey, access: ConsoleAccess): void {
	const { templates } = access;
	const hosts = access.hosts && !access.ownHosts;
	useEffect(() => {
		if (!ready) return;
		const mainKeys: ComputeChunkKey[] = [
			"sandboxes",
			"snapshots",
			"environments",
			"egress",
			"organisation",
			"account-dialogs",
			...(templates ? (["templates"] as const) : []),
			...(hosts ? (["hosts"] as const) : []),
		];
		return scheduleIdlePreload(mainKeys.filter((key) => key !== open));
	}, [ready, templates, hosts, open]);
}
