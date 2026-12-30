// The console's session in two halves, an HttpOnly cookie and the page's key: what puts them back together, and that
// neither half, nor anyone else's, does anything.
import { SESSION_COOKIE_PATH, SESSION_KEY_HEADER } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { admitConsole, SESSION_COOKIE, splitSession } from "../src/console-session.ts";

const CONSOLE = "https://app.kantel.test";
const PORT_PAGE = "https://5173-k7xq2m.ports.kantel.test";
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

describe("admitConsole", () => {
	it("makes the bearer from both halves, over https and over plain http", async () => {
		const { cookie, key } = await halves();
		for (const name of [`__Host-${SESSION_COOKIE}`, SESSION_COOKIE]) {
			const headers = { cookie: `a=1; ${name}=${cookie}`, [SESSION_KEY_HEADER]: key };
			expect(admitted(headers), name).toBe(`Bearer ${TOKEN}`);
			expect(admitted({ ...headers, origin: CONSOLE }, "POST"), name).toBe(`Bearer ${TOKEN}`);
		}
	});

	it("makes nothing of one half, or of halves of two sessions", async () => {
		const { cookie, key } = await halves();
		const other = await halves(OTHER);
		const name = `__Host-${SESSION_COOKIE}`;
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
		const both = `${SESSION_COOKIE}=${planted}; ${SESSION_COOKIE}=${cookie}; ${SESSION_COOKIE}=${planted}`;
		expect(admitted({ cookie: both, [SESSION_KEY_HEADER]: key })).toBe(`Bearer ${TOKEN}`);
	});

	it("refuses both halves from anywhere but the console, reads included", async () => {
		const { cookie, key } = await halves();
		const headers = { cookie: `__Host-${SESSION_COOKIE}=${cookie}`, [SESSION_KEY_HEADER]: key };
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
		const headers = { cookie: `__Host-${SESSION_COOKIE}=${cookie}`, [SESSION_KEY_HEADER]: key };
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
