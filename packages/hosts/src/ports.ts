/**
 * Exposed ports: a sandbox's port at `https://{port}-{subdomain}.{domain}`, where `{domain}` is a wildcard name the
 * operator points at the gateway (`KANTEL_COMPUTE_PORTS_DOMAIN`). The sandbox has no address of its own: the gateway
 * answers the name and relays each request to the port over the connection the sandbox's host keeps open.
 *
 * Token-gated unless exposed `public`: the URL carries `?_token=…` (32 random bytes), which the gateway trades for a
 * cookie on that one name and takes off before the sandbox sees the request, as boat.dev does. An API client can send
 * the token in the query each time, or the cookie itself: `Cookie: __Host-kantel_port=…`. Exposing a port again, or
 * hiding it, ends its token. A request for a name nobody exposed, or without the token, never reaches a sandbox.
 *
 * The cookie (TASK-4887). Every port's name is the same site as every other under the domain (until the domain is on
 * the Public Suffix List), so `SameSite` doesn't stop a page on another sandbox's port from sending requests here with
 * this port's cookie attached. So:
 *
 * - It is a `__Host-` cookie over https (`__Host-kantel_port`: `Secure`, `Path=/`, no `Domain`, from
 *   `@kantel/identity/cookies`), so no other name can set or shadow it; `kantel_port` over plain http, where a browser
 *   refuses the prefix. The old `_kantel_port` is no longer read (a hard cut: open the port's URL again).
 * - It counts only for a request the port's own pages, the person or the same sandbox made (`cookieHonoured`):
 *   `Sec-Fetch-Site` `same-origin` or `none`; a top-level navigation that changes nothing (`Sec-Fetch-Mode: navigate`,
 *   `Sec-Fetch-Dest: document`, GET or HEAD); or an `Origin` (else a `Referer`) on this name or on another port of the
 *   same sandbox, so a frontend on one port can call its API on another. A WebSocket upgrade has only its `Origin` to
 *   go on. Otherwise the request is answered as if it had no cookie (401). A request that says nothing about where it
 *   comes from (no `Sec-Fetch-Site`, `Origin` or `Referer`) is not a browser's page, so the cookie counts.
 * - The token in the query always counts: it is the capability itself, which no other page knows. A GET with it is
 *   traded for the cookie (a 303 to the address without it) only where the redirected request may use the cookie
 *   (`tradesForCookie`); elsewhere, such as another page's frame of the port, it is served directly, token taken off.
 * - Every cookie of that name is tried against the token's hash, so one planted under it can't open a port, nor stop
 *   the real one being read. None of its names (`__Host-kantel_port`, `kantel_port`, `_kantel_port`) reaches the sandbox.
 * - A token-gated port's answers are `Cache-Control: private, no-cache`: every port's name shares one browser cache
 *   partition, so a cached answer is reused only once the gate has let the new request in.
 *
 * Exposures are kept in the relay store (`relay-store.ts`), so they outlast a gateway restart and every replica answers
 * every port's name. The store keeps the SHA-256 of a token, never the token: the URL with it is shown once, when the
 * port is exposed.
 *
 * Which ports a sandbox has is its record's to say, in the compute API's store: an exposure here is written apart from
 * it, so either write may be made without the other. A port is served only while that record lists it, and without a
 * token only where it is listed as public (`PortRouterOptions.listed`): asked of each request, and of each WebSocket as
 * it opens and for as long as it stays open (`stillExposed`). Exposing a port again makes both writes again where
 * either is wanting, so it is served whatever an earlier call left.
 */
import { KantelError } from "@kantel/contracts";
import { consoleCookieName, setConsoleCookie } from "@kantel/identity/cookies";
import type { PortSink, PortStream } from "./hub-streams.ts";
import { PortHttpError, proxyHttp } from "./port-http.ts";
import { exposureKey, type PortExposure } from "./relay-access.ts";
import type { ExposureRecord, RelayStore } from "./relay-store.ts";
import { closeReason } from "./socket-close.ts";
import { sameSecret, sha256Hex } from "./tunnel.ts";

