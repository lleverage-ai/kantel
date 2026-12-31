// The console's sign-in against identity's real routes, in process: `/v1/me` and `/v1/projects`
// (`@kantel/identity/http`) and the email one-time PIN routes (`@kantel/identity/otp/http`) over an in-memory
// directory, stores and mailer, as a self-hosted deployment serves them.
import { type CallContext, SESSION_COOKIE_PATH, SESSION_KEY_HEADER, type SignInMethod } from "@kantel/contracts";
import { createAuthenticator } from "@kantel/identity/authenticator";
import { admitConsole } from "@kantel/identity/console-session";
import { createIdentityHandler } from "@kantel/identity/http";
import { createMemoryIdentity } from "@kantel/identity/memory";
import { createOAuthSignIn } from "@kantel/identity/oauth";
import { createEmailOtp, createMemoryOtpStores, kantelSessionProvider, MemoryOtpMailer } from "@kantel/identity/otp";
import { createOtpHandler } from "@kantel/identity/otp/http";
import { createMockOAuth, MockCookieJar, mockOAuthSignIn } from "@kantel/identity/testing/oauth";
import { createSignInFlow } from "@kantel/ui/sign-in";
import { describe, expect, it, vi } from "vitest";
import { moveLegacyKeys } from "../legacy-storage.ts";
import { orderedSaves } from "../state/theme-sync.ts";
import {
	type ConsoleBoot,
	createConsoleIdentity,
	type LandingPage,
	memoryChoice,
	memoryTokens,
	storageKeys,
	storageTokens,
	takeProviderLanding,
} from "./identity.ts";

const bootstrap: CallContext = { actor: { kind: "system", component: "test" }, organisationId: "bootstrap" };
const ORIGIN = "https://kantel.test";
const ADA = "ada@kantel.test";

/** A browser's locks: one holder at a time, in the order asked. */
function tabLocks(): Pick<LockManager, "request"> {
	let last: Promise<unknown> = Promise.resolve();
	const request = (_name: string, _options: LockOptions, run: () => Promise<unknown>) => {
		const turn = last.then(run);
		last = turn.catch(() => undefined);
		return turn;
	};
	return { request: request as LockManager["request"] };
}

async function world(signIn: readonly SignInMethod[] = ["email_otp"]) {
	const identity = createMemoryIdentity();
	const ada = await identity.createUser(bootstrap, { name: "Ada Lovelace", email: ADA });
	const organisation = await identity.createOrganisation(bootstrap, {
		name: "Kantel",
		admin: { kind: "user", userId: ada.id },
	});
	const admin: CallContext = { actor: { kind: "human", userId: ada.id }, organisationId: organisation.id };
	await identity.createProject(admin, { name: "Website" });
	await identity.createProject(admin, { name: "Billing" });
	const stores = createMemoryOtpStores();
	const mailer = new MemoryOtpMailer();
	const sending: Promise<unknown>[] = [];
	const otp = createEmailOtp({ identity, ...stores, mailer, defer: (work) => sending.push(work) });
	const otpRoutes = createOtpHandler({ otp });
	const identityRoutes = createIdentityHandler({
		identity,
		authenticator: createAuthenticator({ identity, providers: [kantelSessionProvider(stores)] }),
		signIn,
	});
	/** This browser's cookie for the console's session, which a page can't read. */
	const jar = new Map<string, string>();
	const browser = {
		keepsCookies: true,
		get cookie(): string | undefined {
			return jar.size === 0 ? undefined : [...jar].map((pair) => pair.join("=")).join("; ");
		},
		set cookie(pair: string) {
			jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
		},
	};
	/** Whether the gateway that answers next is from before the cookie. */
	const gateway: { older: () => boolean } = { older: () => false };
	const requests: Request[] = [];
	/** The next answer to a path here reaches the browser only once its promise resolves. */
	const held = new Map<string, Promise<void>>();
	const arrives = async (path: string) => {
		const until = held.get(path);
		held.delete(path);
		await until;
	};
	/** Holds the next answer to `path`: `sent` once it is made, and `release` lets it go. */
	const hold = (path: string) => {
		let release = () => {};
		held.set(path, new Promise((resolve) => (release = resolve)));
		const sent = () => vi.waitFor(() => expect(held.has(path)).toBe(false));
		return { sent, release };
	};
	const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
		const sent = new Request(input, init);
		requests.push(sent);
		const path = new URL(sent.url).pathname;
		if (gateway.older()) {
			if (path === SESSION_COOKIE_PATH) return new Response("Method not allowed", { status: 405 });
			if (path.startsWith("/auth/")) return otpRoutes(sent);
			return identityRoutes(sent);
		}
		const headers = new Headers(sent.headers);
		if (sent.method !== "GET") headers.set("origin", ORIGIN);
		if (browser.cookie !== undefined) headers.set("cookie", browser.cookie);
		const request = admitConsole(new Request(sent, { headers }));
		if (request instanceof Response) return request;
		if (path.startsWith("/auth/")) {
			const answer = await otpRoutes(request);
			await arrives(path);
			for (const set of browser.keepsCookies ? answer.headers.getSetCookie() : []) {
				if (set.includes("Max-Age=0")) jar.delete(set.slice(0, set.indexOf("=")));
				else browser.cookie = set.split(";")[0] ?? "";
			}
			return answer;
		}
		if (path === "/v1/me" || path === "/v1/projects") {
			const answer = await identityRoutes(request);
			await arrives(path);
			return answer;
		}
		// The session API, for the projects' recency: no sessions yet.
		return Response.json({ items: [] });
	};
	const tokens = memoryTokens();
	const keys = memoryTokens();
	/** The console in a page of this browser; each call is a page load, or another tab. */
	const openPage = (locks = tabLocks()) => createConsoleIdentity({ baseUrl: ORIGIN, fetch, tokens, keys, locks });
	const consoleIdentity = openPage();
	const mailed = async () => {
		await Promise.all(sending.splice(0));
		return mailer.lastCodeFor(ADA) ?? "";
	};
	/** Signs Ada in on `page`, as the sign-in screen does; what it shows next is another boot. */
	const signInOn = async (page: ReturnType<typeof openPage>) => {
		const { api } = expectKind(await page.boot(), "sign-in");
		await api.start(ADA);
		await api.verify(ADA, await mailed());
	};
	return { consoleIdentity, tokens, keys, mailed, fetch, openPage, signInOn, browser, gateway, requests, hold };
}

