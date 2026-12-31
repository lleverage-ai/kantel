// Who is signed in, for the console on the API: `GET /v1/me` before anything else, and Kantel's own email-code
// sign-in when the deployment signs people in that way.
//
// Two ways in, and the 401 says which (`signIn` in its body):
// - `cloudflare_access`: Access signs the browser in at the edge with its cookie, so the console sends no credential.
//   A 401 means that cookie has lapsed; reloading the page goes back through Access.
// - `email_otp` (self-hosted): the console signs in with `POST /auth/otp/start` and `/auth/otp/verify` and gets a
//   session token back. The next boot trades it (`POST /auth/session/cookie`) for an HttpOnly cookie, which no script
//   can read, and a key that is worth nothing without it; a newer gateway answers with both as it signs them in, which
//   saves the trade. The key is kept in localStorage and sent on every call, so a reload or another tab stays signed in,
//   until the session expires (12 hours) or the person signs out.
//   The token stays the credential, a bearer kept in localStorage, wherever the trade can't be made or doesn't work: a
//   gateway from before it, a browser that keeps no cookies, a proxy that hides the console's own address. A token an
//   older console kept is traded the same way.
// - `github`, `google` (beside `email_otp`, or alone): the sign-in screen shows a button for each, a link to its
//   `/auth/oauth/<provider>/start`. The gateway sends the browser back to `/?signed_in=<provider>` with the new session in
//   a short-lived HttpOnly cookie, which the console picks up once (`POST /auth/oauth/session`) and keeps as it keeps an
//   email code's; or to `/?sign_in_error=<why>&provider=<provider>`, which the screen says in words. Either way the
//   console takes the parameters off the address first.
//
// Someone in more than one organisation (on the public origin, someone with a personal space who was invited to
// another) must name one: `/v1/me` answers 403 `organisation` until they do. The console then lists theirs
// (`GET /v1/organisations`), keeps the one they choose in localStorage beside the session, and sends it as
// `Kantel-Organisation` on every call. Signing out forgets it.

import type {
	MeResponse,
	OtpVerifyResponse,
	SignInMethod,
	UserPreferences,
	UserPreferencesChange,
} from "@kantel/contracts";
import {
	authenticationFailureOf,
	isOAuthProvider,
	isOAuthSignInError,
	OAUTH_DONE_PARAM,
	OAUTH_ERROR_PARAM,
	OAUTH_PROVIDER_PARAM,
	OAUTH_PROVIDERS,
	type OAuthProvider,
	ORGANISATION_HEADER,
	oauthStartPath,
	SESSION_KEY_HEADER,
} from "@kantel/contracts";
import {
	createIdentityClient,
	type IdentityClient,
	type OrganisationSummary,
	signInMethodsOf,
} from "@kantel/identity/http";
import type { ProviderSignInProblem, SignInApi, SignInProviderLink } from "@kantel/ui";

/** Who is signed in to the console. */
export type ConsoleActor = {
	readonly id: string;
	readonly name: string;
	readonly email?: string;
	/** True while sign-in is a stand-in, so the shell can say so. */
	readonly stubbed: boolean;
	/**
	 * Ends the session, when the console signed in itself (an email code). Access ends its own at the edge. Rejects when
	 * the session couldn't be ended: they are still signed in, and may try again.
	 */
	readonly signOut?: () => Promise<void>;
};

const SESSION_KEY = "kantel.console.session";
/** Its name before the rename. */
const LEGACY_SESSION_KEY = "harbour.console.session";
/** A name of its own, so that an older console in another tab, or after a rollback, neither reads nor removes it. */
const COOKIE_KEY = "kantel.console.session-key";
/** Held by the tab that is changing this browser's session. */
const SESSION_LOCK = "kantel.console.session";
/** How long to wait for another tab to have changed it: longer than its few calls take, unless one is stuck. */
const TURN_WAIT_MS = 10_000;
const ORGANISATION_KEY = "kantel.console.organisation";

/** Where the organisation a person chose to act in is kept between page loads. */
export interface ChoiceStore {
	get(): string | undefined;
	set(organisationId: string): void;
	clear(): void;
}

/** The chosen organisation in `storage` (the page's localStorage). */
export function storageChoice(storage: Storage): ChoiceStore {
	return {
		get: () => storage.getItem(ORGANISATION_KEY) ?? undefined,
		set: (organisationId) => storage.setItem(ORGANISATION_KEY, organisationId),
		clear: () => storage.removeItem(ORGANISATION_KEY),
	};
}

