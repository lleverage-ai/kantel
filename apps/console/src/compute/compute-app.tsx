import type { ThemePreference } from "@kantel/contracts";
import {
	Button,
	ComputeConsole,
	type ComputeSource,
	GITHUB_RETURN_PARAMS,
	type GithubReturn,
	githubReturnOf,
	type HostingMode,
	isChunkLoadError,
	LIST_PARAMS,
	Notice,
	reloadForNewBuild,
} from "@kantel/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { navigate, searchWithout, useHash, usePathname, useSearch } from "../app/router.ts";
import { NARROW_QUERY, useMedia } from "../app/use-media.ts";
import type { ComputeApiOptions } from "./api-source.ts";
import { createJoinLink } from "./join-link.ts";
import { HOSTING_KEY, safeSession, tabQueryOf } from "./tab-query.ts";

// The console: the compute plane's pages at the root of the app (`/sandboxes`, `/hosts` and the rest; `/` is
// Sandboxes).
//
// Where its data comes from: the gateway's compute API (api-source.ts), which a self-hosted install serves. Sample data
// from `@kantel/ui` is used only when explicitly asked for (`?source=recorded`, `?hosting=hosted`, `?data=sample`,
// `?data=empty`) or when the gateway answers 404 (no compute API served). Any other failure (5xx, network error, 401,
// 403, or a failed chunk load) never falls back to sample data: 401 triggers sign-in, 403 shows the refusal, and
// transient failures show an error with Try again while retrying automatically with exponential backoff.
//
// Which Kantel it shows: self-hosted by default, or the hosted service's demo (plans and billing, a cost column) with
// `?hosting=hosted`, kept for the tab; `?hosting=self-hosted` goes back. `VITE_KANTEL_HOSTING` sets a build's default.

/** Where the compute console lives in the app: its root. */
export const COMPUTE_BASE = "";

/** Where it lived while the session console had the root. */
const LEGACY_BASE = "/compute";

/** The page an old `/compute/...` path is now, or undefined for any other path. */
export function legacyComputePath(pathname: string): string | undefined {
	if (pathname !== LEGACY_BASE && !pathname.startsWith(`${LEGACY_BASE}/`)) return undefined;
	return pathname.slice(LEGACY_BASE.length) || "/";
}

/** An invite email's link's code, waiting for Join through a sign-in (join-link.ts). */
export const joinLink = createJoinLink(() => sessionStorage);

/** Automatic retry delays (ms) after a transient compute API failure: exponential backoff capped at 30 seconds. */
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;

export function retryDelayMs(attempt: number): number {
	const index = Math.min(Math.max(0, attempt), RETRY_DELAYS_MS.length - 1);
	return RETRY_DELAYS_MS[index] ?? 30_000;
}

export function hostingMode(search: string = location.search): HostingMode {
	const asked = new URLSearchParams(search).get("hosting");
	try {
		if (asked === "hosted" || asked === "self-hosted") sessionStorage.setItem(HOSTING_KEY, asked);
		const kept = sessionStorage.getItem(HOSTING_KEY);
		if (kept === "hosted" || kept === "self-hosted") return kept;
	} catch {
		if (asked === "hosted" || asked === "self-hosted") return asked;
	}
	return import.meta.env.VITE_KANTEL_HOSTING === "hosted" ? "hosted" : "self-hosted";
}

/** True when this tab explicitly asked for `@kantel/ui`'s sample data rather than the live compute API. */
export function wantsSampleData(hosting: HostingMode, search: string = location.search): boolean {
	if (hosting === "hosted") return true;
	const data = new URLSearchParams(search).get("data");
	return data === "sample" || data === "empty";
}

/**
 * Goes to a page of the compute console. The app's `navigate` keeps the query, which carries `?hosting`; `?new` (open
 * New sandbox) and `?add` (open Add a host) are for the one page they were given to, so they are dropped first. A file
 * browser's place (`?path`, `?file`, `?snapshot`) isn't kept either, nor a list's filters, though Back still finds
 * them where they were.
 */
