// First: settings this browser stored under harbour.* keys before the rename move to kantel.*.
import "./legacy-storage.ts";
import { OAUTH_ERROR_PARAM, type ThemePreference } from "@kantel/contracts";
import {
	Button,
	type ComputeSource,
	Dialog,
	ErrorBoundary,
	type HostingMode,
	handleVitePreloadError,
	isChunkLoadError,
	Notice,
	preloadComputePath,
	reloadForNewBuild,
	type SignInScreenProps,
	Spinner,
	themeController,
	trackSpeculativeLoad,
} from "@kantel/ui";
import { type ComponentType, StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
	browserLanding,
	type ConsoleBoot,
	createConsoleIdentity,
	memoryChoice,
	memoryTokens,
	storageChoice,
	storageKeys,
	storageTokens,
} from "./api/identity.ts";
import {
	COMPUTE_BASE,
	ComputeApp,
	hostingMode,
	joinLink,
	legacyComputePath,
	type SpeculativeApi,
	wantsSampleData,
} from "./compute/compute-app.tsx";
import { SOURCE_KEY } from "./compute/tab-query.ts";
import { orderedSaves, syncTheme } from "./state/theme-sync.ts";
import "./ui/styles.css";

/**
 * Before the console can show: one message or the sign-in, centred on the canvas, with `kt-app` for the base. Its muted
 * colour is `!` because `.kt-app` sets the text colour too, unlayered, and would beat a plain utility on the element.
 */
const BOOT = "kt-app grid h-full place-items-center text-muted!";

type SignInScreenComponent = ComponentType<SignInScreenProps>;
let cachedSignInScreen: SignInScreenComponent | undefined;

function SignInScreenLoader(props: SignInScreenProps) {
	const [Screen, setScreen] = useState<SignInScreenComponent | undefined>(() => cachedSignInScreen);
	const [error, setError] = useState<unknown>();
	const [attempt, setAttempt] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt intentionally retries a fresh import after failure.
	useEffect(() => {
		if (cachedSignInScreen !== undefined) {
			setScreen(() => cachedSignInScreen);
			setError(undefined);
			return;
		}
		let live = true;
		setError(undefined);
		void import("@kantel/ui/sign-in").then(
			(mod) => {
				cachedSignInScreen = mod.SignInScreen;
				if (live) setScreen(() => mod.SignInScreen);
			},
			(caught: unknown) => {
				if (isChunkLoadError(caught)) reloadForNewBuild();
				if (live) setError(caught);
			},
		);
		return () => {
			live = false;
		};
	}, [attempt]);

	if (Screen !== undefined) return <Screen {...props} />;
	if (error !== undefined) {
		return (
			<Notice
				level="error"
				action={
					<Button size="sm" onClick={() => setAttempt((count) => count + 1)}>
						Try again
					</Button>
				}
			>
				Kantel couldn't load the sign-in screen.{" "}
				{error instanceof Error && error.message !== "" ? error.message : "Try again in a moment."}
			</Notice>
		);
	}
	return <Ground />;
}

// The console is the compute console (compute/compute-app.tsx): sandboxes, snapshots, keys, the egress proxy,
// webhooks, OpenTelemetry, organisations and, for a super-admin, hosts, on the gateway's compute API under /v1.
//
// It asks `GET /v1/me` (api/identity.ts) in parallel with a speculative `GET /v1/whoami` so the console shell paints
// immediately and lands on the first page in one fewer round trip, unless the page can tell nobody is signed in. A 401 on `/v1/me` discards the speculative call and
// shows Kantel's own sign-in (an email code, and GitHub and Google where they are on) where the deployment signs people
// in that way, or asks for a reload where Access does it at the edge.
//
// `?source=recorded` (or `VITE_KANTEL_SOURCE=recorded` for a build) shows the console on @kantel/ui's sample data with
// no backend and no sign-in, for demos and screenshots.

// The theme, light or dark: the page already paints in the person's theme (index.html's boot script, from this
// browser's memory); this follows the device for System and migrates a choice remembered from before the console had
// only light and dark. Their saved preference follows from the server once `/v1/me` has answered
// (state/theme-sync.ts), and the sidebar's switch saves a new one.
themeController();

