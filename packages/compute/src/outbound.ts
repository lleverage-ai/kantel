/**
 * The guard on requests the control plane makes to URLs an account's members choose: webhook deliveries and telemetry
 * exports (`webhooks.ts`, `telemetry.ts`). Such a URL must be HTTPS and at a public address; a redirect is an answer,
 * never followed; nothing of the answer is read but its status; and what a caller is told of a failure is one of the
 * sentences here, never the target's words or an address a name resolved to.
 *
 * Where the check is made depends on the runtime:
 *
 *   - Node and Bun (`outbound-node.ts`): the name is resolved once, its addresses are judged, and the connection is made
 *     to an address that passed, not to the name again. So a name that answers differently later gains nothing.
 *   - Cloudflare Workers (no `dialer`): a Worker's `fetch` neither says which address it dials nor lets one be chosen.
 *     The platform refuses a name that resolves to a private, loopback, link-local or internal Cloudflare address, and
 *     any address in place of a name, so only the scheme, addresses written in the URL and names that are private by
 *     convention are refused here, to say so as the URL is saved. What it doesn't refuse is a name in the Worker's own
 *     zone, sent straight to its origin past Access and the firewall unless `global_fetch_strictly_public` is set, as
 *     apps/cloudflare/wrangler.jsonc sets it.
 *     https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections
 *
 * A deployment may name destinations of its own that are allowed all the same (`parseOutboundAllow`), over `http:` too.
 *
 * What hosts dial for an account (a bucket source's endpoint, the egress proxy's upstream) isn't sent from here: the
 * host agent judges those as it dials (apps/host/internal/egress/destinations.go), which this follows.
 */
import { KantelError } from "@kantel/contracts";
import type { ComputeStore } from "./store.ts";

/** The self-hosted gateway's setting: the destinations allowed besides public HTTPS ones (`parseOutboundAllow`). */
export const OUTBOUND_ALLOW_SETTING = "KANTEL_OUTBOUND_ALLOW";
/** How long saving a URL waits for its name to resolve before it is taken unresolved: each send checks it again. */
const CHECK_RESOLVE_MS = 3_000;

/** How long a try to connect has before the next address is tried beside it, and how many of a name's are tried. */
const STAGGER_MS = 250;
const MAX_TRIED = 6;