function go(path: string, { replace = false }: { readonly replace?: boolean } = {}): void {
	const search = new URLSearchParams(location.search);
	if (!path.includes("?") && (search.has("new") || search.has("add"))) {
		history.replaceState(null, "", `${location.pathname}${searchWithout(location.search, ["new", "add"])}`);
	}
	navigate(path, { replace, drop: ["path", "file", "snapshot", ...LIST_PARAMS] });
}

/**
 * `source` with the person signed in as its viewer and their personal account named after them. The sample data would
 * otherwise greet them as someone else, and the compute API names a person by their user ID, as it has no profile.
 */
function namedFor(
	source: ComputeSource,
	person: { readonly name?: string; readonly email?: string } | undefined,
): ComputeSource {
	if (person?.name === undefined) return source;
	const { name } = person;
	const initialViewer =
		source.accounts.initialViewer === undefined
			? undefined
			: {
					...source.accounts.initialViewer,
					name,
					...(person.email === undefined ? {} : { email: person.email }),
				};
	const initialAccounts =
		source.accounts.initialAccounts === undefined
			? undefined
			: source.accounts.initialAccounts.map((account) =>
					account.kind === "personal" ? { ...account, name } : account,
				);
	const accounts: ComputeSource["accounts"] = {
		...source.accounts,
		...(initialViewer === undefined ? {} : { initialViewer }),
		...(initialAccounts === undefined ? {} : { initialAccounts }),
		viewer: async () => ({
			...(await source.accounts.viewer()),
			name,
			...(person.email === undefined ? {} : { email: person.email }),
		}),
		list: async () =>
			(await source.accounts.list()).map((account) => (account.kind === "personal" ? { ...account, name } : account)),
		// Their own row in an organisation's members too.
		members: async (accountId) => {
			const [viewer, members] = await Promise.all([source.accounts.viewer(), source.accounts.members(accountId)]);
			return members.map((member) =>
				member.id === viewer.id
					? { ...member, name, ...(member.email === "" && person.email !== undefined ? { email: person.email } : {}) }
					: member,
			);
		},
	};
	// Not a spread, which would fix the live source's `domain` at what it is now: it learns the domain later.
	return Object.defineProperties({ ...source, accounts }, { domain: { get: () => source.domain, enumerable: true } });
}

/** A speculative `/v1/whoami` started in parallel with `/v1/me` on boot. */
export interface SpeculativeApi {
	readonly promise: Promise<ComputeSource>;
	readonly abort: () => void;
	/** Wires the real 401 handler once `/v1/me` confirms the session is signed in. */
	readonly bindUnauthenticated: (handler: () => void) => void;
}

export type ComputeSourceResult =
	| { readonly kind: "ready"; readonly source: ComputeSource; readonly sample: boolean }
	/** The gateway serves compute, but not to this person (403): say so, never the sample data in its place. */
	| { readonly kind: "refused"; readonly message: string }
	/** The compute API rejected the credentials (401): `onUnauthenticated` hands back to sign-in. */
	| { readonly kind: "unauthenticated" }
	/** The compute API failed (5xx, network failure, or chunk error): show an error and retry with backoff. */
	| { readonly kind: "failed"; readonly message: string };

export interface ResolveComputeSourceOptions {
	readonly hosting: HostingMode;
	readonly search: string;
	readonly signedInAs?: { readonly name?: string; readonly email?: string };
	readonly api?: {
		readonly headers?: () => Record<string, string>;
		readonly onUnauthenticated?: () => void;
		readonly signal?: AbortSignal;
	};
	/** An in-flight `apiCompute()` started in parallel with `/v1/me`; consumed on the first attempt only. */
	readonly prefetched?: Promise<ComputeSource>;
}

export interface ResolveComputeSourceDeps {
	readonly connect?: (options: ComputeApiOptions) => Promise<ComputeSource>;
	readonly loadFixtures?: (options: {
		readonly hosting: HostingMode;
		readonly now: number;
		readonly empty: boolean;
	}) => Promise<ComputeSource>;
}