// The compute console lived under /compute while the session console had `/`: its old links (a bookmark, an older
// `kantel login`'s device page) go to the same page here.
const moved = legacyComputePath(location.pathname);
if (moved !== undefined) history.replaceState(null, "", `${moved}${location.search}${location.hash}`);

// An invite email's link (`/organisation#join=kji_…`): its code waits, through a sign-in if need be, for Join.
if (joinLink.take(location.hash)) history.replaceState(null, "", `${location.pathname}${location.search}`);

// Start loading the initial page's chunk in parallel with boot so opening Sandboxes (or any deep link) doesn't wait
// for `/v1/me` and `/v1/whoami` before fetching its page code.
preloadComputePath(location.pathname, COMPUTE_BASE);

const params = new URLSearchParams(location.search);
// Read before `createConsoleIdentity` strips it: back from a provider that signed nobody in, there's only the sign-in
// screen to show.
const providerFailed = params.has(OAUTH_ERROR_PARAM);
const asked = params.get("source");
if (asked === "api" || asked === "recorded") sessionStorage.setItem(SOURCE_KEY, asked);
const source =
	sessionStorage.getItem(SOURCE_KEY) ??
	import.meta.env.VITE_KANTEL_SOURCE ??
	import.meta.env.VITE_HARBOUR_SOURCE ??
	"api";

const identity = createConsoleIdentity({
	...(hasStorage()
		? { tokens: storageTokens(localStorage), keys: storageKeys(localStorage), choice: storageChoice(localStorage) }
		: { tokens: memoryTokens(), keys: memoryTokens(), choice: memoryChoice() }),
	// Back from GitHub or Google: the session to pick up, or why it failed.
	...(source === "recorded" ? {} : { landing: browserLanding() }),
});

function hasStorage(): boolean {
	try {
		return typeof localStorage !== "undefined" && localStorage !== null;
	} catch {
		return false;
	}
}

type Boot = ConsoleBoot | { readonly kind: "failed"; readonly message: string };
interface BootRun {
	readonly promise: Promise<Boot>;
	readonly speculative: SpeculativeApi | undefined;
}

/**
 * Starts `GET /v1/whoami` and loads `api-source.ts` in parallel with `GET /v1/me` so the first load does not wait
 * for `/v1/me` before asking the compute API who is calling. Discarded cleanly if `/v1/me` answers with sign-in,
 * organisation choice, or an error; any 401 is held until `/v1/me` confirms the session is signed in.
 */
function startSpeculativeApi(headers: () => Record<string, string>, hosting: HostingMode): SpeculativeApi {
	const controller = new AbortController();
	let onUnauthenticated: (() => void) | undefined;
	let sawUnauthenticated = false;
	// Fire `/v1/whoami` right away, or once a provider's sign-in is picked up, so it travels in the same round trip as
	// `/v1/me` while `api-source.js` downloads.
	const whoamiResponse = identity.landed().then(() =>
		fetch("/v1/whoami", {
			headers: { accept: "application/json", ...headers() },
			signal: controller.signal,
		}),
	);
	// Prevent unhandled rejections if `/v1/me` decides to show sign-in or organisation choice and aborts this call.
	whoamiResponse.catch(() => {});

	let consumed = false;
	const speculativeFetch: typeof fetch = (input, init) => {
		if (!consumed && (init?.method ?? "GET").toUpperCase() === "GET") {
			const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
			if (url === "/v1/whoami" || url.endsWith("/v1/whoami")) {
				consumed = true;
				return whoamiResponse;
			}
		}
		return fetch(input, init);
	};

	const promise: Promise<ComputeSource> = trackSpeculativeLoad(import("./compute/api-source.ts")).then(
		({ apiCompute }) =>
			apiCompute({
				headers,
				hosting,
				fetch: speculativeFetch,
				signal: controller.signal,
				onUnauthenticated: () => {
					if (controller.signal.aborted) return;
					if (onUnauthenticated !== undefined) onUnauthenticated();
					else sawUnauthenticated = true;
				},
			}),
	);
	promise.catch(() => {});

	return {
		promise,
		abort: () => controller.abort(),
		bindUnauthenticated: (handler) => {
			onUnauthenticated = handler;
			if (sawUnauthenticated && !controller.signal.aborted) {
				sawUnauthenticated = false;
				handler();
			}
		},
	};
}