/** An in-memory choice, for tests and a page without storage. */
export function memoryChoice(): ChoiceStore {
	let chosen: string | undefined;
	return {
		get: () => chosen,
		set: (organisationId) => {
			chosen = organisationId;
		},
		clear: () => {
			chosen = undefined;
		},
	};
}

/** Where a Kantel session token, or its cookie's key, is kept between page loads. */
export interface TokenStore {
	get(): string | undefined;
	set(token: string, expiresAt: number): void;
	clear(): void;
	/** Whether the one kept has expired, asked before `get`, which drops it. */
	lapsed(): boolean;
}

type Stored = { readonly token: string; readonly expiresAt: number };

/** The session token in `storage` (the page's localStorage), dropped once it has expired. */
export const storageTokens = (storage: Storage, now?: () => number): TokenStore =>
	stored(storage, SESSION_KEY, now, LEGACY_SESSION_KEY);

/** The session cookie's key in `storage`, dropped once the session has expired. */
export const storageKeys = (storage: Storage, now?: () => number): TokenStore => stored(storage, COOKIE_KEY, now);

/** `older`, another name it may be kept under, goes when it does: each page load copies it back (legacy-storage.ts). */
function stored(storage: Storage, name: string, now: () => number = Date.now, older?: string): TokenStore {
	const clear = () => {
		storage.removeItem(name);
		if (older !== undefined) storage.removeItem(older);
	};
	const read = (): Stored | undefined => {
		try {
			const kept = JSON.parse(storage.getItem(name) ?? "null") as Partial<Stored> | null;
			if (typeof kept?.token === "string" && typeof kept.expiresAt === "number") return kept as Stored;
		} catch {
			// Not ours, or from an older console: start again.
		}
		return undefined;
	};
	return {
		get() {
			const kept = read();
			if (kept !== undefined && kept.expiresAt > now()) return kept.token;
			clear();
			return undefined;
		},
		lapsed: () => (read()?.expiresAt ?? Number.POSITIVE_INFINITY) <= now(),
		set(token, expiresAt) {
			storage.setItem(name, JSON.stringify({ token, expiresAt } satisfies Stored));
		},
		clear,
	};
}

/** An in-memory store, for tests and a page without storage. */
export function memoryTokens(): TokenStore {
	let stored: string | undefined;
	return {
		get: () => stored,
		set: (token) => {
			stored = token;
		},
		clear: () => {
			stored = undefined;
		},
		lapsed: () => false,
	};
}

/** The page's address, where a sign-in with GitHub or Google lands: its query, and a way to take parameters off it. */
export interface LandingPage {
	/** `location.search`. */
	readonly search: () => string;
	/** Replaces the query (`history.replaceState`), without loading anything. */
	readonly replaceSearch: (search: string) => void;
}

/** The page's own address, for the console in a browser. */
export const browserLanding = (): LandingPage => ({
	search: () => location.search,
	replaceSearch: (search) => {
		const url = new URL(location.href);
		url.search = search;
		history.replaceState(history.state, "", url);
	},
});

/** What the page's address says about a sign-in with a provider it has just come back from. */
export type ProviderLanding =
	| { readonly kind: "signed-in"; readonly provider: OAuthProvider }
	| { readonly kind: "failed"; readonly problem: ProviderSignInProblem };

/**
 * Reads and takes off the parameters a provider's sign-in came back with, keeping any others. Undefined when there are
 * none, or they name no provider or failure Kantel knows (then they're left as they are).
 */
export function takeProviderLanding(page: LandingPage): ProviderLanding | undefined {
	const params = new URLSearchParams(page.search());
	const done = params.get(OAUTH_DONE_PARAM);
	const error = params.get(OAUTH_ERROR_PARAM);
	const named = params.get(OAUTH_PROVIDER_PARAM);
	let landing: ProviderLanding | undefined;
	if (isOAuthProvider(done)) landing = { kind: "signed-in", provider: done };
	else if (isOAuthSignInError(error)) {
		landing = { kind: "failed", problem: { error, ...(isOAuthProvider(named) ? { provider: named } : {}) } };
	}
	if (landing === undefined) return undefined;
	for (const name of [OAUTH_DONE_PARAM, OAUTH_ERROR_PARAM, OAUTH_PROVIDER_PARAM]) params.delete(name);
	const rest = params.toString();
	page.replaceSearch(rest === "" ? "" : `?${rest}`);
	return landing;
}