function defaultFailureMessage(error: unknown): string {
	if (error instanceof Error && error.message.trim() !== "") return error.message;
	return "Couldn't reach the compute API. Try again in a moment.";
}

function isAbortError(error: unknown): boolean {
	return (
		(error instanceof DOMException && error.name === "AbortError") ||
		(error instanceof Error && error.name === "AbortError")
	);
}

/**
 * Resolves the console's compute data source.
 *
 * Sample data is returned ONLY when explicitly requested (`api === undefined`, `hosting === "hosted"`,
 * `?data=sample`, `?data=empty`) or when the gateway answers 404 (meaning it truly does not serve the compute API).
 * Any failure (5xx, network error, 401, 403, or a failed chunk load) never falls back to made-up sandboxes.
 */
export async function resolveComputeSource(
	options: ResolveComputeSourceOptions,
	deps: ResolveComputeSourceDeps = {},
): Promise<ComputeSourceResult> {
	const { hosting, search, signedInAs, api, prefetched } = options;
	const wantsSample = wantsSampleData(hosting, search);
	const loadFixtures =
		deps.loadFixtures ??
		(async (fixtureOptions) => {
			const { createComputeFixtures } = await import("@kantel/ui/compute/fixtures");
			return createComputeFixtures(fixtureOptions);
		});
	const empty = new URLSearchParams(search).get("data") === "empty";

	if (api !== undefined && !wantsSample) {
		try {
			const connect = async () => (deps.connect ?? (await import("./api-source.ts")).apiCompute)({ ...api, hosting });
			const live = await (prefetched ?? connect());
			return { kind: "ready", source: namedFor(live, signedInAs), sample: false };
		} catch (error) {
			if (isAbortError(error)) throw error;
			if (isChunkLoadError(error)) reloadForNewBuild();
			if (isApiError(error)) {
				if (error.status === 404) {
					console.info("kantel: the compute API isn't served here (404), so the console shows sample data.");
					try {
						const fixtures = await loadFixtures({ hosting, now: Date.now(), empty });
						return { kind: "ready", source: namedFor(fixtures, signedInAs), sample: true };
					} catch (fixtureError) {
						if (isChunkLoadError(fixtureError)) reloadForNewBuild();
						return { kind: "failed", message: defaultFailureMessage(fixtureError) };
					}
				}
				if (error.status === 403) {
					return { kind: "refused", message: error.message };
				}
				if (error.status === 401) {
					api.onUnauthenticated?.();
					return { kind: "unauthenticated" };
				}
				return {
					kind: "failed",
					message: error.message.trim() !== "" ? error.message : `The compute API returned ${error.status}.`,
				};
			}
			return { kind: "failed", message: defaultFailureMessage(error) };
		}
	}

	// Explicit sample mode (`?source=recorded`, `?hosting=hosted`, `?data=sample`, `?data=empty`): loaded on demand so
	// the sample fixtures never ship in the production first load.
	try {
		const fixtures = await loadFixtures({ hosting, now: Date.now(), empty });
		return { kind: "ready", source: namedFor(fixtures, signedInAs), sample: true };
	} catch (error) {
		if (isChunkLoadError(error)) reloadForNewBuild();
		return { kind: "failed", message: defaultFailureMessage(error) };
	}
}

/** An answer from the API (`KantelApiError`), told by its shape: its class is in a chunk that may not have loaded. */
function isApiError(error: unknown): error is Error & { readonly status: number } {
	return (
		error instanceof Error &&
		error.name === "KantelApiError" &&
		"status" in error &&
		typeof (error as { status: unknown }).status === "number"
	);
}

export interface ConnectWithRetryOptions {
	readonly load: (attempt: number, signal: AbortSignal) => Promise<ComputeSourceResult>;
	readonly onResult: (result: ComputeSourceResult) => void;
	readonly schedule?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
	readonly cancelSchedule?: (id: ReturnType<typeof setTimeout>) => void;
}

/**
 * Resolves the compute source and, on transient failures (`kind === "failed"`), retries automatically with
 * exponential backoff (`RETRY_DELAYS_MS`). Stops on `ready`, `refused`, `unauthenticated`, or cancellation.
 */
