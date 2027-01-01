// The accounts' egress proxy settings: Lleverage's, an allow list behind its own proxy, and everyone else's, open.

import type { ProxySettings, ProxySource } from "../compute-model.ts";
import { sameProxySettings } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";
import type { FixtureState } from "./state.ts";

export const PROXY: ProxySettings = {
	accountId: LLEVERAGE.id,
	enabled: true,
	policy: "allowlist",
	allow: ["api.github.com", "*.githubusercontent.com", "registry.npmjs.org", "pypi.org", "*.pythonhosted.org"],
	deny: ["169.254.169.254"],
	upstream: { url: "https://mehen.internal.example.com:8443", authSet: true },
	logRequests: true,
};

export function createProxyFixtures({ gate }: FixtureState): ProxySource {
	const proxies = new Map<string, ProxySettings>();
	const source: ProxySource = {
		get: (accountId) =>
			gate(
				() =>
					proxies.get(accountId) ??
					(accountId === LLEVERAGE.id
						? { ...PROXY }
						: {
								accountId,
								enabled: false,
								policy: "open",
								allow: [],
								deny: [],
								logRequests: false,
							}),
			),
		update: (accountId, change) =>
			gate(async () => {
				const current = proxies.get(accountId) ?? (await source.get(accountId));
				const { upstream, expected, ...rest } = change;
				// As with Kantel's API, a change made from an older read is refused.
				if (expected !== undefined && !sameProxySettings(expected, current)) {
					throw Object.assign(
						new Error("The proxy settings changed since you read them; read them again and redo the change"),
						{ code: "conflict" },
					);
				}
				const merged: ProxySettings = { ...current, ...rest };
				// As with Kantel's API, nothing allowed is closed: closing empties the allow list, and Allowed domains with
				// none allowed reads back as closed.
				const next: ProxySettings =
					merged.policy === "closed"
						? { ...merged, allow: [] }
						: merged.policy === "allowlist" && merged.allow.length === 0
							? { ...merged, policy: "closed" }
							: merged;
				const withUpstream: ProxySettings =
					upstream === undefined
						? next
						: upstream === null
							? (({ upstream: _, ...without }) => without)(next)
							: {
									...next,
									upstream: {
										url: upstream.url,
										// No `auth` keeps the credentials; an empty one removes them.
										authSet: upstream.auth === undefined ? current.upstream?.authSet === true : upstream.auth !== "",
									},
								};
				proxies.set(accountId, withUpstream);
				return withUpstream;
			}),
	};
	return source;
}