/** An IP address's bytes: 4 of them, or 16. */
type Address = readonly number[];
interface Range {
	readonly base: Address;
	readonly bits: number;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * An address as text to its bytes, an IPv4 one inside IPv6 (mapped, `::ffff:a.b.c.d`, or NAT64's `64:ff9b::/96`) as the
 * IPv4 address it reaches. Undefined for anything else, an address with a zone included.
 */
export function parseAddress(text: string): Address | undefined {
	const four = IPV4.exec(text);
	if (four !== null) {
		const bytes = four.slice(1).map(Number);
		return bytes.every((byte) => byte <= 255) ? bytes : undefined;
	}
	if (!text.includes(":") || !/^[0-9a-f:.]+$/i.test(text)) return undefined;
	let canonical: string;
	try {
		// The URL parser reads every spelling of an IPv6 address, and writes one.
		canonical = new URL(`http://[${text}]/`).hostname.slice(1, -1);
	} catch {
		return undefined;
	}
	const [head = "", tail] = canonical.split("::");
	const words = (part: string) => (part === "" ? [] : part.split(":").map((word) => Number.parseInt(word, 16)));
	const before = words(head);
	const after = tail === undefined ? [] : words(tail);
	const all = [...before, ...new Array<number>(8 - before.length - after.length).fill(0), ...after];
	const bytes = all.flatMap((word) => [word >> 8, word & 0xff]);
	return inRange(bytes, MAPPED) || inRange(bytes, NAT64) ? bytes.slice(12) : bytes;
}

function inRange(address: Address, { base, bits }: Range): boolean {
	if (address.length !== base.length) return false;
	for (let index = 0; index * 8 < bits; index++) {
		const mask = bits - index * 8 >= 8 ? 0xff : (0xff << (8 - (bits - index * 8))) & 0xff;
		if (((address[index] ?? 0) & mask) !== ((base[index] ?? 0) & mask)) return false;
	}
	return true;
}

const MAPPED: Range = { base: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0], bits: 96 };
const NAT64: Range = { base: [0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], bits: 96 };

function range(text: string): Range {
	const [address = "", bits] = text.split("/");
	const base = parseAddress(address);
	if (base === undefined) throw new Error(`${text} is not a range`);
	return { base, bits: Number(bits) };
}

/** IPv4 ranges that aren't public unicast (RFC 6890 and its updates). */
const RESERVED_4 = [
	"0.0.0.0/8",
	"10.0.0.0/8",
	"100.64.0.0/10", // shared address space: carrier-grade NAT, Tailscale
	"127.0.0.0/8",
	"169.254.0.0/16",
	"172.16.0.0/12",
	"192.0.0.0/24",
	"192.0.2.0/24",
	"192.88.99.0/24",
	"192.168.0.0/16",
	"198.18.0.0/15",
	"198.51.100.0/24",
	"203.0.113.0/24",
	"224.0.0.0/4",
	"240.0.0.0/4",
].map(range);
/** The one IPv6 range public unicast addresses are in; everything outside it is refused. */
const GLOBAL_6 = range("2000::/3");
const RESERVED_6 = [
	"2001::/23", // protocol assignments, Teredo among them
	"2001:db8::/32",
	"2002::/16", // 6to4, which carries an IPv4 address of anyone's choosing
	"3fff::/20",
].map(range);
/**
 * Where clouds serve a machine its own credentials and settings: refused whatever the deployment allows. The host's
 * egress proxy has the same list (apps/host/internal/egress/destinations.go): a test there compares them.
 */
const METADATA = [
	"169.254.169.254/32",
	"169.254.170.2/32",
	"169.254.170.23/32",
	"100.100.100.200/32",
	"168.63.129.16/32",
	"192.0.0.192/32",
	"fd00:ec2::254/128",
	"fd00:ec2::23/128",
	"fd20:ce::254/128",
].map(range);

const isMetadata = (address: Address): boolean => METADATA.some((each) => inRange(address, each));

/**
 * Whether an address is on the public internet: a public unicast one, and no cloud's metadata service. The host's
 * egress proxy judges alike (`public` in destinations.go): test/addresses.json holds both to the same cases.
 */
export function isPublicAddress(address: Address): boolean {
	if (isMetadata(address)) return false;
	if (address.length === 4) return !RESERVED_4.some((each) => inRange(address, each));
	// An ISATAP address carries an IPv4 one in its last bytes, under any prefix.
	const isatap = ((address[8] ?? 0) & 0xfd) === 0 && address[9] === 0 && address[10] === 0x5e && address[11] === 0xfe;
	return inRange(address, GLOBAL_6) && !isatap && !RESERVED_6.some((each) => inRange(address, each));
}

/** A destination a deployment allows: a host by its name (`*.` before it, any name under it), or a range. */
type AllowEntry =
	| { readonly name: string; readonly under: boolean; readonly port?: number }
	| { readonly range: Range; readonly port?: number };
export type OutboundAllow = readonly AllowEntry[];

const NAME = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]*[a-z0-9])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9])?)*$/;

function allowEntry(text: string): AllowEntry | undefined {
	const slash = text.indexOf("/");
	if (slash >= 0) {
		const base = parseAddress(text.slice(0, slash));
		const bits = text.slice(slash + 1);
		if (base === undefined || !/^\d{1,3}$/.test(bits)) return undefined;
		// A mapped range is the IPv4 range it maps.
		const length = text.includes(":") && base.length === 4 ? Number(bits) - 96 : Number(bits);
		return length >= 0 && length <= base.length * 8 ? { range: { base, bits: length } } : undefined;
	}
	const bare = parseAddress(text);
	if (bare !== undefined) return { range: { base: bare, bits: bare.length * 8 } };
	const [, host = "", digits] = /^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/.exec(text) ?? [];
	const port = digits === undefined ? {} : { port: Number(digits) };
	if (port.port !== undefined && (port.port < 1 || port.port > 65_535)) return undefined;
	const address = parseAddress(host.replace(/^\[|\]$/g, ""));
	if (address !== undefined) return { range: { base: address, bits: address.length * 8 }, ...port };
	const under = host.startsWith("*.");
	const name = (under ? host.slice(2) : host).toLowerCase().replace(/\.$/, "");
	// A name that ends in a number is an address in another spelling to a URL, so it would never match as a name.
	return NAME.test(name) && !/(?:^|\.)(?:\d+|0x[0-9a-f]*)$/.test(name) ? { name, under, ...port } : undefined;
}

/**
 * `KANTEL_OUTBOUND_ALLOW`: destinations allowed besides public HTTPS ones, separated by commas or spaces. Each is a host
 * name (`collector.internal`, or `*.internal` for the names under it), an address or a range (`10.20.0.0/16`); a name
 * or an address may end in a port, and is then allowed on that port alone. A named host is trusted wherever it
 * resolves; a range allows any name that resolves into it. Throws for one that is none of these.
 */