export const PORT_TOKEN_PARAM = "_token";
/** The gate cookie's name, before the `__Host-` prefix https gives it. */
export const PORT_COOKIE_BASE = "kantel_port";
/** The gate cookie over https: `__Host-kantel_port`. */
export const PORT_COOKIE = consoleCookieName(PORT_COOKIE_BASE, true);
/** The name before TASK-4887: no longer read, only kept from the sandbox. */
export const LEGACY_PORT_COOKIE = "_kantel_port";

/** The gate cookie's name on a gateway reached over `scheme`. */
export function portCookieName(scheme: "https" | "http"): string {
	return consoleCookieName(PORT_COOKIE_BASE, scheme === "https");
}

/** What an upgrade's request says about where it comes from. */
export interface UpgradeSource {
	/** The `Origin` header: a browser sends it with every WebSocket upgrade. */
	readonly origin?: string | undefined;
}

export interface PortRouterOptions {
	/** The wildcard name's parent: `ports.kantel.example` for `*.ports.kantel.example`. */
	readonly domain: string;
	/** What the URLs use (default https). */
	readonly scheme?: "https" | "http";
	/** Opens a byte stream to a sandbox's port (`HostsService.sandboxes.openPort`). */
	openPort(sandboxId: string, port: number, sink: PortSink): Promise<PortStream>;
	/** Where exposures are kept: shared by the gateway's replicas. */
	readonly store: RelayStore;
	readonly now?: () => number;
	/**
	 * Whether whoever exposed a port still may use it (their key or sign-in still good, still in the account). Asked on
	 * every request and upgrade; absent, everyone may.
	 */
	stillAllowed?(grantee: string | undefined, sandboxId: string): Promise<boolean>;
	/**
	 * Whether the sandbox's record lists the port, and as public where `isPublic` (`ComputeService.portListed`). Asked on
	 * every request and upgrade with a good token, and again while a WebSocket stays open (`PortRouter.stillExposed`);
	 * absent, every exposure is taken to be listed.
	 */
	listed?(sandboxId: string, port: number, isPublic: boolean): Promise<boolean>;
	/**
	 * What a request is told when the sandbox isn't running (`ComputeService.portNotRunning`): stopped, by its idle stop
	 * or otherwise, and how it is resumed. Undefined while it runs. Asked only once the gate let the request in, when the
	 * port isn't listed or couldn't be opened. Absent: a stopped sandbox's port answers 502.
	 */
	notRunning?(sandboxId: string): Promise<string | undefined>;
}

/**
 * The status of a request to a port of a sandbox that isn't running. Kantel doesn't resume a sandbox for a request: its
 * owner resumes it, as for a command (see `@kantel/compute`'s not-running.ts).
 */
export const PORT_NOT_RUNNING_STATUS = 503;

/**
 * A stopped sandbox's message (`notRunning`) formatted for a WebSocket close frame: its first sentence (that it is
 * stopped, and why), cut to 123 UTF-8 bytes. An HTTP request gets the whole page.
 */
export function portNotRunningReason(page: string): string {
	const first = page.split(/(?<=\.)\s/)[0] ?? page;
	return closeReason(first);
}

/** Where an upgrade on a port's name may go, or why not. */
export type PortUpgrade =
	| {
			readonly ok: true;
			readonly sandboxId: string;
			readonly port: number;
			readonly path: string;
			readonly host: string;
			/** Who exposed it, as JSON, when they were named. */
			readonly grantee?: string;
			/** What let it in, for `stillExposed` while it is open. */
			readonly exposure: PortExposure;
	  }
	| { readonly ok: false; readonly status: number; readonly reason: string };

/** A request the gate let in: which port it goes to. The rest is the request's own (`passPort`). */
export interface PortPassage {
	readonly sandboxId: string;
	readonly port: number;
	/** The port has a token: its answers aren't kept by a shared cache. */
	readonly gated: boolean;
}

export interface PortClient {
	readonly address?: string;
	/** Told whose port it is once the request is let in, before its body is read. */
	readonly admitted?: (sandboxId: string) => void;
}