function startBoot(allowSpeculative: boolean): BootRun {
	const hosting = hostingMode();
	const speculative =
		allowSpeculative && !wantsSampleData(hosting, location.search)
			? startSpeculativeApi(identity.headers, hosting)
			: undefined;
	const promise = identity.boot().then(
		(state) => {
			if (state.kind !== "signed-in") speculative?.abort();
			return state;
		},
		(reason: unknown) => {
			speculative?.abort();
			return {
				kind: "failed" as const,
				message: reason instanceof Error ? reason.message : String(reason),
			};
		},
	);
	return { promise, speculative };
}

// Started here, not in render: a component that suspends before it mounts loses its state, so a promise made in
// render would be made again on every retry.
const firstBoot: BootRun | undefined =
	source === "recorded" ? undefined : startBoot(!providerFailed && !identity.lapsed);

/** The app's ground while the console settles a sign-out or a sign-in that failed: no spinner on a reload. */
const Ground = () => <div className="kt-app h-dvh" aria-busy="true" />;

const Stopped = () => (
	<div className={BOOT}>
		<Notice
			level="error"
			action={
				<Button size="sm" onClick={() => location.reload()}>
					Reload
				</Button>
			}
		>
			The console stopped working.
		</Notice>
	</div>
);

/** The console on the API: boots `/v1/me` and `/v1/whoami` in parallel, showing the shell at once. */
function ApiConsole({ first }: { first: BootRun }) {
	const [run, setRun] = useState(first);
	const reboot = useCallback((allowSpeculative: boolean) => setRun(startBoot(allowSpeculative)), []);
	const unauthenticatedForRef = useRef<BootRun | undefined>(undefined);
	const handleUnauthenticated = useCallback(
		(forRun: BootRun) => {
			if (unauthenticatedForRef.current === forRun) return;
			unauthenticatedForRef.current = forRun;
			identity.forget();
			reboot(false);
		},
		[reboot],
	);
	// Awaited in an effect rather than suspended on: React holds a Suspense boundary's fallback for at least 300 ms, which
	// was most of a reload's wait once `/v1/me` answers in a fraction of that.
	const [answer, setAnswer] = useState<{ for: BootRun; state: Boot }>();
	useEffect(() => {
		let live = true;
		void run.promise.then((state) => live && setAnswer({ for: run, state }));
		return () => {
			live = false;
		};
	}, [run]);

	// Signing out that didn't end the session leaves them signed in, and says so, until it does or they let it be. Kept
	// here, as the gateway that wouldn't end it may well refuse the next call too and put the sign-in screen up.
	const [signingOut, setSigningOut] = useState<"asked" | "failed" | "again">();
	const signOut = () => {
		setSigningOut((before) => (before === undefined ? "asked" : "again"));
		void identity.signOut().then(
			() => {
				setSigningOut(undefined);
				reboot(false);
			},
			() => setSigningOut("failed"),
		);
	};
	const stillSignedIn = (
		<Dialog
			open={signingOut === "failed" || signingOut === "again"}
			title="You're still signed in"
			onClose={() => setSigningOut(undefined)}
			actions={
				<>
					<Button onClick={() => setSigningOut(undefined)}>Close</Button>
					<Button variant="primary" busy={signingOut === "again"} onClick={signOut}>
						Try again
					</Button>
				</>
			}
		>
			<p>Kantel couldn't end your session, so this browser can still open the console. Try again in a moment.</p>
		</Dialog>
	);

	const settled = answer?.for === run ? answer.state : undefined;
	if (settled === undefined || settled.kind === "signed-in") {
		if (settled === undefined && run.speculative === undefined) return <Ground />;
		const save = settled === undefined ? undefined : saveTheme(settled);
		return (
			<>
				{settled === undefined ? null : <SignedIn state={settled} />}
				{stillSignedIn}
				<ComputeApp
					booting={settled === undefined}
					{...(run.speculative === undefined ? {} : { prefetchedApi: run.speculative })}
					{...(save === undefined ? {} : { onThemeChoose: save })}
					{...(settled === undefined
						? {}
						: {
								signedInAs: {
									name: settled.me.name,
									...(settled.me.email === undefined ? {} : { email: settled.me.email }),
								},
								headers: settled.headers,
								onUnauthenticated: () => handleUnauthenticated(run),
							})}
					{...(settled?.actor.signOut === undefined ? {} : { onSignOut: signOut })}
				/>
			</>
		);
	}
	const state = settled;
	if (state.kind === "choose-organisation") {
		return (
			<div className={BOOT}>
				<div className="flex w-full max-w-sm flex-col gap-3">
					<h1 className="text-lg font-medium">Choose an organisation</h1>
					<p className="text-sm opacity-70">You belong to more than one. Sign out to choose another.</p>
					{state.organisations.map((organisation) => (
						<Button
							key={organisation.id}
							variant="secondary"
							onClick={() => {
								state.choose(organisation.id);
								reboot(true);
							}}
						>
							{organisation.name}
						</Button>
					))}
				</div>
			</div>
		);
	}
	if (state.kind === "sign-in") {
		return (
			<div className={BOOT}>
				{stillSignedIn}
				<SignInScreenLoader
					api={state.api}
					onSignedIn={() => reboot(true)}
					providers={state.providers}
					emailCode={state.emailCode}
					{...(state.providerProblem === undefined ? {} : { providerProblem: state.providerProblem })}
				/>
			</div>
		);
	}
	return (
		<div className={BOOT}>
			<Notice
				level={state.kind === "failed" ? "error" : "info"}
				action={
					<Button size="sm" onClick={() => location.reload()}>
						Reload
					</Button>
				}
			>
				{state.kind === "failed"
					? `Kantel can't open the console right now. ${state.message}`
					: "You're signed out. Reload the page to sign in."}
			</Notice>
		</div>
	);
}