function expectKind<K extends ConsoleBoot["kind"]>(boot: ConsoleBoot, kind: K): Extract<ConsoleBoot, { kind: K }> {
	expect(boot.kind).toBe(kind);
	return boot as Extract<ConsoleBoot, { kind: K }>;
}

describe("the console's session, out of reach of scripts", () => {
	it("trades the token for a cookie and its key, and keeps the token nowhere", async () => {
		const { openPage, signInOn, tokens, keys, browser } = await world();
		const page = openPage();
		await signInOn(page);
		const token = tokens.get() ?? "";
		const booted = expectKind(await page.boot(), "signed-in");
		expect(tokens.get()).toBeUndefined();
		expect(booted.headers()).toEqual({ [SESSION_KEY_HEADER]: keys.get() });
		expect(`${keys.get()} ${browser.cookie}`).not.toContain(token.slice(4));
		expect(booted.actor.signOut).toBeDefined();
		// A reload, and another tab.
		expectKind(await openPage().boot(), "signed-in");
	});

	it("keeps someone signed in whose token an older console stored, trading it once", async () => {
		const { openPage, signInOn, tokens, gateway, requests } = await world();
		gateway.older = () => true;
		const before = openPage();
		await signInOn(before);
		expectKind(await before.boot(), "signed-in");
		gateway.older = () => false;
		expectKind(await openPage().boot(), "signed-in");
		expect(tokens.get()).toBeUndefined();
		requests.length = 0;
		expectKind(await openPage().boot(), "signed-in");
		expect(requests.map((request) => new URL(request.url).pathname)).toEqual(["/v1/me"]);
	});

	it("keeps two tabs that trade at the same moment signed in", async () => {
		const { openPage, signInOn, tokens, gateway } = await world();
		gateway.older = () => true;
		await signInOn(openPage());
		gateway.older = () => false;
		const [one, two] = [openPage(), openPage()];
		await Promise.all([one.boot(), two.boot()]);
		expect(tokens.get()).toBeUndefined();
		expectKind(await one.boot(), "signed-in");
		expectKind(await two.boot(), "signed-in");
	});

	it("stays on the bearer with an older gateway, and in a browser that keeps no cookies", async () => {
		for (const without of ["route", "cookies"] as const) {
			const { openPage, signInOn, tokens, gateway, browser } = await world();
			if (without === "route") gateway.older = () => true;
			else browser.keepsCookies = false;
			const page = openPage();
			await signInOn(page);
			const booted = expectKind(await page.boot(), "signed-in");
			expect(booted.headers(), without).toEqual({ authorization: `Bearer ${tokens.get()}` });
			expectKind(await openPage().boot(), "signed-in");
			await booted.actor.signOut?.();
			expectKind(await page.boot(), "sign-in");
		}
	});

	it("lets someone sign in, once, while older and newer gateways answer in turn", async () => {
		const { openPage, signInOn, gateway } = await world();
		await signInOn(openPage());
		const page = openPage();
		expectKind(await page.boot(), "signed-in");
		// An older replica refuses the cookie: the page asks to sign in, and from then on every gateway takes it.
		gateway.older = () => true;
		await signInOn(page);
		// The newer one answers just long enough to trade the token for a cookie again.
		let answers = 0;
		gateway.older = () => answers++ >= 2;
		for (let count = 0; count < 3; count++) expectKind(await page.boot(), "signed-in");
	});

	it("is signed in again by a reload once the older gateway has gone", async () => {
		const { openPage, signInOn, gateway } = await world();
		const page = openPage();
		await signInOn(page);
		expectKind(await page.boot(), "signed-in");
		gateway.older = () => true;
		expectKind(await openPage().boot(), "sign-in");
		gateway.older = () => false;
		expectKind(await openPage().boot(), "signed-in");
	});

	it("signs out on the server and in the browser", async () => {
		const { openPage, signInOn, keys, browser } = await world();
		const page = openPage();
		await signInOn(page);
		const booted = expectKind(await page.boot(), "signed-in");
		const kept = { key: keys.get() ?? "", cookie: browser.cookie };
		await booted.actor.signOut?.();
		expect(keys.get()).toBeUndefined();
		expect(browser.cookie).toBeUndefined();
		// Even with both halves kept by something, the session is over.
		keys.set(kept.key, Date.now() + 60_000);
		browser.cookie = kept.cookie ?? "";
		expectKind(await openPage().boot(), "sign-in");
	});

	it("clears the cookie of a session that was ended elsewhere, and no other", async () => {
		for (const learnt of ["on a page load", "from another call"] as const) {
			const { openPage, signInOn, keys, browser, fetch } = await world();
			const page = openPage();
			await signInOn(page);
			expectKind(await page.boot(), "signed-in");
			const [ended, key] = [browser.cookie ?? "", keys.get() ?? ""];
			await fetch(`${ORIGIN}/auth/session/end`, { method: "POST", headers: { [SESSION_KEY_HEADER]: key } });
			// That answer went to another browser; this one has another console's cookie on the host name too.
			browser.cookie = ended;
			browser.cookie = "kantel_session_another-port=its-own";
			if (learnt === "from another call") page.forget();
			await signInOn(page);
			await vi.waitFor(() => expect(browser.cookie, learnt).not.toContain(ended));
			expect(browser.cookie, learnt).toContain("kantel_session_another-port=its-own");
			expectKind(await page.boot(), "signed-in");
		}
	});

	it("doesn't call someone signed out while the gateway hasn't ended their session, and ends it when asked again", async () => {
		const { openPage, signInOn, gateway, keys, browser } = await world();
		const page = openPage();
		await signInOn(page);
		const booted = expectKind(await page.boot(), "signed-in");
		const kept = { key: keys.get() ?? "", cookie: browser.cookie ?? "" };
		// A gateway from before the cookie, which can't tell whose session the key is for.
		gateway.older = () => true;
		await expect(booted.actor.signOut?.()).rejects.toThrow();
		// Nor when that gateway has since had the page ask to sign in.
		expectKind(await page.boot(), "sign-in");
		await expect(page.signOut()).rejects.toThrow();
		expect(keys.get()).toBe(kept.key);

		gateway.older = () => false;
		await page.signOut();
		expect(keys.get()).toBeUndefined();
		// Over at the server, whoever kept both halves.
		keys.set(kept.key, Date.now() + 60_000);
		browser.cookie = kept.cookie;
		expectKind(await openPage().boot(), "sign-in");
	});

	it("asks only who is signed in after a sign-in that came with its cookie, in the organisation they chose", async () => {
		const { signInOn, openPage, requests, fetch, tokens, keys } = await world();
		await signInOn(openPage());
		const choice = memoryChoice();
		const page = createConsoleIdentity({ baseUrl: ORIGIN, fetch, tokens, keys, choice });
		const organisationId = expectKind(await openPage().boot(), "signed-in").me.organisationId;
		await openPage().signOut();
		await signInOn(page);
		choice.set(organisationId);
		requests.length = 0;
		expect(expectKind(await page.boot(), "signed-in").me.organisationId).toBe(organisationId);
		expect(requests.map((request) => new URL(request.url).pathname)).toEqual(["/v1/me"]);
		expect(requests[0]?.headers.get("kantel-organisation")).toBe(organisationId);
		expect(requests[0]?.headers.has("authorization")).toBe(false);
		expect(tokens.get()).toBeUndefined();
	});

	it("trades the session of a gateway that signs in without a key", async () => {
		const { signInOn, openPage, requests, fetch, tokens, keys } = await world();
		const keyless = async (input: RequestInfo | URL, init?: RequestInit) => {
			const answer = await fetch(input, init);
			if (!String(input).endsWith("/auth/otp/verify")) return answer;
			const { key: _key, ...body } = (await answer.json()) as Record<string, unknown>;
			return Response.json(body);
		};
		const page = createConsoleIdentity({ baseUrl: ORIGIN, fetch: keyless, tokens, keys });
		await signInOn(page);
		requests.length = 0;
		expectKind(await page.boot(), "signed-in");
		expect(requests.map((request) => new URL(request.url).pathname)).toEqual([SESSION_COOKIE_PATH, "/v1/me"]);
		expect(tokens.get()).toBeUndefined();
		expectKind(await openPage().boot(), "signed-in");
	});

	it("never falls back to the last person's session once another's token is refused", async () => {
		const { openPage, signInOn, tokens, keys } = await world();
		const page = openPage();
		await signInOn(page);
		expectKind(await page.boot(), "signed-in");
		expect(keys.get()).toBeDefined();
		tokens.set("kts_someone-else-now-signed-out", Date.now() + 60_000);
		expectKind(await openPage().boot(), "sign-in");
		expectKind(await openPage().boot(), "sign-in");
	});
});

