/**
 * A user and password in an upstream proxy's URL (`http://user:password@proxy.example`) stand for a Proxy-Authorization
 * header, and are kept as one: with the upstream's other header values, out of the URL, which its readers are shown and
 * hosts keep on their disks. A record from before may still hold them in its URL. It is written without them the first
 * time its egress is needed, as a change its running sandboxes are sent, since a host asks for an upstream's credentials
 * by the URL it was given.
 */

import type { ComputeStore, StoredProxy } from "../store.ts";
import type { StoredSecrets } from "../stored-secrets.ts";
import type { PolicyChanges } from "./policy-changes.ts";

type HeaderValues = { readonly [name: string]: string };

const AUTHORISATION = "Proxy-Authorization";
export const isAuthorisation = (name: string): boolean => name.toLowerCase() === AUTHORISATION.toLowerCase();

/** An upstream's URL without the credentials it may carry, and those as the header they stand for. */
export function splitUpstream(given: string): { readonly url: string; readonly credentials?: HeaderValues } {
	const parsed = URL.canParse(given) ? new URL(given) : undefined;
	if (parsed === undefined || (parsed.username === "" && parsed.password === "")) return { url: given };
	// Escaped, a URL is ASCII, so this makes a string of bytes, as `btoa` takes.
	const userinfo = `${parsed.username}:${parsed.password}`.replace(/%([0-9a-f]{2})/gi, (_, byte) =>
		String.fromCharCode(Number.parseInt(byte, 16)),
	);
	parsed.username = "";
	parsed.password = "";
	// As it was given, a default port it names too, which a host from before reads its address by. One written in a way
	// only a URL parser takes is as that writes it.
	const rest = given.replace(/^(https?:\/\/)[^/?#\\]*@/i, "$1");
	const url = URL.canParse(rest) && new URL(rest).href === parsed.href ? rest : parsed.href;
	return { url, credentials: { [AUTHORISATION]: `Basic ${btoa(userinfo)}` } };
}

/** Header values with a URL's credentials among them, unless they have a Proxy-Authorization, which then stands. */
export const withCredentials = (headers: HeaderValues, credentials: HeaderValues | undefined): HeaderValues =>
	Object.keys(headers).some(isAuthorisation) ? headers : { ...headers, ...credentials };

export const withoutAuthorisation = (headers: HeaderValues): HeaderValues =>
	Object.fromEntries(Object.entries(headers).filter(([name]) => !isAuthorisation(name)));

/** An upstream as its account may see it: never a value, wherever the record holds it. */
export function upstreamView(proxy: StoredProxy): StoredProxy["upstream"] {
	if (proxy.upstream === undefined) return undefined;
	const { url, credentials } = splitUpstream(proxy.upstream.url);
	const names =
		proxy.sealedUpstreamHeaders === undefined ? Object.keys(proxy.upstreamHeaders ?? {}) : proxy.upstream.headerNames;
	return { url, headerNames: Object.keys(withCredentials(Object.fromEntries(names.map((n) => [n, ""])), credentials)) };
}

/** Whether a record still has its upstream's credentials in its URL, as a gateway from before writes them. */
export const holdsCredentials = (proxy: StoredProxy | undefined): boolean =>
	proxy?.upstream !== undefined && splitUpstream(proxy.upstream.url).credentials !== undefined;

/** An upstream's URL and header values as text, which another writer's change of either makes different. */
export const upstreamKey = (proxy: StoredProxy | undefined): string =>
	JSON.stringify([proxy?.upstream?.url, proxy?.upstreamHeaders, proxy?.sealedUpstreamHeaders]);

export interface ProxyReaderOptions {
	readonly store: Pick<ComputeStore, "proxies">;
	readonly secrets: Pick<StoredSecrets, "upstream">;
	/** Writes a record without its URL's credentials, as a change its running sandboxes are sent. */
	readonly changing: PolicyChanges["changing"];
}

/** Reads an account's proxy settings to use them: their URL never holds credentials. */
export type ReadProxy = (accountId: string) => Promise<StoredProxy | undefined>;

export function createProxyReader({ store, secrets, changing }: ProxyReaderOptions): ReadProxy {
	const read: ReadProxy = async (accountId) => {
		const stored = await store.proxies.get(accountId);
		if (stored?.upstream === undefined) return stored;
		const { credentials } = splitUpstream(stored.upstream.url);
		if (credentials === undefined) return stored;
		const upstream = upstreamView(stored);
		const kept = await secrets.upstream.keep(
			stored.id,
			withCredentials(await secrets.upstream.open(stored), credentials),
		);
		const written = await changing({ accountId }, (owe) =>
			store.proxies.update(
				stored.id,
				(current) => (upstreamKey(current) === upstreamKey(stored) ? kept({ ...current, upstream }) : undefined),
				stored,
				() => owe(),
			),
		);
		return written ?? read(accountId);
	};
	return read;
}