export interface PortRouter {
	readonly domain: string;
	/**
	 * The URL, with its token unless public: the only time the token is shown, and when the exposure was made. A port
	 * exposed already gets a new exposure, which ends the sessions of the one before; but one that is public, and asked
	 * for as public, is left as it is while whoever exposed it has access. `ifAbsent`: only when the port isn't exposed
	 * already, which is then left as it is and refused (`conflict`), so its token and grantee survive.
	 */
	expose(
		sandboxId: string,
		port: number,
		options: {
			readonly public: boolean;
			readonly subdomain: string;
			readonly grantee?: string;
			readonly ifAbsent?: boolean;
		},
	): Promise<{ url: string; createdAt: number }>;
	hide(sandboxId: string, port: number): Promise<void>;
	/**
	 * Ends a sandbox's ports (deleted, booted again): every one, or every one but those in `keep`, which stay as they
	 * are (their name, token and grantee), as a resume keeps the ports the compute API still lists.
	 */
	forget(sandboxId: string, keep?: readonly number[]): Promise<void>;
	/**
	 * Reads the ports a sandbox has exposed now, for what it answers to end later: those alone, so one exposed since, the
	 * same port again included, stays.
	 */
	endingThese(sandboxId: string): Promise<() => Promise<void>>;
	/** The gate alone, for whoever passes the request on (`passPort`): what it answers itself, or where it goes. */
	admit(request: Request): Promise<PortPassage | Response | undefined>;
	/** The port's answer to a request `admit` let in. */
	pass(passage: PortPassage, request: Request, client?: PortClient): Promise<Response>;
	/** The answer for a request to a port's name; undefined when the request isn't for one. */
	fetch(request: Request, client?: PortClient): Promise<Response | undefined>;
	/**
	 * For a WebSocket upgrade: undefined when it isn't for a port's name. `from` is what the request says about where it
	 * comes from: the cookie counts only from this port's name or another port of the same sandbox.
	 */
	upgrade(
		host: string,
		path: string,
		cookie: string | undefined,
		from: UpgradeSource,
	): Promise<PortUpgrade | undefined>;
	/**
	 * Whether the exposure an upgrade came in by would let it in now: there still, neither hidden nor replaced since, and
	 * its port listed.
	 */
	stillExposed(exposure: PortExposure): Promise<boolean>;
}

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** A port's URL as the sandbox's records keep it: never with its token. */
export function withoutPortToken(url: string): string {
	const parsed = new URL(url);
	if (!parsed.searchParams.has(PORT_TOKEN_PARAM)) return url;
	parsed.searchParams.delete(PORT_TOKEN_PARAM);
	return parsed.toString();
}

function cookiesNamed(header: string | null | undefined, name: string): string[] {
	if (header === null || header === undefined) return [];
	return header
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part.startsWith(`${name}=`))
		.map((part) => part.slice(name.length + 1));
}

/** The cache policy of every answer a token-gated port gives: reused only after the gate has let the request in again. */
export const PRIVATE_PORT_CACHE = "private, no-cache";

/** Methods that change nothing: a navigation with one of these may carry the cookie from anywhere, as SameSite=Lax. */
const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

const lowered = (value: string | null): string | null => (value === null ? null : value.trim().toLowerCase());

/** A top-level navigation that changes nothing: a link followed, from anywhere, as SameSite=Lax lets through. */
function topLevelRead(request: Request): boolean {
	return (
		lowered(request.headers.get("sec-fetch-mode")) === "navigate" &&
		lowered(request.headers.get("sec-fetch-dest")) === "document" &&
		SAFE_METHODS.has(request.method.toUpperCase())
	);
}

/** The origin of a `Referer`, or undefined when there's none or it isn't a URL. */
function referrerOrigin(value: string | null): string | undefined {
	if (value === null || value.trim() === "") return undefined;
	try {
		return new URL(value.trim()).origin;
	} catch {
		return undefined;
	}
}

const NOT_EXPOSED = "No sandbox port is exposed here.";

const text = (status: number, body: string, headers: Record<string, string> = {}) =>
	new Response(`${body}\n`, {
		status,
		headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers },
	});

const pathOf = (url: URL) => `${url.pathname}${url.search}`;

/** The path and query a port's server sees of a page's address: all of it but the port's token. */
function pagePath(url: URL): string {
	if (url.searchParams.has(PORT_TOKEN_PARAM)) url.searchParams.delete(PORT_TOKEN_PARAM);
	return pathOf(url);
}