/** No locks, as in a page over plain http: each change takes its turn at once. */
const NO_LOCKS: Pick<LockManager, "request"> = {
	request: ((_name: string, _options: LockOptions, run: () => Promise<unknown>) => run()) as LockManager["request"],
};

describe("two tabs changing the session at once", () => {
	const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
	const both = [
		["with the browser's locks", tabLocks],
		["without locks", () => NO_LOCKS],
	] as const;

	it.each(both)("keeps the newer sign-in when an older session's trade ends late, %s", async (_, locksOf) => {
		const { openPage, signInOn, hold, mailed, tokens, keys } = await world();
		const locks = locksOf();
		const { api } = expectKind(await openPage(locks).boot(), "sign-in");
		await signInOn(openPage(locks));
		const older = tokens.get();
		const answer = hold("/v1/me");
		const trading = openPage(locks).boot();
		await answer.sent();
		// Signed out and in again in another tab, before the first hears who it is.
		const again = openPage(locks)
			.signOut()
			.then(async () => {
				await api.start(ADA);
				await api.verify(ADA, await mailed());
			});
		await settled();
		answer.release();
		await Promise.all([trading, again]);
		expect(tokens.get()).toMatch(/^kts_/);
		expect(tokens.get()).not.toBe(older);
		expectKind(await openPage(locks).boot(), "signed-in");
		expect(tokens.get()).toBeUndefined();
		expect(keys.get()).toBeDefined();
	});

	it.each(both)("keeps the newer sign-in when an older one's sign-out ends late, %s", async (_, locksOf) => {
		const { openPage, signInOn, hold, mailed, browser } = await world();
		const locks = locksOf();
		const { api } = expectKind(await openPage(locks).boot(), "sign-in");
		await signInOn(openPage(locks));
		expectKind(await openPage(locks).boot(), "signed-in");
		const answer = hold("/auth/session/end");
		const out = openPage(locks).signOut();
		await answer.sent();
		await api.start(ADA);
		const again = api.verify(ADA, await mailed()).then(() => openPage(locks).boot());
		await settled();
		answer.release();
		await out;
		expectKind(await again, "signed-in");
		expect(browser.cookie).toBeDefined();
		expectKind(await openPage(locks).boot(), "signed-in");
	});

	it.each(both)("keeps the newer sign-in when an older one's cookie arrives late, %s", async (_, locksOf) => {
		const { openPage, signInOn, hold, mailed, tokens } = await world();
		const locks = locksOf();
		const { api } = expectKind(await openPage(locks).boot(), "sign-in");
		await signInOn(openPage(locks));
		// Another page than the one signed in on, so it has the token alone, and trades it.
		const older = hold(SESSION_COOKIE_PATH);
		const trading = openPage(locks).boot();
		await older.sent();
		await api.start(ADA);
		const again = api.verify(ADA, await mailed()).then(() => openPage(locks).boot());
		await settled();
		older.release();
		await trading;
		expectKind(await again, "signed-in");
		// Its cookie is the one that counts, on every page from here.
		expect(tokens.get()).toBeUndefined();
		expectKind(await openPage(locks).boot(), "signed-in");
	});

	it("is whoever signed in meanwhile when an older session is refused late", async () => {
		const { openPage, signInOn, hold, tokens } = await world();
		await signInOn(openPage());
		const newer = tokens.get() ?? "";
		tokens.set("kts_over-long-ago", Date.now() + 60_000);
		const answer = hold("/v1/me");
		const page = openPage();
		const booting = page.boot();
		await answer.sent();
		tokens.set(newer, Date.now() + 60_000);
		answer.release();
		expectKind(await booting, "signed-in");
	});

	it("goes ahead when another tab never finishes", async () => {
		const { signInOn, fetch, tokens, keys } = await world();
		const stuck = (async (_name: string, { signal }: LockOptions) => {
			expect(signal).toBeDefined();
			throw new DOMException("waited too long", "TimeoutError");
		}) as LockManager["request"];
		const page = createConsoleIdentity({ baseUrl: ORIGIN, fetch, tokens, keys, locks: { request: stuck } });
		await signInOn(page);
		expectKind(await page.boot(), "signed-in");
		await page.signOut();
		expectKind(await page.boot(), "sign-in");
	});
});