export function parseOutboundAllow(text: string | undefined): OutboundAllow {
	const parts = (text ?? "").split(/[\s,]+/).filter((part) => part !== "");
	return parts.map((part) => {
		const entry = allowEntry(part);
		if (entry === undefined) {
			throw new Error(
				`${OUTBOUND_ALLOW_SETTING}: "${part}" is not a host name, an address or a range, such as collector.internal, 10.0.0.5:4318 or 10.20.0.0/16`,
			);
		}
		return entry;
	});
}

/** What is sent: always a POST. */
export interface OutboundRequest {
	readonly headers: { readonly [name: string]: string };
	readonly body: string;
	/** Resolving, connecting, sending and the answer's status, together. */
	readonly timeoutMs: number;
}

export interface OutboundResult {
	readonly ok: boolean;
	readonly status?: number;
	/** What went wrong, for whoever set the URL. */
	readonly error?: string;
	/** It wasn't sent: the URL isn't one this deployment sends to. */
	readonly refused?: boolean;
}

/** A connection opened to one of a host's permitted addresses, before the POST is sent over it. */
export interface OutboundConnection {
	/** Posts to `url` over this connection, following nothing, and answers its status. */
	post(url: URL, headers: Headers, body: string, signal: AbortSignal): Promise<number>;
	/** Closes the connection when unused or after the POST finishes. */
	close(): void;
}

/** Resolves names and connects to a chosen address, where the runtime can (`outbound-node.ts`). */
export interface OutboundDialer {
	/** Every address a name has now. */
	resolve(host: string): Promise<readonly string[]>;
	/** Opens a connection to `address` (`OutboundConnection`), so one of a name's addresses is dialled and used once. */
	connect(url: URL, address: string, signal: AbortSignal): Promise<OutboundConnection>;
}

export interface Outbound {
	/**
	 * Refuses (`invalid`) a URL that wouldn't be sent to, as it is saved. `what` names it: "The webhook's URL". A name
	 * that doesn't resolve is taken, as its endpoint may not be up yet.
	 */
	check(url: string, what: string): Promise<void>;
	/** Why a saved URL isn't sent to, or undefined when it is; for the operator's log. */
	refusal(url: string): Promise<string | undefined>;
	/** Posts to a URL if it may. `who` names what answers: "The endpoint". Never throws. */
	post(url: string, who: string, request: OutboundRequest): Promise<OutboundResult>;
}

export interface OutboundOptions {
	/** Destinations allowed besides public HTTPS ones. Only with a `dialer`, which can reach them. */
	readonly allow?: OutboundAllow;
	/** Absent (a Worker, or a test's `fetch`), requests go through `fetch`, with no address to check. */
	readonly dialer?: OutboundDialer;
	/** Without a `dialer`: default the global `fetch`. */
	readonly fetch?: typeof fetch;
}

/** Names that are private by convention, for a runtime that can't say where a name leads. */
const PRIVATE_NAME = /^[^.]+$|(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|corp|home|home\.arpa)$/;
/** Headers that frame the request, which the sender sets itself. */
const FRAMING = [
	"connection",
	"content-length",
	"expect",
	"host",
	"keep-alive",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
];

const codeOf = (error: unknown): string => {
	const { code, cause } = (error ?? {}) as { readonly code?: unknown; readonly cause?: unknown };
	if (typeof code === "string") return code;
	return cause === undefined || cause === error ? "" : codeOf(cause);
};

/** The port a URL is sent to. */
export const portOf = (url: URL): number =>
	url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);

/** A failure to send, in words of ours: what its maker can act on, and nothing the target or the network said. */
function failure(error: unknown, who: string, signal: AbortSignal, timeoutMs: number): string {
	if (signal.aborted) return `${who} didn't answer within ${timeoutMs / 1000} seconds`;
	const code = codeOf(error);
	if (code === "ENOTFOUND" || code === "ENODATA" || code.startsWith("EAI_")) {
		return `${who}'s host name could not be resolved`;
	}
	if (code === "ECONNREFUSED") return `${who} refused the connection`;
	if (code === "ECONNRESET" || code === "EPIPE") return `${who} closed the connection without answering`;
	if (code === "CERT_HAS_EXPIRED") return `${who}'s TLS certificate has expired`;
	if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return `${who}'s TLS certificate is for another name`;
	if (/SELF_SIGNED|UNABLE_TO_|CERT_UNTRUSTED/.test(code)) {
		return `${who}'s TLS certificate isn't signed by an authority Kantel trusts`;
	}
	if (/^(?:ERR_SSL|ERR_TLS|EPROTO|CERT_)/.test(code)) return `A TLS connection to ${who.toLowerCase()} failed`;
	return `${who} could not be reached`;
}