export type ConsoleIdentityOptions = {
	/** Kantel's origin. Default `""`, the console's own. */
	readonly baseUrl?: string;
	readonly fetch?: typeof fetch;
	readonly tokens: TokenStore;
	/** The session cookie's key. Kept as long as `tokens` is, or a reload signs the person out. */
	readonly keys: TokenStore;
	/** The organisation chosen, for someone in several. Default in memory. */
	readonly choice?: ChoiceStore;
	/**
	 * Where a sign-in with GitHub or Google comes back to: read on the first boot, and its parameters taken off. Without
	 * it (tests, recorded data) nothing is read.
	 */
	readonly landing?: LandingPage;
	/** The browser's locks, which its tabs share. Default its own; a page over plain http has none. */
	readonly locks?: Pick<LockManager, "request">;
};

/** What the console should show first. */
export type ConsoleBoot =
	| {
			readonly kind: "signed-in";
			readonly me: MeResponse;
			readonly actor: ConsoleActor;
			/** Headers every API call sends: the session's key (or its bearer) when the console signed in, else none. */
			readonly headers: () => Record<string, string>;
			/**
			 * Changes this person's settings (`PATCH /v1/me/preferences`), as this sign-in: with the credentials it booted
			 * with, and only while it lasts. Once the console signs out, forgets the session or boots again, a call is
			 * refused without being sent, so a write queued for one person can never go out as the next.
			 */
			readonly setPreferences: (change: UserPreferencesChange) => Promise<UserPreferences>;
	  }
	/** Signed in to several organisations and none chosen: ask which, then boot again. */
	| {
			readonly kind: "choose-organisation";
			readonly organisations: readonly OrganisationSummary[];
			readonly choose: (organisationId: string) => void;
	  }
	/**
	 * Signed out, and the deployment signs people in itself (an email code, GitHub, Google): show the sign-in screen, with
	 * a button for each provider and the email form when codes are on.
	 */
	| {
			readonly kind: "sign-in";
			readonly api: SignInApi;
			readonly providers: readonly SignInProviderLink[];
			readonly emailCode: boolean;
			/** Why the sign-in with a provider the page has just come back from failed. */
			readonly providerProblem?: ProviderSignInProblem;
	  }
	/** Signed out somewhere the console can't sign in itself (Access, or not said): reloading signs in. */
	| { readonly kind: "signed-out"; readonly methods: readonly SignInMethod[] };

export interface ConsoleIdentity {
	readonly client: IdentityClient;
	/**
	 * Nobody is signed in, as far as the page can tell as it loads: the session kept here has run out, and there's no
	 * newer one to pick up. With nothing kept it can't tell, as Access's cookie, which no script can read, may sign them in.
	 */
	readonly lapsed: boolean;
	/** The current session and chosen-organisation headers, for parallel calls made alongside `boot()`. */
	readonly headers: () => Record<string, string>;
	/** Resolves once a sign-in with GitHub or Google the page came back from is picked up, for a call alongside `boot()`. */
	landed(): Promise<void>;
	/** Asks `/v1/me`, and what to show for the answer. Rejects only when Kantel can't be reached or fails. */
	boot(signal?: AbortSignal): Promise<ConsoleBoot>;
	/**
	 * Ends this browser's Kantel session (an email code's), then forgets it. Rejects, forgetting nothing, when no gateway
	 * said it has ended: the page can't end it without its half, and one from before the cookie takes no key.
	 */
	signOut(): Promise<void>;
	/** Forgets the session after a 401 elsewhere, so the next boot asks to sign in. */
	forget(): void;
}