describe("a session kept under its name before the rename", () => {
	const browserStorage = () => {
		const items = new Map<string, string>();
		return {
			get length() {
				return items.size;
			},
			key: (index: number) => [...items.keys()][index] ?? null,
			getItem: (key: string) => items.get(key) ?? null,
			setItem: (key: string, value: string) => void items.set(key, value),
			removeItem: (key: string) => void items.delete(key),
			clear: () => items.clear(),
		} satisfies Storage;
	};
	const names = ["harbour.console.session", "kantel.console.session"];

	it("goes from both names once it is traded, and stays while it can't be", async () => {
		const { openPage, signInOn, tokens, fetch, gateway } = await world();
		await signInOn(openPage());
		const storage = browserStorage();
		storage.setItem(names[0] ?? "", JSON.stringify({ token: tokens.get(), expiresAt: Date.now() + 60_000 }));
		storage.setItem("harbour.console.sidebar", "narrow");
		/** A page load: what an older console kept is moved first. */
		const load = () => {
			moveLegacyKeys(storage);
			return createConsoleIdentity({
				baseUrl: ORIGIN,
				fetch,
				tokens: storageTokens(storage),
				keys: storageKeys(storage),
			}).boot();
		};
		gateway.older = () => true;
		expectKind(await load(), "signed-in");
		expect(names.map((name) => storage.getItem(name) !== null)).toEqual([true, true]);
		gateway.older = () => false;
		for (let loads = 0; loads < 2; loads += 1) {
			expectKind(await load(), "signed-in");
			expect(names.map((name) => storage.getItem(name))).toEqual([null, null]);
		}
		moveLegacyKeys(storage);
		expect(names.map((name) => storage.getItem(name))).toEqual([null, null]);
		expect(storage.getItem("harbour.console.sidebar")).toBe("narrow");
	});
});

