// Code that loads on demand (a preview's body, a page) is a chunk named by a hash of the build that made it. A tab
// opened before a deploy still asks for its build's chunks, which the new build doesn't have; and behind Cloudflare
// Access an expired sign-in turns the request into a redirect to the sign-in page. Either way the import fails, with
// words that differ by browser: Safari's "'text/html' is not a valid JavaScript MIME type", Chrome's
// "Failed to fetch dynamically imported module", Firefox's "error loading dynamically imported module".
//
// Reloading the page fixes both: it loads the new build, or goes through sign-in. `reloadForNewBuild` does it once;
// if the page fails the same way straight after, it leaves the error on screen rather than reloading in a loop.
//
// Purely speculative preloads (hover, focus, touch, idle) must NEVER reload a healthy page and discard unsaved edits.
// `trackSpeculativeLoad` and `trackDemandedLoad` distinguish the two so `handleVitePreloadError` only reloads when a
// user-demanded load (or an uninstrumented import) fails.

/** Whether an error is a failed load of the page's own code, not a fault in that code. */
export function isChunkLoadError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	return CHUNK_LOAD_FAILURES.some((pattern) => pattern.test(message));
}

const CHUNK_LOAD_FAILURES: readonly RegExp[] = [
	/failed to fetch dynamically imported module/i,
	/error loading dynamically imported module/i,
	/importing a module script failed/i,
	/is not a valid javascript mime type/i,
	/unable to preload css/i,
	/failed to load module script/i,
];

/** Where the time of the last reload is kept, for this tab only. */
export const STALE_BUILD_RELOAD_KEY = "kantel.stale-build-reload";
/** A failure within this long of the last reload doesn't reload again. */
export const STALE_BUILD_RELOAD_WINDOW_MS = 60_000;

let activeSpeculativeLoads = 0;
let activeDemandedLoads = 0;

/** Marks a speculative preload (hover, focus, touch, idle) as in flight so its failure never triggers a page reload. */
export function trackSpeculativeLoad<T>(promise: Promise<T>): Promise<T> {
	activeSpeculativeLoads += 1;
	return promise.finally(() => {
		activeSpeculativeLoads = Math.max(0, activeSpeculativeLoads - 1);
	});
}

/** Marks a user-demanded load (committed navigation, opened dialog, boot) as in flight so stale-build reload applies. */
export function trackDemandedLoad<T>(promise: Promise<T>): Promise<T> {
	activeDemandedLoads += 1;
	return promise.finally(() => {
		activeDemandedLoads = Math.max(0, activeDemandedLoads - 1);
	});
}

/**
 * True when a `vite:preloadError` event should trigger `reloadForNewBuild` directly from the global listener.
 *
 * Suppresses global reload whenever any speculative background preload is in flight — even if an unrelated demanded
 * import is also pending — so a failing speculative chunk can never reload a healthy page or discard unsaved edits.
 * Demanded imports (including ones that joined an already-pending speculative preload) invoke `reloadForNewBuild`
 * from their own rejection handlers, tying recovery strictly to the specific import that actually failed.
 */
export function shouldReloadOnPreloadError(): boolean {
	return activeSpeculativeLoads === 0;
}

/** Handles Vite's `vite:preloadError` event: reloads only when a demanded (or uninstrumented) import failed. */
export function handleVitePreloadError(options?: ReloadForNewBuildOptions): boolean {
	if (!shouldReloadOnPreloadError()) return false;
	return reloadForNewBuild(options);
}

export interface ReloadForNewBuildOptions {
	readonly storage?: Pick<Storage, "getItem" | "setItem"> | undefined;
	readonly reload?: () => void;
	readonly now?: () => number;
}

/**
 * Reloads the page to pick up the current build (or sign in again), unless it did so within the last minute. Answers
 * whether it reloaded: when it didn't, the caller shows the error. Without session storage it never reloads, since
 * it couldn't tell a second failure from the first.
 */
export function reloadForNewBuild(options: ReloadForNewBuildOptions = {}): boolean {
	const storage = options.storage ?? sessionStorageOrUndefined();
	if (storage === undefined) return false;
	const now = (options.now ?? Date.now)();
	try {
		const last = Number(storage.getItem(STALE_BUILD_RELOAD_KEY) ?? "");
		if (Number.isFinite(last) && last > 0 && now - last < STALE_BUILD_RELOAD_WINDOW_MS) return false;
		storage.setItem(STALE_BUILD_RELOAD_KEY, String(now));
	} catch {
		return false;
	}
	(options.reload ?? (() => globalThis.location?.reload()))();
	return true;
}

function sessionStorageOrUndefined(): Pick<Storage, "getItem" | "setItem"> | undefined {
	try {
		return globalThis.sessionStorage ?? undefined;
	} catch {
		// A browser that refuses storage (private mode on some) throws on the property itself.
		return undefined;
	}
}