export function connectWithRetry(options: ConnectWithRetryOptions): () => void {
	const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms));
	const cancelSchedule = options.cancelSchedule ?? ((id) => clearTimeout(id));
	let live = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let controller: AbortController | undefined;
	let attempt = 0;

	const scheduleNext = () => {
		const delay = retryDelayMs(attempt);
		attempt += 1;
		timer = schedule(() => {
			timer = undefined;
			if (live) run();
		}, delay);
	};

	const run = () => {
		controller?.abort();
		controller = new AbortController();
		void options.load(attempt, controller.signal).then(
			(chosen) => {
				if (!live) return;
				options.onResult(chosen);
				if (chosen.kind === "failed") scheduleNext();
			},
			(error: unknown) => {
				if (!live || isAbortError(error)) return;
				options.onResult({ kind: "failed", message: defaultFailureMessage(error) });
				scheduleNext();
			},
		);
	};

	run();
	return () => {
		live = false;
		if (timer !== undefined) cancelSchedule(timer);
		controller?.abort();
	};
}

export interface ComputeAppProps {
	/** True while `/v1/me` is still booting: renders the console shell at once without connecting yet. */
	readonly booting?: boolean;
	/** A speculative `/v1/whoami` started in parallel with `/v1/me`; consumed on the first connection attempt. */
	readonly prefetchedApi?: SpeculativeApi;
	/** Who `GET /v1/me` says is signed in; the sample data's person without it. */
	readonly signedInAs?: { readonly name?: string; readonly email?: string };
	readonly onSignOut?: () => void;
	/** The signed-in session's headers for the compute API. Without them (a recording) it shows the sample data. */
	readonly headers?: () => Record<string, string>;
	/** A 401 from the compute API: the sign-in has ended. */
	readonly onUnauthenticated?: () => void;
	/** The person chose a theme in the sidebar: keep it for them. Without it (a recording) it is kept in this browser. */
	readonly onThemeChoose?: (preference: ThemePreference) => void;
	/** Test seam for injecting API/fixture resolvers and timer overrides. */
	readonly deps?: ResolveComputeSourceDeps;
}