describe("the console's sign-in", () => {
	it("asks for an email code after a 401 that names it, then knows who is signed in", async () => {
		const { consoleIdentity, tokens, mailed } = await world();
		const signIn = expectKind(await consoleIdentity.boot(), "sign-in");

		// The screen's flow, on the routes the console calls.
		const flow = createSignInFlow({ api: signIn.api });
		flow.setEmail(ADA);
		await flow.requestCode();
		flow.setCode(await mailed());
		await flow.verify();
		expect(flow.getState().step).toBe("signed-in");
		expect(tokens.get()).toMatch(/^kts_/);

		const booted = expectKind(await consoleIdentity.boot(), "signed-in");
		expect(booted.actor).toMatchObject({ name: "Ada Lovelace", email: ADA, stubbed: false });
		expect(booted.actor.signOut).toBeDefined();
		expect(booted.me.method).toBe("harbour_session");
	});

	it("signs out: the session ends at the server and the next boot asks again", async () => {
		const { consoleIdentity, tokens, mailed } = await world();
		const signIn = expectKind(await consoleIdentity.boot(), "sign-in");
		await signIn.api.start(ADA);
		await signIn.api.verify(ADA, await mailed());
		const token = tokens.get();
		const booted = expectKind(await consoleIdentity.boot(), "signed-in");
		await booted.actor.signOut?.();
		expect(tokens.get()).toBeUndefined();
		// The old token no longer works, even if something kept it.
		tokens.set(token ?? "", Date.now() + 60_000);
		expectKind(await consoleIdentity.boot(), "sign-in");
		expect(tokens.get()).toBeUndefined();
	});

	it("drops a token the server no longer takes", async () => {
		const { consoleIdentity, tokens } = await world();
		tokens.set("kts_not-a-session", Date.now() + 60_000);
		expectKind(await consoleIdentity.boot(), "sign-in");
		expect(tokens.get()).toBeUndefined();
	});

	it("doesn't offer an email code where Access signs people in", async () => {
		const { consoleIdentity } = await world(["cloudflare_access"]);
		expect(await consoleIdentity.boot()).toEqual({ kind: "signed-out", methods: ["cloudflare_access"] });
	});

	it("doesn't offer an email code where the deployment named no way in", async () => {
		const { consoleIdentity } = await world([]);
		expect(await consoleIdentity.boot()).toEqual({ kind: "signed-out", methods: [] });
	});

	it("asks someone in two organisations which to act in, sends it, and forgets it on sign-out", async () => {
		const identity = createMemoryIdentity();
		const ada = await identity.createUser(bootstrap, { name: "Ada Lovelace", email: ADA });
		const bob = await identity.createUser(bootstrap, { name: "Bob", email: "bob@kantel.test" });
		const personal = await identity.createOrganisation(bootstrap, {
			name: "Personal",
			admin: { kind: "user", userId: ada.id },
		});
		const team = await identity.createOrganisation(bootstrap, {
			name: "Team",
			admin: { kind: "user", userId: bob.id },
		});
		const foreign = await identity.createOrganisation(bootstrap, {
			name: "Foreign",
			admin: { kind: "user", userId: bob.id },
		});
		await identity.grantRole(
			{ actor: { kind: "human", userId: bob.id }, organisationId: team.id },
			{ principal: { kind: "user", userId: ada.id }, role: "viewer" },
		);
		const stores = createMemoryOtpStores();
		const mailer = new MemoryOtpMailer();
		const sending: Promise<unknown>[] = [];
		const otp = createEmailOtp({ identity, ...stores, mailer, defer: (work) => sending.push(work) });
		const otpRoutes = createOtpHandler({ otp });
		const identityRoutes = createIdentityHandler({
			identity,
			authenticator: createAuthenticator({ identity, providers: [kantelSessionProvider(stores)] }),
			signIn: ["email_otp"],
		});
		const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			return new URL(request.url).pathname.startsWith("/auth/") ? otpRoutes(request) : identityRoutes(request);
		};
		const tokens = memoryTokens();
		const choice = memoryChoice();
		const consoleIdentity = createConsoleIdentity({ baseUrl: ORIGIN, fetch, tokens, keys: memoryTokens(), choice });
		const signIn = expectKind(await consoleIdentity.boot(), "sign-in");
		await signIn.api.start(ADA);
		await Promise.all(sending.splice(0));
		await signIn.api.verify(ADA, mailer.lastCodeFor(ADA) ?? "");

		const asked = expectKind(await consoleIdentity.boot(), "choose-organisation");
		expect(asked.organisations.map((organisation) => organisation.name)).toEqual(["Personal", "Team"]);
		asked.choose(team.id);
		const booted = expectKind(await consoleIdentity.boot(), "signed-in");
		expect(booted.me.organisationId).toBe(team.id);
		expect(booted.headers()).toEqual({ authorization: `Bearer ${tokens.get()}`, "kantel-organisation": team.id });

		// One that isn't theirs (or no longer is) is dropped, and they're asked again.
		choice.set(foreign.id);
		expectKind(await consoleIdentity.boot(), "choose-organisation");
		expect(choice.get()).toBeUndefined();
		choice.set(personal.id);
		expect(expectKind(await consoleIdentity.boot(), "signed-in").me.organisationId).toBe(personal.id);

		await consoleIdentity.signOut();
		expect(choice.get()).toBeUndefined();
	});

	it("sends a sign-in's preference writes as that sign-in only: one queued past sign-out is never sent as the next person", async () => {
		const identity = createMemoryIdentity();
		const GRACE = "grace@kantel.test";
		for (const [name, email] of [
			["Ada Lovelace", ADA],
			["Grace Hopper", GRACE],
		] as const) {
			const user = await identity.createUser(bootstrap, { name, email });
			await identity.createOrganisation(bootstrap, { name, admin: { kind: "user", userId: user.id } });
		}
		const stores = createMemoryOtpStores();
		const mailer = new MemoryOtpMailer();
		const sending: Promise<unknown>[] = [];
		const otp = createEmailOtp({ identity, ...stores, mailer, defer: (work) => sending.push(work) });
		const otpRoutes = createOtpHandler({ otp });
		const identityRoutes = createIdentityHandler({
			identity,
			authenticator: createAuthenticator({ identity, providers: [kantelSessionProvider(stores)] }),
			signIn: ["email_otp"],
		});
		// Preference writes wait until the test lets each one through, as a slow network would hold them.
		const patches: { bearer: string | null; body: string }[] = [];
		const held: (() => void)[] = [];
		const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			if (new URL(request.url).pathname.startsWith("/auth/")) return otpRoutes(request);
			if (request.method === "PATCH") {
				patches.push({ bearer: request.headers.get("authorization"), body: await request.clone().text() });
				await new Promise<void>((release) => held.push(release));
			}
			return identityRoutes(request);
		};
		const tokens = memoryTokens();
		const consoleIdentity = createConsoleIdentity({ baseUrl: ORIGIN, fetch, tokens, keys: memoryTokens() });
		const signInAs = async (email: string) => {
			const signIn = expectKind(await consoleIdentity.boot(), "sign-in");
			await signIn.api.start(email);
			await Promise.all(sending.splice(0));
			await signIn.api.verify(email, mailer.lastCodeFor(email) ?? "");
			return { boot: expectKind(await consoleIdentity.boot(), "signed-in"), bearer: `Bearer ${tokens.get()}` };
		};
		const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

		const ada = await signInAs(ADA);
		const failed: unknown[] = [];
		const save = orderedSaves(
			(theme) => ada.boot.setPreferences({ theme }),
			(error) => failed.push(error),
		);
		save("light"); // in flight, held
		save("dark"); // queued behind it
		await settle();
		expect(patches).toEqual([{ bearer: ada.bearer, body: JSON.stringify({ theme: "light" }) }]);

		// Ada signs out and Grace signs in before Ada's first write answers.
		await ada.boot.actor.signOut?.();
		const grace = await signInAs(GRACE);
		held.shift()?.();
		await vi.waitFor(() => expect(failed).toHaveLength(2));
		// Ada's queued choice was dropped, not sent with Grace's session.
		expect(patches.map((patch) => patch.bearer)).toEqual([ada.bearer]);
		expect(expectKind(await consoleIdentity.boot(), "signed-in").me.preferences).toEqual({});

		// Grace's own writes go out as her.
		const now = expectKind(await consoleIdentity.boot(), "signed-in");
		const saving = now.setPreferences({ theme: "light" });
		await settle();
		held.shift()?.();
		expect(await saving).toEqual({ theme: "light" });
		expect(patches.at(-1)?.bearer).toBe(grace.bearer);
		// And an ended boot refuses without sending.
		await expect(grace.boot.setPreferences({ theme: "dark" })).rejects.toThrow("ended");
		expect(patches).toHaveLength(2);
	});

	it("fails the boot, rather than asking to sign in, when Kantel can't be reached", async () => {
		const consoleIdentity = createConsoleIdentity({
			baseUrl: ORIGIN,
			fetch: () => Promise.reject(new TypeError("offline")),
			tokens: memoryTokens(),
			keys: memoryTokens(),
		});
		await expect(consoleIdentity.boot()).rejects.toMatchObject({ code: "unavailable" });
	});
});