/** The same of a WebSocket's address, its query always written out again. */
export function upgradePath(url: URL): string {
	url.searchParams.delete(PORT_TOKEN_PARAM);
	return pathOf(url);
}

/** Passes a request the gate let in to its port, and the port's answer back. */
export async function passPort(
	passage: PortPassage,
	request: Request,
	how: Pick<PortRouterOptions, "openPort" | "notRunning"> & {
		readonly scheme: "https" | "http";
		/** The client's, for the sandbox's server. */
		readonly address?: string | undefined;
	},
): Promise<Response> {
	const url = new URL(request.url);
	const { host } = url;
	const forwarded: Record<string, string> = { "x-forwarded-proto": how.scheme, "x-forwarded-host": host };
	if (how.address !== undefined) forwarded["x-forwarded-for"] = how.address;
	try {
		const answer = await proxyHttp((sink) => how.openPort(passage.sandboxId, passage.port, sink), request, {
			host,
			path: pagePath(url),
			forwarded,
			// Every name the gate's cookie has had, whatever this gateway's scheme: none reaches the sandbox.
			dropCookies: [PORT_COOKIE, PORT_COOKIE_BASE, LEGACY_PORT_COOKIE],
		});
		if (passage.gated) {
			// Every port's name shares one browser cache partition (one site), so a response this request was let in
			// for must not be reused for one the gate would refuse, such as another sandbox's <script src>. `no-cache`
			// sends every reuse back through the gate (a 304 still saves the body); `private` keeps it out of shared caches.
			answer.headers.set("cache-control", PRIVATE_PORT_CACHE);
		}
		return answer;
	} catch (error) {
		// Its sandbox stopped (its idle stop, its auto-stop, a call): the page says so, and how it is resumed.
		const stopped = await how.notRunning?.(passage.sandboxId).catch(() => undefined);
		if (stopped !== undefined) return text(PORT_NOT_RUNNING_STATUS, stopped);
		if (error instanceof PortHttpError) return text(error.status, error.message);
		return text(502, "The sandbox's port didn't answer.");
	}
}