export function ComputeApp({
	booting = false,
	prefetchedApi,
	signedInAs,
	onSignOut,
	headers,
	onUnauthenticated,
	onThemeChoose,
	deps,
}: ComputeAppProps) {
	const pathname = usePathname();
	// Egress's tab is in the query: Back from Rules to Log moves only that.
	const search = useSearch();
	const hash = useHash();
	const narrow = useMedia(NARROW_QUERY);
	// An invite link's code, waiting for Join (`keepJoinLink`).
	const [joinCode, setJoinCode] = useState(joinLink.pending);
	// One opened in a tab already showing the console (pasted into its address bar) changes only the fragment.
	useEffect(() => {
		if (!joinLink.take(hash)) return;
		history.replaceState(null, "", `${location.pathname}${location.search}`);
		setJoinCode(joinLink.pending());
	}, [hash]);
	const joinCodeDone = () => {
		joinLink.forget();
		setJoinCode(undefined);
	};

	// GitHub's return to Runners, once it has made an App: its code is taken out of the address and held only here, as
	// whoever has it could get the App's private key.
	const [githubReturn, setGithubReturn] = useState<GithubReturn>();
	useEffect(() => {
		if (pathname !== `${COMPUTE_BASE}/runners`) return;
		const back = githubReturnOf(search);
		if (back !== undefined) setGithubReturn(back);
		navigate(pathname, { replace: true, drop: GITHUB_RETURN_PARAMS });
	}, [pathname, search]);

	// One source for the tab's life: what a person does on one page (a new sandbox, a revoked key) shows on the next.
	const [sourced, setSourced] = useState<ComputeSourceResult>();
	// Manual retry counter: clicking Try again clears the error, resets exponential backoff and retries immediately.
	const [manualRetry, setManualRetry] = useState(0);
	// Tracks a speculative boot the user manually retried so Try again never reuses its failed promise, while still
	// letting React StrictMode's double-invocation reuse the same in-flight speculative promise on initial mount.
	const retriedPrefetchedRef = useRef<SpeculativeApi | undefined>(undefined);
	const retryNow = useCallback(() => {
		retriedPrefetchedRef.current = prefetchedApi;
		setSourced(undefined);
		setManualRetry((count) => count + 1);
	}, [prefetchedApi]);
	// Keep the latest callbacks/identity in refs so connecting never restarts just because a callback prop changed.
	const signedInAsRef = useRef(signedInAs);
	signedInAsRef.current = signedInAs;
	const onUnauthenticatedRef = useRef(onUnauthenticated);
	onUnauthenticatedRef.current = onUnauthenticated;
	const depsRef = useRef(deps);
	depsRef.current = deps;

	// What a new tab (a screen's page) needs to show the same, read when the tab opened.
	const [tabQuery] = useState(() => tabQueryOf(location.search, safeSession()));

	// biome-ignore lint/correctness/useExhaustiveDependencies: manualRetry intentionally triggers an immediate retry with fresh backoff.
	useEffect(() => {
		if (booting) {
			setSourced(undefined);
			return;
		}
		// Consume the speculative `/v1/whoami` on the first attempt; backoff retries and manual retries always call fresh.
		let initialPrefetched: Promise<ComputeSource> | undefined;
		if (prefetchedApi !== undefined && retriedPrefetchedRef.current !== prefetchedApi) {
			if (onUnauthenticatedRef.current !== undefined) {
				prefetchedApi.bindUnauthenticated(() => onUnauthenticatedRef.current?.());
			}
			initialPrefetched = prefetchedApi.promise;
		}

		return connectWithRetry({
			load: (attempt, signal) => {
				const prefetched = attempt === 0 ? initialPrefetched : undefined;
				const api =
					headers === undefined
						? undefined
						: {
								headers,
								onUnauthenticated: () => onUnauthenticatedRef.current?.(),
								signal,
							};
				return resolveComputeSource(
					{
						hosting: hostingMode(),
						search: location.search,
						...(signedInAsRef.current === undefined ? {} : { signedInAs: signedInAsRef.current }),
						...(api === undefined ? {} : { api }),
						...(prefetched === undefined ? {} : { prefetched }),
					},
					depsRef.current,
				);
			},
			onResult: setSourced,
		});
	}, [booting, headers, prefetchedApi, manualRetry]);

	if (sourced?.kind === "refused") {
		return (
			<div className="kt-app flex h-dvh items-center justify-center p-6">
				<div className="flex w-full max-w-md flex-col gap-3">
					<Notice
						level="info"
						{...(onSignOut === undefined
							? {}
							: {
									action: (
										<Button size="sm" onClick={onSignOut}>
											Sign out
										</Button>
									),
								})}
					>
						{signedInAs?.email === undefined ? "You're signed in. " : `You're signed in as ${signedInAs.email}. `}
						{sourced.message}.
					</Notice>
				</div>
			</div>
		);
	}

	const readySource = sourced?.kind === "ready" ? sourced.source : undefined;
	const sourceError = sourced?.kind === "failed" ? { message: sourced.message, onRetry: retryNow } : undefined;
	return (
		<ComputeConsole
			{...(readySource === undefined ? {} : { source: readySource })}
			{...(sourceError === undefined ? {} : { sourceError })}
			pathname={pathname}
			search={search}
			navigate={go}
			base={COMPUTE_BASE}
			narrow={narrow}
			sample={sourced?.kind === "ready" ? sourced.sample : false}
			{...(signedInAs === undefined ? {} : { signedInAs })}
			{...(onSignOut === undefined ? {} : { onSignOut })}
			{...(onThemeChoose === undefined ? {} : { onThemeChoose })}
			{...(joinCode === undefined ? {} : { joinCode, onJoinCodeDone: joinCodeDone })}
			{...(githubReturn === undefined ? {} : { githubReturn, onGithubReturnDone: () => setGithubReturn(undefined) })}
			{...(tabQuery === "" ? {} : { tabQuery })}
		/>
	);
}
