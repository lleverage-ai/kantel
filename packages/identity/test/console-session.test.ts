// The console's session in two halves, an HttpOnly cookie and the page's key: what puts them back together, and that
// neither half, nor anyone else's, does anything.
import { SESSION_COOKIE_PATH, SESSION_KEY_HEADER } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import {
	admitConsole,
	clearSessionCookies,
	SESSION_COOKIE,
	setSessionCookie,
	splitSession,
} from "../src/console-session.ts";

const CONSOLE = "https://app.kantel.test";
const PORT_PAGE = "https://5173-k7xq2m.ports.kantel.test";
/** What a session's cookie may be called. */
const NAME = `${SESSION_COOKIE}_x1`;
const TOKEN = `kts_${"Ab3-_x9Q".repeat(5)}Zz0`;
const OTHER = `kts_${"q7Lm_-2R".repeat(5)}Aa1`;

const halves = async (token = TOKEN) => {
	const split = await splitSession(token);
	if (split === undefined) throw new Error("not split");
	return split;
};

/** What the rest of the gateway sees: the bearer, `undefined` for none, or the refusal's status. */
function admitted(headers: Record<string, string>, method = "GET", url = `${CONSOLE}/v1/me`) {
	const answer = admitConsole(new Request(url, { method, headers }));
	return answer instanceof Response ? answer.status : (answer.headers.get("authorization") ?? undefined);
}

describe("splitSession", () => {
	it("gives halves that don't hold the token, the same ones each time", async () => {
		const { cookie, key } = await halves();
		for (const half of [cookie, key]) {
			expect(half).not.toContain(TOKEN.slice(4, 12));
			expect(atob(half.replace(/-/g, "+").replace(/_/g, "/"))).not.toContain(TOKEN.slice(4, 12));
		}
		expect(await halves()).toEqual({ cookie, key });
	});

	it("splits a session from before the rename, and nothing but a session", async () => {
		expect(await splitSession(TOKEN.replace("kts_", "hbs_"))).toBeDefined();
		expect(await splitSession("ksk_an-api-key")).toBeUndefined();
		expect(await splitSession(`kts_${"a".repeat(80)}`)).toBeUndefined();
	});
});

describe("a session's cookie", () => {
	const nameOf = (set: string) => set.slice(0, set.indexOf("="));

	it("is set and cleared under a name no other session's has", async () => {
		const [one, two] = [await halves(), await halves(OTHER)];
		const set = [one, two].map(({ cookie }) => setSessionCookie(cookie, { secure: true, maxAgeSeconds: 60 }));
		expect(nameOf(set[0] ?? "")).not.toBe(nameOf(set[1] ?? ""));
		expect(nameOf(set[0] ?? "")).toMatch(/^__Host-kantel_session_[\w-]{12}$/);
		const cleared = await clearSessionCookies(TOKEN);
		expect(cleared.map(nameOf)).toEqual([nameOf(set[0] ?? ""), nameOf(set[0] ?? "").replace("__Host-", "")]);
		// Both are sent: each page's key finds its own.
		const cookie = set.map((value) => value.split(";")[0]).join("; ");
		expect(admitted({ cookie, [SESSION_KEY_HEADER]: one.key })).toBe(`Bearer ${TOKEN}`);
		expect(admitted({ cookie, [SESSION_KEY_HEADER]: two.key })).toBe(`Bearer ${OTHER}`);
	});

	it("has none to clear for what isn't a session", async () => {
		expect(await clearSessionCookies("ksk_an-api-key")).toEqual([]);
	});
});

describe("admitConsole", () => {
	it("makes the bearer from both halves, over https and over plain http", async () => {
		const { cookie, key } = await halves();
		for (const name of [`__Host-${NAME}`, NAME]) {
			const headers = { cookie: `a=1; ${name}=${cookie}`, [SESSION_KEY_HEADER]: key };
			expect(admitted(headers), name).toBe(`Bearer ${TOKEN}`);
			expect(admitted({ ...headers, origin: CONSOLE }, "POST"), name).toBe(`Bearer ${TOKEN}`);
		}
	});

	it("makes nothing of one half, or of halves of two sessions", async () => {
		const { cookie, key } = await halves();
		const other = await halves(OTHER);
		const name = `__Host-${NAME}`;
		expect(admitted({ cookie: `${name}=${cookie}` })).toBeUndefined();
		expect(admitted({ [SESSION_KEY_HEADER]: key })).toBeUndefined();
		expect(admitted({ cookie: `${name}=${cookie}`, [SESSION_KEY_HEADER]: other.key })).toBeUndefined();
		expect(admitted({ cookie: `${name}=${TOKEN}`, [SESSION_KEY_HEADER]: key })).toBeUndefined();
		for (const junk of ["", "%", "a", "=".repeat(9), "A".repeat(5000)]) {
			expect(admitted({ cookie: `${name}=${junk}`, [SESSION_KEY_HEADER]: key }), junk).toBeUndefined();
			expect(admitted({ cookie: `${name}=${cookie}`, [SESSION_KEY_HEADER]: junk }), junk).toBeUndefined();
		}
		// Halves made up to join into something no header can hold.
		const [made, zeros] = [btoa("kts_\n\n\n\n\n"), btoa("\0".repeat(9))];
		expect(admitted({ cookie: `${name}=${made}`, [SESSION_KEY_HEADER]: zeros })).toBeUndefined();
	});

	it("isn't misled by a cookie another name on the site planted", async () => {
		const { cookie, key } = await halves();
		const planted = (await halves(OTHER)).cookie;
		const both = `${NAME}=${planted}; ${NAME}=${cookie}; ${SESSION_COOKIE}_other=${planted}`;
		expect(admitted({ cookie: both, [SESSION_KEY_HEADER]: key })).toBe(`Bearer ${TOKEN}`);
	});

	it("refuses both halves from anywhere but the console, reads included", async () => {
		const { cookie, key } = await halves();
		const headers = { cookie: `__Host-${NAME}=${cookie}`, [SESSION_KEY_HEADER]: key };
		for (const method of ["GET", "HEAD", "OPTIONS", "POST", "DELETE"]) {
			expect(admitted({ ...headers, "sec-fetch-site": "same-site" }, method), method).toBe(403);
			expect(admitted({ ...headers, "sec-fetch-site": "cross-site" }, method), method).toBe(403);
			expect(admitted({ ...headers, origin: PORT_PAGE }, method), method).toBe(403);
			expect(admitted({ ...headers, origin: "null" }, method), method).toBe(403);
		}
		expect(admitted(headers, "POST")).toBe(403);
	});

	it("judges a request with an Authorization header by that alone", async () => {
		const { cookie, key } = await halves();
		const headers = { cookie: `__Host-${NAME}=${cookie}`, [SESSION_KEY_HEADER]: key };
		expect(admitted({ ...headers, authorization: "Bearer ksk_x" })).toBe("Bearer ksk_x");
		expect(admitted({ ...headers, authorization: "Bearer ksk_x", origin: PORT_PAGE }, "POST")).toBe("Bearer ksk_x");
	});

	it("lets only the console's own page trade a bearer for the cookie", async () => {
		const url = `${CONSOLE}${SESSION_COOKIE_PATH}`;
		const authorization = `Bearer ${TOKEN}`;
		expect(admitted({ authorization, origin: CONSOLE }, "POST", url)).toBe(authorization);
		expect(admitted({ authorization, origin: PORT_PAGE }, "POST", url)).toBe(403);
		expect(admitted({ authorization, origin: CONSOLE, "sec-fetch-site": "same-site" }, "POST", url)).toBe(403);
	});
});
