// Code-split page chunks for the compute console: each page loads on demand in its own bundle so opening Sandboxes
// pulls only the shell and the Sandboxes list. Preloaded on link hover, keyboard focus, touch start, and when the
// browser is idle after first paint, while keeping the current page on screen until the next one is ready.

import { trackSpeculativeLoad } from "../primitives/stale-build.ts";
import { type ComputePage, type ComputeRoute, parseComputePath } from "./compute-paths.ts";

export type ChunkModules = {
	readonly sandboxes: typeof import("./sandboxes/sandboxes-page.tsx");
	readonly sandbox: typeof import("./sandboxes/sandbox-page.tsx");
	readonly snapshots: typeof import("./snapshots/snapshots-page.tsx");
	readonly environments: typeof import("./environments/environments-page.tsx");
	readonly templates: typeof import("./templates/templates-page.tsx");
	readonly egress: typeof import("./egress/account-egress-page.tsx");
	readonly "sandbox-egress": typeof import("./egress/egress-page.tsx");
	readonly keys: typeof import("./api-keys-page.tsx");
	readonly webhooks: typeof import("./webhooks-page.tsx");
	readonly telemetry: typeof import("./telemetry-page.tsx");
	readonly organisation: typeof import("./organisation/organisation-page.tsx");
	readonly profile: typeof import("./profile-page.tsx");
	readonly billing: typeof import("./billing-page.tsx");
	readonly mounts: typeof import("./mounts-page.tsx");
	readonly disks: typeof import("./sticky-disks-page.tsx");
	readonly runners: typeof import("./runners/runners-page.tsx");
	readonly hosts: typeof import("./hosts/hosts-page.tsx");
	readonly install: typeof import("./install-page.tsx");
	readonly images: typeof import("./templates/images-page.tsx");
	readonly device: typeof import("./device-page.tsx");
	readonly "first-run": typeof import("./first-run.tsx");
	readonly "account-dialogs": typeof import("./console-account-dialogs.tsx");
};

export type ComputeChunkKey = keyof ChunkModules;

export type ChunkLoaders = { readonly [K in ComputeChunkKey]: () => Promise<ChunkModules[K]> };

const DEFAULT_LOADERS: ChunkLoaders = {
	sandboxes: () => import("./sandboxes/sandboxes-page.tsx"),
	sandbox: () => import("./sandboxes/sandbox-page.tsx"),
	snapshots: () => import("./snapshots/snapshots-page.tsx"),
	environments: () => import("./environments/environments-page.tsx"),
	templates: () => import("./templates/templates-page.tsx"),
	egress: () => import("./egress/account-egress-page.tsx"),
	"sandbox-egress": () => import("./egress/egress-page.tsx"),
	keys: () => import("./api-keys-page.tsx"),
	webhooks: () => import("./webhooks-page.tsx"),
	telemetry: () => import("./telemetry-page.tsx"),
	organisation: () => import("./organisation/organisation-page.tsx"),
	profile: () => import("./profile-page.tsx"),
	billing: () => import("./billing-page.tsx"),
	mounts: () => import("./mounts-page.tsx"),
	disks: () => import("./sticky-disks-page.tsx"),
	runners: () => import("./runners/runners-page.tsx"),
	hosts: () => import("./hosts/hosts-page.tsx"),
	install: () => import("./install-page.tsx"),
	images: () => import("./templates/images-page.tsx"),
	device: () => import("./device-page.tsx"),
	"first-run": () => import("./first-run.tsx"),
	"account-dialogs": () => import("./console-account-dialogs.tsx"),
};

/** Maps a resolved page and route to the chunk that renders it. */
export function chunkKeyForRoute(page: ComputePage, route: ComputeRoute): ComputeChunkKey {
	if (page === "sandboxes" && route.sandboxId !== undefined) return "sandbox";
	if (page === "egress" && route.sandboxId !== undefined) return "sandbox-egress";
	return page;
}

export interface ChunkRegistry {
	/** Synchronously returns a loaded chunk's exports, or undefined if not yet loaded. */
	get<K extends ComputeChunkKey>(key: K): ChunkModules[K] | undefined;
	/** Loads a chunk for a committed navigation and caches its exports; clears the in-flight entry on failure. */
	load<K extends ComputeChunkKey>(key: K): Promise<ChunkModules[K]>;
	/** Starts loading a chunk speculatively without reloading on failure or producing an unhandled rejection. */
	preload(key: ComputeChunkKey): Promise<void>;
}