/** A page whose address the console reads and rewrites. */
function landingAt(search: string): LandingPage & { readonly current: () => string } {
	let now = search;
	return {
		search: () => now,
		replaceSearch: (next) => {
			now = next;
		},
		current: () => now,
	};
}

describe("the console's sign-in with GitHub and Google", () => {
	async function providerWorld(signIn: readonly SignInMethod[] = ["email_otp", "github", "google"]) {
		const identity = createMemoryIdentity();
		const ada = await identity.createUser(bootstrap, { name: "Ada Lovelace", email: ADA });
		await identity.createOrganisation(bootstrap, { name: "Kantel", admin: { kind: "user", userId: ada.id } });
		const stores = createMemoryOtpStores();
		const oauth = createMockOAuth();
		const providers = createOAuthSignIn({
			clients: oauth.clients,
			publicUrl: ORIGIN,
			identity,
			sessions: stores.sessions,
			fetch: oauth.fetch,
			endpoints: oauth.endpoints,
		});
		const identityRoutes = createIdentityHandler({
			identity,
			authenticator: createAuthenticator({ identity, providers: [kantelSessionProvider(stores)] }),
			signIn,
		});
		// The browser: its cookies go with each request to the origin, and what the gateway sets is kept.
		const jar = new MockCookieJar();
		/** Whether the gateway gives a page its session's key as it signs it in, and takes it. */
		const keyed = { on: true };
		const paths: string[] = [];
		const gateway = async (request: Request) => {
			const path = new URL(request.url).pathname;
			if (providers.handles(path)) return providers.fetch(request);
			if (path === "/v1/me" || path === "/v1/projects") return identityRoutes(request);
			return Response.json({ items: [] });
		};
		const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			paths.push(new URL(request.url).pathname);
			const headers = new Headers(request.headers);
			const cookie = jar.header();
			if (cookie !== undefined) headers.set("cookie", cookie);
			if (keyed.on && request.method !== "GET") headers.set("origin", ORIGIN);
			const sent = new Request(request, { headers });
			const admitted = keyed.on ? admitConsole(sent) : sent;
			const response = admitted instanceof Response ? admitted : await gateway(admitted);
			jar.take(response);
			return response;
		};
		return { oauth, jar, gateway, fetch, keyed, paths };
	}

	it("offers each provider the 401 names, as a link to its start", async () => {
		const { fetch } = await providerWorld();
		const consoleIdentity = createConsoleIdentity({
			baseUrl: ORIGIN,
			fetch,
			tokens: memoryTokens(),
			keys: memoryTokens(),
		});
		const signIn = expectKind(await consoleIdentity.boot(), "sign-in");
		expect(signIn.emailCode).toBe(true);
		expect(signIn.providers).toEqual([
			{ provider: "github", href: `${ORIGIN}/auth/oauth/github/start` },
			{ provider: "google", href: `${ORIGIN}/auth/oauth/google/start` },
		]);
		expect(signIn.providerProblem).toBeUndefined();
	});

	it("shows the sign-in screen with providers alone when codes are off", async () => {
		const { fetch } = await providerWorld(["github"]);
		const signIn = expectKind(
			await createConsoleIdentity({ baseUrl: ORIGIN, fetch, tokens: memoryTokens(), keys: memoryTokens() }).boot(),
			"sign-in",
		);
		expect(signIn.emailCode).toBe(false);
		expect(signIn.providers.map((link) => link.provider)).toEqual(["github"]);
	});

	it.each([
		["with its cookie", true],
		["as a bearer from an older gateway", false],
	])("picks up the session the provider's sign-in left, once, %s", async (_, withKey) => {
		const { oauth, jar, gateway, fetch, keyed, paths } = await providerWorld();
		keyed.on = withKey;
		const { landing } = await mockOAuthSignIn(gateway, {
			origin: ORIGIN,
			provider: "github",
			oauth,
			account: { id: 1, login: "ada", emails: [{ email: ADA, primary: true, verified: true }] },
			jar,
		});
		const page = landingAt(`${landing.search}&tab=keys`);
		const [tokens, keys] = [memoryTokens(), memoryTokens()];
		const consoleIdentity = createConsoleIdentity({ baseUrl: ORIGIN, fetch, tokens, keys, landing: page });
		expect(page.current()).toBe("?tab=keys");
		// What goes beside the boot has the session to go with.
		const beside = consoleIdentity.landed().then(consoleIdentity.headers);
		const booted = expectKind(await consoleIdentity.boot(), "signed-in");
		expect(booted.actor).toMatchObject({ name: "Ada Lovelace", email: ADA });
		expect((await beside).authorization).toMatch(/^Bearer kts_/);
		if (withKey) {
			expect(paths).toEqual(["/auth/oauth/session", "/v1/me"]);
			expect(tokens.get()).toBeUndefined();
			expect(booted.headers()).toEqual({ [SESSION_KEY_HEADER]: keys.get() });
		} else {
			expect(tokens.get()).toMatch(/^kts_/);
			expect(jar.header()).toBeUndefined();
		}
		// A reload doesn't ask again.
		expect(expectKind(await consoleIdentity.boot(), "signed-in").actor.email).toBe(ADA);
		expect(paths.filter((path) => path === "/auth/oauth/session")).toHaveLength(1);
	});

	it("says the sign-in lapsed when there is no session to pick up", async () => {
		const { fetch } = await providerWorld();
		const page = landingAt("?signed_in=google");
		const consoleIdentity = createConsoleIdentity({
			baseUrl: ORIGIN,
			fetch,
			tokens: memoryTokens(),
			keys: memoryTokens(),
			landing: page,
		});
		const signIn = expectKind(await consoleIdentity.boot(), "sign-in");
		expect(signIn.providerProblem).toEqual({ error: "state_mismatch", provider: "google" });
		expect(page.current()).toBe("");
		// Said once: the next boot asks plainly.
		expect(expectKind(await consoleIdentity.boot(), "sign-in").providerProblem).toBeUndefined();
	});

	it("says why a provider's sign-in failed", async () => {
		const { fetch } = await providerWorld();
		const page = landingAt("?sign_in_error=unverified_email&provider=github");
		const signIn = expectKind(
			await createConsoleIdentity({
				baseUrl: ORIGIN,
				fetch,
				tokens: memoryTokens(),
				keys: memoryTokens(),
				landing: page,
			}).boot(),
			"sign-in",
		);
		expect(signIn.providerProblem).toEqual({ error: "unverified_email", provider: "github" });
		expect(page.current()).toBe("");
	});

	it("leaves an address that names nothing Kantel knows as it is", () => {
		for (const search of ["", "?tab=keys", "?signed_in=gitlab", "?sign_in_error=<script>"]) {
			const page = landingAt(search);
			expect(takeProviderLanding(page), search).toBeUndefined();
			expect(page.current()).toBe(search);
		}
		expect(takeProviderLanding(landingAt("?sign_in_error=failed&provider=gitlab"))).toEqual({
			kind: "failed",
			problem: { error: "failed" },
		});
	});
});