export function createPortRouter(options: PortRouterOptions): PortRouter {
	const domain = options.domain.toLowerCase().replace(/^\.+|\.+$/g, "");
	const scheme = options.scheme ?? "https";
	const { store } = options;
	const now = options.now ?? Date.now;
	const cookieName = portCookieName(scheme);

	/** The exposure a host name is for: undefined when it isn't under the domain, null when it names none. */
	async function lookup(hostname: string): Promise<ExposureRecord | null | undefined> {
		const name = hostname.toLowerCase().replace(/\.$/, "");
		if (!name.endsWith(`.${domain}`)) return undefined;
		const label = name.slice(0, -(domain.length + 1));
		if (!/^\d{1,5}-[a-z0-9-]+$/.test(label)) return null;
		return (await store.getExposure(label)) ?? null;
	}

	/** The token a request carries that matches the exposure's, from the query or a cookie; "" for a public port. */
	async function admitted(
		exposure: ExposureRecord,
		query: string | null,
		cookie: string | null | undefined,
	): Promise<string | undefined> {
		const hash = exposure.tokenHash;
		if (hash === undefined) return "";
		const offered = query !== null ? [query] : cookiesNamed(cookie, cookieName);
		for (const value of offered) if (sameSecret(await sha256Hex(value), hash)) return value;
		return undefined;
	}

	const isListed = async ({ sandboxId, port, tokenHash }: ExposureRecord): Promise<boolean> =>
		(await options.listed?.(sandboxId, port, tokenHash === undefined)) ?? true;

	/**
	 * Whether `source` (an `Origin`, or a `Referer`'s origin) is this port's own name or another port of the same
	 * sandbox. `null`, another scheme, another sandbox's port and any other site are not.
	 */
	async function sameSandbox(exposure: ExposureRecord, ownHostname: string, source: string): Promise<boolean> {
		let url: URL;
		try {
			url = new URL(source.trim());
		} catch {
			return false;
		}
		if (url.protocol !== "https:" && url.protocol !== "http:") return false;
		const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
		if (hostname === ownHostname) return true;
		const other = await lookup(hostname);
		return other !== undefined && other !== null && other.sandboxId === exposure.sandboxId;
	}

	/**
	 * Whether a request's gate cookie counts: only when this port's pages, the person (a typed URL, a bookmark, a link
	 * followed to a page) or the same sandbox's other ports made the request. See the module's comment.
	 */
	async function cookieHonoured(exposure: ExposureRecord, request: Request, ownHostname: string): Promise<boolean> {
		const headers = request.headers;
		const site = lowered(headers.get("sec-fetch-site"));
		if (site === "same-origin" || site === "none" || topLevelRead(request)) return true;
		const source = headers.get("origin") ?? referrerOrigin(headers.get("referer"));
		// Nothing says where it came from: a script or an API client, not a page (a browser too old for Sec-Fetch-Site
		// and asked for a page's subresource with no Referer too).
		if (source === undefined) return site === null;
		return sameSandbox(exposure, ownHostname, source);
	}

	/**
	 * Whether a GET or HEAD with the token in its query may trade it for the cookie: only when the redirected request,
	 * which has no token and (by the redirect's `no-referrer`) no `Referer`, will be let in by its cookie. Anything else
	 * with a good token (another sandbox's frame of the port, say) is served directly, the token taken off, so the token
	 * works from anywhere whether or not its context may use the cookie.
	 */
	function tradesForCookie(request: Request): boolean {
		const site = lowered(request.headers.get("sec-fetch-site"));
		if (site === "same-origin" || site === "none" || topLevelRead(request)) return true;
		return site === null && request.headers.get("origin") === null;
	}

	const admit: PortRouter["admit"] = async (request) => {
		const url = new URL(request.url);
		const exposure = await lookup(url.hostname);
		if (exposure === undefined) return undefined;
		if (exposure === null) return text(404, NOT_EXPOSED);
		const query = url.searchParams.get(PORT_TOKEN_PARAM);
		const cookie = request.headers.get("cookie");
		// A cookie another sandbox's page (or another site) sent along counts as no cookie: the same 401.
		const honoured =
			query !== null ||
			exposure.tokenHash === undefined ||
			(cookie !== null && (await cookieHonoured(exposure, request, url.hostname.toLowerCase())));
		const token = await admitted(exposure, query, honoured ? cookie : undefined);
		if (token === undefined) {
			return text(401, "This port needs its token: open the URL Kantel gave you, with its _token.");
		}
		const [allowed, listed] = await Promise.all([
			options.stillAllowed?.(exposure.grantee, exposure.sandboxId) ?? true,
			isListed(exposure),
		]);
		if (!allowed) return text(403, "Whoever exposed this port no longer has access to its sandbox.");
		if (!listed) {
			// Its ports may have ended with its machine: then the page says what became of that.
			const stopped = await options.notRunning?.(exposure.sandboxId).catch(() => undefined);
			return stopped === undefined ? text(404, NOT_EXPOSED) : text(PORT_NOT_RUNNING_STATUS, stopped);
		}
		if (
			query !== null &&
			exposure.tokenHash !== undefined &&
			(request.method === "GET" || request.method === "HEAD") &&
			tradesForCookie(request)
		) {
			// Trade the token for a cookie on this one name, and take it out of the address bar and history.
			return new Response(null, {
				status: 303,
				headers: {
					location: pagePath(url),
					"set-cookie": setConsoleCookie(PORT_COOKIE_BASE, token, { secure: scheme === "https" }),
					"cache-control": "no-store",
					"referrer-policy": "no-referrer",
				},
			});
		}
		return { sandboxId: exposure.sandboxId, port: exposure.port, gated: exposure.tokenHash !== undefined };
	};

	const pass: PortRouter["pass"] = (passage, request, client) => {
		client?.admitted?.(passage.sandboxId);
		return passPort(passage, request, { ...options, scheme, address: client?.address });
	};

	return {
		domain,
		async expose(sandboxId, port, { public: isPublic, subdomain, grantee, ifAbsent }) {
			const label = `${port}-${subdomain.toLowerCase()}`;
			if (!/^[a-z0-9-]+$/.test(subdomain)) throw new Error("A sandbox's subdomain is letters, digits and dashes");
			const url = `${scheme}://${label}.${domain}/`;
			if (isPublic && ifAbsent !== true) {
				// Its URL holds no secret, so one that is served already is answered as it is, and nobody on it is cut off.
				const there = await store.getExposure(label);
				if (there !== undefined && there.tokenHash === undefined) {
					if ((await options.stillAllowed?.(there.grantee, sandboxId)) ?? true)
						return { url, createdAt: there.createdAt };
				}
			}
			const token = isPublic ? undefined : base64url(crypto.getRandomValues(new Uint8Array(32)));
			const createdAt = now();
			const written = await store.putExposure(
				{
					label,
					sandboxId,
					port,
					createdAt,
					...(token === undefined ? {} : { tokenHash: await sha256Hex(token) }),
					...(grantee === undefined ? {} : { grantee }),
				},
				{ ifAbsent: ifAbsent === true },
			);
			if (!written) throw new KantelError("conflict", `Port ${port} is exposed already`);
			return { url: token === undefined ? url : `${url}?${PORT_TOKEN_PARAM}=${token}`, createdAt };
		},
		hide(sandboxId, port) {
			return store.removeExposures(sandboxId, port);
		},
		async forget(sandboxId, keep) {
			if (keep === undefined || keep.length === 0) return store.removeExposures(sandboxId);
			for (const exposure of await store.exposuresOf(sandboxId)) {
				if (!keep.includes(exposure.port)) await store.removeExposures(sandboxId, exposure.port);
			}
		},
		async endingThese(sandboxId) {
			const had = await store.exposuresOf(sandboxId);
			return async () => {
				for (const exposure of had) await store.removeExposure(exposure);
			};
		},
		admit,
		pass,
		async fetch(request, client) {
			const passage = await admit(request);
			return passage === undefined || passage instanceof Response ? passage : pass(passage, request, client);
		},
		async upgrade(host, path, cookie, from) {
			const hostname = host.replace(/:\d+$/, "");
			const exposure = await lookup(hostname);
			if (exposure === undefined) return undefined;
			const notExposed = { ok: false, status: 404, reason: "No sandbox port is exposed here" } as const;
			if (exposure === null) return notExposed;
			const url = new URL(path, "http://port");
			const query = url.searchParams.get(PORT_TOKEN_PARAM);
			// A browser sends Origin with every upgrade: the cookie counts only from this name or the same sandbox's ports.
			const honoured =
				query !== null ||
				from.origin === undefined ||
				(await sameSandbox(exposure, hostname.toLowerCase().replace(/\.$/, ""), from.origin));
			if ((await admitted(exposure, query, honoured ? cookie : undefined)) === undefined) {
				return { ok: false, status: 401, reason: "This port needs its token" };
			}
			const [allowed, listed] = await Promise.all([
				options.stillAllowed?.(exposure.grantee, exposure.sandboxId) ?? true,
				isListed(exposure),
			]);
			if (!allowed) {
				return { ok: false, status: 403, reason: "Whoever exposed this port no longer has access" };
			}
			if (!listed) {
				// Its ports may have ended with its machine: then the close reason says what became of that.
				const stopped = await options.notRunning?.(exposure.sandboxId).catch(() => undefined);
				if (stopped !== undefined) {
					return { ok: false, status: PORT_NOT_RUNNING_STATUS, reason: portNotRunningReason(stopped) };
				}
				return notExposed;
			}
			return {
				ok: true,
				sandboxId: exposure.sandboxId,
				port: exposure.port,
				path: upgradePath(url),
				host,
				...(exposure.grantee === undefined ? {} : { grantee: exposure.grantee }),
				exposure: {
					label: exposure.label,
					createdAt: exposure.createdAt,
					...(exposure.tokenHash === undefined ? {} : { tokenHash: exposure.tokenHash }),
				},
			};
		},
		async stillExposed(was) {
			const exposure = await store.getExposure(was.label);
			if (exposure === undefined) return false;
			// One let in by an older gateway doesn't say when its exposure was made.
			if (exposureKey({ createdAt: exposure.createdAt, ...was }) !== exposureKey(exposure)) return false;
			return isListed(exposure);
		},
	};
}
