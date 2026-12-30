/**
 * The console's session, kept where a script in the page can't read it.
 *
 * A Kantel session (`kts_…`) is a bearer, and whoever has it is the person until it expires. So the console trades it
 * (`POST SESSION_COOKIE_PATH`) for two halves, neither any use alone: an HttpOnly cookie the browser keeps, and a key
 * the page keeps and sends in `SESSION_KEY_HEADER`. `admitConsole` puts them back together into the bearer, before
 * anything else in the gateway sees the request, so nothing past it reads a session from a cookie.
 *
 * Why two halves and not the token in a cookie: a browser sends a cookie on its own, and to every port of the host
 * name, whatever is listening there (a sandbox's server forwarded to `localhost` beside a console on `localhost`).
 * With the key needed too:
 *
 * - No other origin can act as the person, a sandbox's page on a sibling name included: it doesn't know the key, and
 *   can't send the header without a CORS preflight, which the gateways never grant. `crossSiteReason` refuses it as
 *   well by `Origin` and `Sec-Fetch-Site`.
 * - No WebSocket is ever opened by the cookie: a browser can't put a header on one. They keep their tickets.
 * - A server that is sent the cookie learns nothing it can use.
 * - A planted cookie neither signs anyone in nor hides the real one: only the half that fits the key counts, so both
 *   names (`__Host-` over https, bare over plain http) can be read whatever scheme the request seems to have.
 *
 * The key is a digest of the token and the cookie is the token XOR that digest, so nothing new is stored, and two tabs
 * trading the same token at once get the same halves.
 */
import { SESSION_KEY_HEADER } from "@kantel/contracts";
import { clearConsoleCookie, consoleCookieName, cookieValues, setConsoleCookie } from "./cookies.ts";
import { type CrossSiteOptions, crossSiteRefusal } from "./csrf.ts";
import { isSessionToken } from "./otp.ts";

export const SESSION_COOKIE = "kantel_session";

/** SHA-512's length: the longest token that can be split. A `kts_` token is 47. */
const MAX_TOKEN_BYTES = 64;

async function keyOf(token: Uint8Array): Promise<Uint8Array> {
	const label = new TextEncoder().encode("kantel console session key\n");
	const input = new Uint8Array(label.length + token.length);
	input.set(label);
	input.set(token, label.length);
	return new Uint8Array(await crypto.subtle.digest("SHA-512", input)).slice(0, token.length);
}

const xor = (a: Uint8Array, b: Uint8Array): Uint8Array => a.map((byte, index) => byte ^ (b[index] ?? 0));

function toBase64url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function fromBase64url(value: string): Uint8Array | undefined {
	if (!/^[A-Za-z0-9_-]{1,96}$/.test(value)) return undefined;
	try {
		return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
	} catch {
		return undefined;
	}
}

/** `token`'s two halves, or undefined for one that can't be split. */
export async function splitSession(
	token: string,
): Promise<{ readonly cookie: string; readonly key: string } | undefined> {
	const bytes = new TextEncoder().encode(token);
	if (!isSessionToken(token) || bytes.length > MAX_TOKEN_BYTES) return undefined;
	const key = await keyOf(bytes);
	return { cookie: toBase64url(xor(bytes, key)), key: toBase64url(key) };
}

/** The token `cookie` and `key` are the halves of, or undefined when what they make isn't one. */
function joinSession(cookie: string, key: string): string | undefined {
	const half = fromBase64url(cookie);
	const keyBytes = fromBase64url(key);
	if (half === undefined || keyBytes === undefined || half.length !== keyBytes.length) return undefined;
	const token = new TextDecoder().decode(xor(half, keyBytes));
	return isSessionToken(token) && /^[\w-]+$/.test(token) ? token : undefined;
}

/**
 * A request to the console's origin, as the rest of the gateway should see it: refused (403) when it isn't from the
 * console and must be, with the session's bearer when it carries both halves of one, and otherwise as it came. A
 * request with an `Authorization` header is judged by that alone.
 */
export function admitConsole(request: Request, options: CrossSiteOptions = {}): Request | Response {
	const refused = crossSiteRefusal(request, options);
	if (refused !== undefined) return refused;
	const key = request.headers.get(SESSION_KEY_HEADER);
	if (key === null || (request.headers.get("authorization") ?? "").trim() !== "") return request;
	for (const secure of [true, false]) {
		for (const cookie of cookieValues(request, consoleCookieName(SESSION_COOKIE, secure))) {
			const token = joinSession(cookie, key);
			if (token === undefined) continue;
			const headers = new Headers(request.headers);
			headers.set("authorization", `Bearer ${token}`);
			return new Request(request, { headers });
		}
	}
	return request;
}

/** The cookie half as a `Set-Cookie`, for as long as the session lasts. */
export const setSessionCookie = (cookie: string, options: { secure: boolean; maxAgeSeconds: number }): string =>
	setConsoleCookie(SESSION_COOKIE, cookie, { ...options, sameSite: "Strict" });

/** `Set-Cookie` values that remove it under both its names. */
export const clearSessionCookies = (): string[] =>
	[true, false].map((secure) => clearConsoleCookie(SESSION_COOKIE, { secure }));