describe("the session token store", () => {
	it("says a session ran out as the page loads, but not of one still good, a newer one to pick up, or none kept", () => {
		const items = new Map<string, string>();
		const storage = {
			getItem: (key: string) => items.get(key) ?? null,
			setItem: (key: string, value: string) => void items.set(key, value),
			removeItem: (key: string) => void items.delete(key),
		} as Storage;
		let now = 1_000;
		const lapsed = (search = "") =>
			createConsoleIdentity({
				tokens: storageTokens(storage, () => now),
				keys: storageKeys(storage, () => now),
				landing: landingAt(search),
			}).lapsed;
		// It may be signed in all the same, by a cookie of Access's that no script can read.
		expect(lapsed()).toBe(false);
		storageKeys(storage).set("key", 2_000);
		expect(lapsed()).toBe(false);
		now = 2_000;
		expect(lapsed("?signed_in=github")).toBe(false);
		storageKeys(storage).set("key", 2_000);
		expect(lapsed()).toBe(true);
	});

	it("keeps the token until it expires, and drops what it can't read", () => {
		let now = 1000;
		const items = new Map<string, string>();
		const storage = {
			getItem: (key: string) => items.get(key) ?? null,
			setItem: (key: string, value: string) => items.set(key, value),
			removeItem: (key: string) => items.delete(key),
		} as unknown as Storage;
		const tokens = storageTokens(storage, () => now);
		tokens.set("kts_a", 2000);
		expect(tokens.get()).toBe("kts_a");
		now = 2000;
		expect(tokens.get()).toBeUndefined();
		expect(items.size).toBe(0);
		items.set("kantel.console.session", "{not json");
		expect(tokens.get()).toBeUndefined();
		expect(items.size).toBe(0);
	});
});