/** Creates an isolated chunk cache around `loaders` (exported for tests). */
export function createChunkRegistry(loaders: ChunkLoaders = DEFAULT_LOADERS): ChunkRegistry {
	const loaded = new Map<ComputeChunkKey, unknown>();
	const pending = new Map<ComputeChunkKey, Promise<unknown>>();

	const fetchChunk = <K extends ComputeChunkKey>(key: K): Promise<ChunkModules[K]> => {
		const cached = loaded.get(key);
		if (cached !== undefined) return Promise.resolve(cached as ChunkModules[K]);
		const existing = pending.get(key);
		if (existing !== undefined) return existing as Promise<ChunkModules[K]>;
		const promise = loaders[key]().then(
			(mod) => {
				loaded.set(key, mod);
				pending.delete(key);
				return mod;
			},
			(error: unknown) => {
				pending.delete(key);
				throw error;
			},
		);
		pending.set(key, promise);
		return promise;
	};

	return {
		get: <K extends ComputeChunkKey>(key: K) => loaded.get(key) as ChunkModules[K] | undefined,
		load: <K extends ComputeChunkKey>(key: K) => {
			if (loaded.has(key)) return Promise.resolve(loaded.get(key) as ChunkModules[K]);
			return fetchChunk(key);
		},
		preload: (key) => {
			if (loaded.has(key)) return Promise.resolve();
			const inflight = pending.get(key);
			if (inflight !== undefined)
				return inflight.then(
					() => undefined,
					() => undefined,
				);
			return trackSpeculativeLoad(fetchChunk(key)).then(
				() => undefined,
				() => undefined,
			);
		},
	};
}

/** The console's shared chunk cache. */
export const computeChunks: ChunkRegistry = createChunkRegistry();

/** Preloads the page chunk for `pathname` under `base` (called at startup and on link hover, focus or touch). */
export function preloadComputePath(pathname: string, base = "/compute"): void {
	const route = parseComputePath(pathname, base) ?? { page: "sandboxes" as const };
	computeChunks.preload(chunkKeyForRoute(route.page, route));
}

type IdleCallbackHandle = number;
type WindowWithIdle = typeof globalThis & {
	requestIdleCallback?: (cb: () => void, options?: { timeout: number }) => IdleCallbackHandle;
	cancelIdleCallback?: (handle: IdleCallbackHandle) => void;
	requestAnimationFrame?: (cb: () => void) => number;
	cancelAnimationFrame?: (handle: number) => void;
};

/** Whether the browser has asked not to preload extra bytes in the background. */
export function isSaveDataEnabled(): boolean {
	const nav = globalThis.navigator as { connection?: { saveData?: boolean } } | undefined;
	return nav?.connection?.saveData === true;
}

/**
 * Preloads `keys` one by one when the browser is idle after first paint, so navigating to the main pages feels
 * instant without competing with the first page's own data fetches. Returns a cancel function.
 */
export function scheduleIdlePreload(
	keys: readonly ComputeChunkKey[],
	options: {
		readonly registry?: ChunkRegistry;
		/** Grace wait after first paint so idle prefetch never competes with the initial page's data fetches. */
		readonly startDelayMs?: number;
		/** Delay between sequential chunks when `requestIdleCallback` is unavailable. */
		readonly fallbackDelayMs?: number;
		/** Maximum wait before `requestIdleCallback` runs. */
		readonly idleTimeoutMs?: number;
	} = {},
): () => void {
	if (keys.length === 0 || isSaveDataEnabled()) return () => undefined;
	const registry = options.registry ?? computeChunks;
	const startDelayMs = options.startDelayMs ?? 1000;
	const fallbackDelayMs = options.fallbackDelayMs ?? 250;
	const idleTimeoutMs = options.idleTimeoutMs ?? 2000;
	const win = globalThis as WindowWithIdle;

	let cancelled = false;
	let rafId: number | undefined;
	let idleId: IdleCallbackHandle | undefined;
	let timerId: ReturnType<typeof setTimeout> | undefined;
	let index = 0;

	const scheduleNext = () => {
		if (cancelled) return;
		while (index < keys.length && registry.get(keys[index]!) !== undefined) index += 1;
		if (index >= keys.length) return;
		const key = keys[index]!;
		index += 1;
		const run = () => {
			if (cancelled) return;
			void registry.preload(key).finally(() => {
				if (!cancelled) scheduleNext();
			});
		};
		if (typeof win.requestIdleCallback === "function") {
			idleId = win.requestIdleCallback(run, { timeout: idleTimeoutMs });
		} else {
			timerId = setTimeout(run, fallbackDelayMs);
		}
	};

	// Wait one animation frame plus `startDelayMs` so idle prefetch starts only after first paint and initial API calls.
	const begin = () => {
		if (cancelled) return;
		if (startDelayMs <= 0) {
			scheduleNext();
			return;
		}
		timerId = setTimeout(scheduleNext, startDelayMs);
	};

	if (typeof win.requestAnimationFrame === "function") {
		rafId = win.requestAnimationFrame(begin);
	} else {
		begin();
	}

	return () => {
		cancelled = true;
		if (rafId !== undefined && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(rafId);
		if (idleId !== undefined && typeof win.cancelIdleCallback === "function") win.cancelIdleCallback(idleId);
		if (timerId !== undefined) clearTimeout(timerId);
	};
}
