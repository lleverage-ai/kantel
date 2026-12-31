// The account's egress proxy settings.

import { KantelApiError, type ProxySettings, type PutProxySettingsBody } from "@kantel/api/sdk";
import { type ProxySource, sameProxySettings } from "@kantel/ui";
import { type Context, isCode, notYet } from "./shared.ts";

type UiProxySettings = Awaited<ReturnType<ProxySource["get"]>>;
type UiProxyChange = Parameters<ProxySource["update"]>[1];
type UiEgressPolicy = UiProxySettings["policy"];

/** The API's default action and allow list as the UI's policy: deny with nothing allowed is closed. */
function policyOf(settings: ProxySettings): UiEgressPolicy {
	if (settings.defaultAction === "allow") return "open";
	return settings.allow.length === 0 ? "closed" : "allowlist";
}

function proxyOf(settings: ProxySettings): UiProxySettings {
	return {
		accountId: settings.accountId,
		enabled: settings.enabled,
		policy: policyOf(settings),
		allow: settings.allow,
		deny: settings.deny,
		...(settings.upstream === undefined
			? {}
			: { upstream: { url: settings.upstream.url, authSet: settings.upstream.headerNames.length > 0 } }),
		// No `logRequests`: the API keeps each sandbox's newest requests, with no switch.
	};
}

/**
 * The UI's upstream credentials as the header the API sends the upstream: `user:password` as Basic, anything else as
 * a bearer token.
 */
function proxyAuthorisation(auth: string): string {
	if (!auth.includes(":")) return `Bearer ${auth}`;
	const bytes = new TextEncoder().encode(auth);
	return `Basic ${btoa(String.fromCharCode(...bytes))}`;
}

/** How many times a change is made on a fresh read when Kantel says the settings changed since it read them. */
const PROXY_ATTEMPTS = 3;

/**
 * A PUT replaces the settings, so what a change leaves out is sent as it is now: as read just before, and sent with
 * that read as the API's `expected`, so a change someone made in between is never undone. Kantel refuses such a write
 * with `conflict`, and a change with no `expected` of its own is made again on a fresh read. One made from the caller's
 * own read (`change.expected`) is refused when the settings no longer are that read, for the caller to redo.
 */
export function proxySource({ api }: Context): ProxySource {
	return {
		get: async (accountId) => proxyOf(await api.getProxySettings({ account: accountId })),
		update: async (accountId, change) => {
			if (change.logRequests === false) throw notYet("Kantel's API always keeps each sandbox's newest requests.");
			for (let attempt = 1; ; attempt++) {
				const current = await api.getProxySettings({ account: accountId });
				if (change.expected !== undefined && !sameProxySettings(change.expected, proxyOf(current))) {
					throw new KantelApiError(
						409,
						"conflict",
						"The proxy settings changed since you read them; read them again and redo the change",
					);
				}
				try {
					return proxyOf(await api.putProxySettings(proxyBody(accountId, change, current)));
				} catch (error) {
					if (change.expected !== undefined || attempt >= PROXY_ATTEMPTS || !isCode(error, "conflict")) throw error;
				}
			}
		},
	};
}

/** The PUT that makes `change` of `current`, the settings as read, with them as its `expected`. */
function proxyBody(accountId: string, change: UiProxyChange, current: ProxySettings): PutProxySettingsBody {
	const policy = change.policy ?? policyOf(current);
	let upstream: PutProxySettingsBody["upstream"];
	if (change.upstream === null) upstream = null;
	else if (change.upstream !== undefined) {
		const { url, auth } = change.upstream;
		// No `auth` keeps the upstream's credentials; an empty one removes them.
		upstream =
			auth === undefined
				? { url }
				: { url, headers: auth === "" ? {} : { "Proxy-Authorization": proxyAuthorisation(auth) } };
	} else if (current.upstream !== undefined) upstream = { url: current.upstream.url };
	return {
		account: accountId,
		enabled: change.enabled ?? current.enabled,
		defaultAction: policy === "open" ? "allow" : "deny",
		// Closed is deny with nothing allowed.
		allow: policy === "closed" ? [] : (change.allow ?? current.allow),
		deny: change.deny ?? current.deny,
		...(upstream === undefined ? {} : { upstream }),
		// The UI has no attribution switch: it stays as it is.
		attribution: current.attribution,
		expected: current,
	};
}