export function createOutbound(options: OutboundOptions = {}): Outbound {
	const { dialer } = options;
	const allow = dialer === undefined ? [] : (options.allow ?? []);
	const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
	// Said only where there is such a setting to change.
	const unless = dialer === undefined ? "" : `, unless the deployment allows its host (${OUTBOUND_ALLOW_SETTING})`;
	const notHttps = `must be HTTPS${unless}`;
	const notPublic = `must be at a public address${unless}`;

	/** The URL's host: an address without its brackets, or a name without a trailing dot. */
	const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
	const named = (host: string, port: number): boolean =>
		allow.some(
			(entry) =>
				"name" in entry &&
				(entry.port === undefined || entry.port === port) &&
				(entry.under ? host.endsWith(`.${entry.name}`) : host === entry.name),
		);

	/** Whether `url` may be sent to at `text`, one of its host's addresses. */
	function permits(url: URL, text: string): boolean {
		const address = parseAddress(text);
		if (address === undefined || isMetadata(address)) return false;
		const port = portOf(url);
		return (
			named(hostOf(url), port) ||
			allow.some(
				(entry) =>
					"range" in entry && (entry.port === undefined || entry.port === port) && inRange(address, entry.range),
			) ||
			(url.protocol === "https:" && isPublicAddress(address))
		);
	}

	/** What is wrong with a URL before any name is resolved, or the URL. */
	function read(text: string): URL | string {
		let url: URL;
		try {
			url = new URL(text);
		} catch {
			return "is not a URL";
		}
		if (url.protocol !== "https:" && (url.protocol !== "http:" || allow.length === 0)) return notHttps;
		if (url.username !== "" || url.password !== "") return "can't hold a user name or password";
		const host = hostOf(url);
		if (parseAddress(host) !== undefined) return permits(url, host) ? url : whyNot(url, [host]);
		return dialer === undefined && PRIVATE_NAME.test(host) ? notPublic : url;
	}

	/** Why none of a host's addresses will do. */
	function whyNot(url: URL, addresses: readonly string[]): string {
		const secure = new URL(url);
		secure.protocol = "https:";
		return url.protocol === "http:" && addresses.some((address) => permits(secure, address)) ? notHttps : notPublic;
	}

	/** The host's addresses, at least one; an address written in the URL is its own. */
	async function addressesOf(url: URL, using: OutboundDialer, signal: AbortSignal): Promise<readonly string[]> {
		const host = hostOf(url);
		if (parseAddress(host) !== undefined) return [host];
		const addresses = await until(signal, using.resolve(host));
		if (addresses.length === 0) throw Object.assign(new Error("No address"), { code: "ENOTFOUND" });
		return addresses;
	}

	async function refusal(text: string): Promise<string | undefined> {
		const url = read(text);
		if (typeof url === "string") return url;
		if (dialer === undefined) return undefined;
		let addresses: readonly string[];
		try {
			addresses = await addressesOf(url, dialer, AbortSignal.timeout(CHECK_RESOLVE_MS));
		} catch {
			return undefined;
		}
		return addresses.some((address) => permits(url, address)) ? undefined : whyNot(url, addresses);
	}

	return {
		refusal,

		async check(text, what) {
			const why = await refusal(text);
			if (why !== undefined) throw new KantelError("invalid", `${what} ${why}`);
		},

		async post(text, who, request) {
			const url = read(text);
			const refuse = (why: string): OutboundResult => ({ ok: false, refused: true, error: `Not sent: the URL ${why}` });
			if (typeof url === "string") return refuse(url);
			const controller = new AbortController();
			const { signal } = controller;
			// A timer of our own rather than `AbortSignal.timeout`: Bun 1.3 cancels a timeout signal's timer once its last
			// listener is removed between `connect` and `post`, and clearing it here leaves no timer behind once answered.
			const timer = setTimeout(
				() => controller.abort(Object.assign(new Error("Timed out"), { name: "TimeoutError" })),
				request.timeoutMs,
			);
			try {
				const headers = new Headers(request.headers);
				for (const name of FRAMING) headers.delete(name);
				let status: number | undefined;
				if (dialer === undefined) {
					const response = await doFetch(url.href, {
						method: "POST",
						headers,
						body: request.body,
						redirect: "manual",
						signal,
					});
					status = response.status;
					await response.body?.cancel().catch(() => undefined);
				} else {
					const addresses = await addressesOf(url, dialer, signal);
					const permitted = addresses.filter((address) => permits(url, address));
					if (permitted.length === 0) return refuse(whyNot(url, addresses));
					// One connection gets the POST, opened to a permitted address before anything is sent, so none is ever sent twice.
					const connection = await firstReached(dialer, url, permitted, signal);
					try {
						status = await connection.post(url, headers, request.body, signal);
					} finally {
						connection.close();
					}
				}
				if (status !== undefined && status >= 200 && status <= 299) return { ok: true, status };
				const moved = status !== undefined && status >= 300 && status <= 399 && status !== 304;
				return {
					ok: false,
					...(status === undefined ? {} : { status }),
					error: `${who} answered ${status}${moved ? ", a redirect, which Kantel doesn't follow: use the URL it leads to" : ""}`,
				};
			} catch (error) {
				return { ok: false, error: failure(error, who, signal, request.timeoutMs) };
			} finally {
				clearTimeout(timer);
			}
		},
	};
}