export function createConsoleIdentity(options: ConsoleIdentityOptions): ConsoleIdentity {
	const { tokens, keys } = options;
	const locks = options.locks ?? globalThis.navigator?.locks;
	const choice = options.choice ?? memoryChoice();
	// Set once a session whose cookie should still work was refused: it was ended elsewhere, or an older gateway answered
	// (one of several, midway through an upgrade). This page then signs in with a bearer, which every gateway takes.
	let cookieRefused = false;
	/** What signs a call in: the token while there is one, else the cookie's key. */
	const credential = (): Record<string, string> => {
		const token = tokens.get();
		if (token !== undefined) return { authorization: `Bearer ${token}` };
		const key = cookieRefused ? undefined : keys.get();
		return key === undefined ? {} : { [SESSION_KEY_HEADER]: key };
	};
	const isCurrent = (signed: Record<string, string>) => JSON.stringify(signed) === JSON.stringify(credential());
	/** `signed`, what signs a call in, with the organisation chosen. */
	const inChosen = (signed: Record<string, string>): Record<string, string> => {
		const chosen = choice.get();
		return { ...signed, ...(chosen === undefined ? {} : { [ORGANISATION_HEADER]: chosen }) };
	};
	const headers = () => inChosen(credential());
	const clientWith = (headers: () => Record<string, string>) =>
		createIdentityClient({
			baseUrl: options.baseUrl ?? "",
			headers,
			...(options.fetch === undefined ? {} : { fetch: options.fetch }),
		});
	const client = clientWith(headers);

	/**
	 * Runs `change`, which changes this browser's session, once no other tab is changing it, so a slow answer about the
	 * last session isn't acted on after a newer sign-in. Without locks, or with another tab stuck, it runs all the same:
	 * each change leaves alone a token or key it didn't read itself, and each session's cookie has a name of its own.
	 */
	async function inTurn<T>(change: () => Promise<T>): Promise<T> {
		if (locks === undefined) return change();
		let begun = false;
		try {
			return await locks.request(SESSION_LOCK, { signal: AbortSignal.timeout(TURN_WAIT_MS) }, () => {
				begun = true;
				return change();
			});
		} catch (error) {
			if (begun) throw error;
			return change();
		}
	}
	/** The session someone has just signed in with here. With a `key`, its cookie came too: it is traded already. */
	let fresh: Pick<OtpVerifyResponse, "token" | "expiresAt" | "key"> | undefined;
	/** Keeps the session someone has just signed in with. */
	const keep = (session: OtpVerifyResponse) =>
		inTurn(async () => {
			tokens.set(session.token, session.expiresAt);
			fresh = session;
		});

	/**
	 * Trades the token for the cookie and its key, and forgets it once the key has signed a call in. Answers as that call
	 * did, who is signed in or that they have an organisation to choose, so `boot` needn't ask again. Whatever else goes
	 * wrong, the token stays and still works, and nothing is answered.
	 */
	async function moveToCookie(signal?: AbortSignal): Promise<MeResponse | undefined> {
		return tokens.get() === undefined ? undefined : inTurn(() => trade(signal));
	}
	async function trade(signal?: AbortSignal): Promise<MeResponse | undefined> {
		const given = fresh;
		fresh = undefined;
		// Another tab may have traded it meanwhile, or signed out, or someone else in.
		const token = tokens.get();
		if (token === undefined) return undefined;
		// Whoever signed in last is who this browser is: never fall back to someone else's session.
		keys.clear();
		if (cookieRefused) return undefined;
		try {
			const { key, expiresAt } =
				given?.key !== undefined && given.token === token
					? { key: given.key, expiresAt: given.expiresAt }
					: await clientWith(() => ({ authorization: `Bearer ${token}` })).tradeSession(signal);
			const me = clientWith(() => inChosen({ [SESSION_KEY_HEADER]: key })).me(signal);
			await me.catch((error: unknown) => {
				// Signed in, with an organisation still to choose.
				if (authenticationFailureOf(error) !== "organisation") throw error;
			});
			if (tokens.get() !== token) return undefined;
			keys.set(key, expiresAt);
			tokens.clear();
			// Not awaited here: that refusal is the caller's to read.
			return me;
		} catch {
			// Tried again on the next page load.
			return undefined;
		}
	}

	/** The session `refused` signs in (`credential`) was refused, or is over. One signed in to since is left alone. */
	const drop = (refused: Record<string, string>) => {
		// Asked again on its own, as only its key says which cookie is its: the gateway clears that if the session is over,
		// and leaves one that an older gateway refused.
		if (refused[SESSION_KEY_HEADER] !== undefined) {
			void clientWith(() => refused)
				.tradeSession()
				.catch(() => undefined);
		}
		if (!isCurrent(refused)) return;
		if (tokens.get() === undefined && keys.get() !== undefined) cookieRefused = true;
		tokens.clear();
		choice.clear();
	};

	const signInApi: SignInApi = {
		start: (email) => client.startOtp(email),
		async verify(email, code) {
			await keep(await client.verifyOtp(email, code));
		},
	};

	// The sign-in the last boot found. Signing out, forgetting the session or booting again ends it.
	let current: { ended: boolean; readonly signed: Record<string, string> } | undefined;

	// What the page came back from a provider with.
	const landing = options.landing === undefined ? undefined : takeProviderLanding(options.landing);
	const lapsed =
		(tokens.lapsed() || keys.lapsed()) && landing?.kind !== "signed-in" && Object.keys(credential()).length === 0;
	/** What there was to pick up, once asked for, and the problem to show instead: the first boot's alone. */
	let landed: Promise<ProviderSignInProblem | undefined> | undefined;
	const providerLinks = (methods: readonly SignInMethod[]): SignInProviderLink[] =>
		OAUTH_PROVIDERS.filter((provider) => methods.includes(provider)).map((provider) => ({
			provider,
			href: `${options.baseUrl ?? ""}${oauthStartPath(provider)}`,
		}));

	/**
	 * Back from a provider signed in: picks the session up (once) and keeps it. Resolves the problem to show instead when
	 * there was none to pick up (the cookie lapsed, or was picked up already).
	 */
	async function pickUp(provider: OAuthProvider, signal?: AbortSignal): Promise<ProviderSignInProblem | undefined> {
		try {
			await keep(await client.oauthSession(signal));
			choice.clear();
			return undefined;
		} catch (error) {
			if (authenticationFailureOf(error) === "invalid") return { error: "state_mismatch", provider };
			throw error;
		}
	}
	const end = () => {
		if (current !== undefined) current.ended = true;
		current = undefined;
	};

	const land = (signal?: AbortSignal) => {
		landed ??=
			landing?.kind === "signed-in"
				? pickUp(landing.provider, signal)
				: Promise.resolve(landing?.kind === "failed" ? landing.problem : undefined);
		return landed;
	};

	const identity: ConsoleIdentity = {
		client,
		lapsed,
		headers,
		landed: async () => void (await land()),
		async boot(signal) {
			end();
			const providerProblem = await land(signal).finally(() => {
				landed = Promise.resolve(undefined);
			});
			let me: MeResponse;
			let asked = credential();
			try {
				const moved = await moveToCookie(signal);
				asked = credential();
				me = moved ?? (await client.me(signal));
			} catch (error) {
				const failure = authenticationFailureOf(error);
				if (failure === "organisation") {
					// In several organisations and none chosen, or the one chosen is no longer theirs: ask which.
					choice.clear();
					const { items } = await client.organisations(signal);
					if (items.length === 0) throw error;
					return { kind: "choose-organisation", organisations: items, choose: (id) => choice.set(id) };
				}
				if (failure !== "invalid") throw error;
				// Signed in again meanwhile, in another tab: that is who this browser is now.
				if (!isCurrent(asked) && Object.keys(credential()).length > 0) return identity.boot(signal);
				drop(asked);
				const methods = signInMethodsOf(error) ?? [];
				const providers = providerLinks(methods);
				const emailCode = methods.includes("email_otp");
				if (!emailCode && providers.length === 0) return { kind: "signed-out", methods };
				return {
					kind: "sign-in",
					api: signInApi,
					providers,
					emailCode,
					...(providerProblem === undefined ? {} : { providerProblem }),
				};
			}
			const ownSession = me.method === "harbour_session" && Object.keys(credential()).length > 0;
			const actor: ConsoleActor = {
				id: me.actor.kind === "human" ? me.actor.userId : me.name,
				name: me.name,
				...(me.email === undefined ? {} : { email: me.email }),
				stubbed: false,
				...(ownSession ? { signOut: () => identity.signOut() } : {}),
			};
			const sign = { ended: false, signed: credential() };
			current = sign;
			const signedIn = headers();
			const own = clientWith(() => signedIn);
			const setPreferences = (change: UserPreferencesChange) =>
				sign.ended ? Promise.reject(new Error("that sign-in has ended")) : own.setPreferences(change);
			return { kind: "signed-in", me, actor, headers, setPreferences };
		},
		signOut: () =>
			inTurn(async () => {
				const token = tokens.get();
				// Whether or not a gateway has refused it: the session it is half of may be live all the same.
				const key = keys.get();
				if (token !== undefined) await clientWith(() => ({ authorization: `Bearer ${token}` })).endSession();
				else if (key !== undefined) await clientWith(() => ({ [SESSION_KEY_HEADER]: key })).endSession();
				end();
				if (tokens.get() !== token || keys.get() !== key) return;
				tokens.clear();
				keys.clear();
				choice.clear();
			}),
		forget: () => {
			const signed = current?.signed ?? credential();
			end();
			drop(signed);
		},
	};
	return identity;
}