type SignedInBoot = Extract<ConsoleBoot, { kind: "signed-in" }>;

/**
 * Each sign-in's one queue of theme saves: the first sync's and every choice in the sidebar, in order. Its writes go
 * through the sign-in's own `setPreferences`, which sends them with that sign-in's credentials and refuses them once it
 * has ended, so nothing queued outlives the person who chose it.
 */
const themeSaves = new WeakMap<SignedInBoot, (preference: ThemePreference) => void>();

/** Keeps a theme for the person on the server; a host app's key has no settings, so nothing for it. */
function saveTheme(state: SignedInBoot): ((preference: ThemePreference) => void) | undefined {
	if (state.me.actor.kind !== "human") return undefined;
	let save = themeSaves.get(state);
	if (save === undefined) {
		save = orderedSaves(
			(preference) => state.setPreferences({ theme: preference }),
			(error) => console.info("kantel: couldn't keep the theme:", error instanceof Error ? error.message : error),
		);
		themeSaves.set(state, save);
	}
	return save;
}

/** Syncs the person's saved theme once `/v1/me` has said who they are, without wrapping or remounting `<ComputeApp>`. */
function SignedIn({ state }: { state: SignedInBoot }) {
	useEffect(() => {
		syncTheme(themeController(), state.me.preferences, saveTheme(state));
	}, [state]);
	return null;
}

// A demanded page or boot chunk failed to load: a deploy since this tab opened replaced it, or the Access sign-in
// expired. Vite reports it here; reloading once picks up the new build or signs in again (`handleVitePreloadError`),
// while purely speculative background preloads (hover, focus, touch, idle) never reload the active page.
window.addEventListener("vite:preloadError", () => {
	handleVitePreloadError();
});

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		{/* The console's shell itself: a page that can't be drawn is kept to its own place inside it. */}
		<ErrorBoundary fallback={() => <Stopped />}>
			{source === "recorded" ? (
				<ComputeApp />
			) : firstBoot !== undefined ? (
				<ApiConsole first={firstBoot} />
			) : (
				<div className={BOOT}>
					<Spinner label="Opening the console" />
				</div>
			)}
		</ErrorBoundary>
	</StrictMode>,
);