/**
 * Opens a connection to the first of a host's permitted addresses that answers, each tried `STAGGER_MS` after the one
 * before or as soon as that one fails, IPv4 and IPv6 in turn: one that never answers doesn't use up the time the others
 * have, and the winning connection itself carries the POST (no second dial). Any losing connection that opens after a
 * winner is closed immediately.
 */
async function firstReached(
	dialer: OutboundDialer,
	url: URL,
	permitted: readonly string[],
	signal: AbortSignal,
): Promise<OutboundConnection> {
	const [only] = permitted;
	if (only !== undefined && permitted.length === 1) return dialer.connect(url, only, signal);
	const four = permitted.filter((address) => !address.includes(":"));
	const six = permitted.filter((address) => address.includes(":"));
	const order = Array.from({ length: Math.max(four.length, six.length) }, (_, index) => [four[index], six[index]])
		.flat()
		.filter((address): address is string => address !== undefined)
		.slice(0, MAX_TRIED);
	// Ends the tries still open once one has won.
	const settled = new AbortController();
	let won = false;
	try {
		let previous: Promise<unknown> = Promise.resolve();
		const tries = order.map((address, index) => {
			const turn = index === 0 ? previous : Promise.race([previous, delay(index * STAGGER_MS, settled.signal)]);
			const attempt = turn.then(async () => {
				settled.signal.throwIfAborted();
				const connection = await dialer.connect(url, address, AbortSignal.any([signal, settled.signal]));
				if (won || signal.aborted) {
					connection.close();
					throw settled.signal.reason ?? signal.reason ?? new Error("Aborted");
				}
				won = true;
				settled.abort();
				return connection;
			});
			// The next one's turn comes when this fails; when it succeeds, there is no next.
			previous = attempt.then(
				() => new Promise<never>(() => undefined),
				() => undefined,
			);
			return attempt;
		});
		return await Promise.any(tries);
	} catch (error) {
		throw error instanceof AggregateError ? error.errors[0] : error;
	} finally {
		settled.abort();
	}
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		signal.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}

/** `promise`, or a rejection once `signal` aborts: a name lookup can't be cancelled. */
function until<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(signal.reason);
		if (signal.aborted) stop();
		signal.addEventListener("abort", stop, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

/**
 * A line for each saved webhook (enabled) and telemetry export this deployment doesn't send to, for the operator's log
 * as the gateway starts: a URL saved before the guard, or before the setting changed. The records are left as they are,
 * so allowing the host is all it takes. A line names the host alone, as the rest of the URL may hold a secret.
 */
export async function refusedDestinations(
	store: Pick<ComputeStore, "webhooks" | "telemetry">,
	outbound: Outbound,
): Promise<string[]> {
	const [webhooks, exports] = await Promise.all([store.webhooks.list({ enabled: true }), store.telemetry.list()]);
	const saved = [
		...webhooks.map((webhook) => ({ url: webhook.url, what: `webhook ${webhook.id} of ${webhook.accountId}` })),
		...exports.map((each) => ({ url: each.endpoint, what: `the telemetry export of ${each.accountId}` })),
	];
	const lines: string[] = [];
	for (const { url, what } of saved) {
		const why = await outbound.refusal(url);
		if (why === undefined) continue;
		const host = URL.canParse(url) ? new URL(url).host : "none";
		lines.push(`${what} is not sent to (host ${host}): its URL ${why}`);
	}
	return lines;
}
