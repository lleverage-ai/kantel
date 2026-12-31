/**
 * An account's proxy settings: read, and replaced, which sends its running sandboxes their egress again.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { actingAccount, type Principal, requireScope } from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import type { Egress } from "./egress.ts";
import { checkUrl, proxyKey, requireUnchanged, unsetProxy } from "./environment-forms.ts";
import { type ComputeStore, replaceRecord, type StoredProxy, type StoredSandbox } from "./store.ts";
import { requireSameOrigin, type StoredSecrets } from "./stored-secrets.ts";

type ProxyRoutes = "getProxySettings" | "putProxySettings";

export interface ProxyHandlersOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly secrets: StoredSecrets;
	readonly egress: Pick<Egress, "bumpEgress" | "pushEgress">;
}

export function createProxyHandlers(
	options: ProxyHandlersOptions,
): Pick<RouteHandlers<SignedInComputeRoutes, Principal>, ProxyRoutes> {
	const { store, backend, now, secrets } = options;
	const { bumpEgress, pushEgress } = options.egress;

	const proxyView = (proxy: StoredProxy): computeSchema.ProxySettings => ({
		accountId: proxy.accountId,
		enabled: proxy.enabled,
		defaultAction: proxy.defaultAction,
		allow: [...proxy.allow],
		deny: [...proxy.deny],
		upstream:
			proxy.upstream === undefined
				? undefined
				: {
						url: proxy.upstream.url,
						headerNames:
							proxy.sealedUpstreamHeaders === undefined
								? Object.keys(proxy.upstreamHeaders ?? {})
								: [...proxy.upstream.headerNames],
					},
		attribution: proxy.attribution,
		updatedAt: proxy.updatedAt,
	});

	return {
		getProxySettings: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const stored = await store.proxies.get(account.id);
			return proxyView(stored ?? unsetProxy(account));
		},

		putProxySettings: async (principal, { body }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			if (body.upstream !== undefined && body.upstream !== null) checkUrl(body.upstream.url, "The upstream");
			const given = body.upstream?.headers;
			const withGiven = given === undefined ? undefined : await secrets.upstream.keep(account.id, given);
			/** The settings the body makes of `existing`, which keeps its upstream's header values when none are given. */
			const replacing = (existing: StoredProxy | undefined): StoredProxy => {
				const settings: StoredProxy = {
					id: account.id,
					accountId: account.id,
					enabled: body.enabled,
					defaultAction: body.defaultAction ?? "allow",
					allow: [...(body.allow ?? [])],
					deny: [...(body.deny ?? [])],
					attribution: body.attribution === true,
					updatedAt: now(),
				};
				if (body.upstream === undefined || body.upstream === null) return settings;
				const { url } = body.upstream;
				if (given !== undefined && withGiven !== undefined) {
					return withGiven({ ...settings, upstream: { url, headerNames: Object.keys(given) } });
				}
				return {
					...settings,
					upstream: {
						url,
						headerNames: existing === undefined ? [] : (proxyView(existing).upstream?.headerNames ?? []),
					},
					upstreamHeaders: existing?.upstreamHeaders ?? {},
					...(existing?.sealedUpstreamHeaders === undefined
						? {}
						: { sealedUpstreamHeaders: existing.sealedUpstreamHeaders }),
				};
			};
			const what = "The proxy settings";
			const expected = body.expected && proxyKey(body.expected);
			const settings = await replaceRecord(store.proxies, account.id, what, (existing) => {
				// Settings never written read as `unsetProxy`'s.
				requireUnchanged(expected, proxyKey(proxyView(existing ?? unsetProxy(account))), what);
				if (body.upstream) requireSameOrigin(existing?.upstream, body.upstream, "The upstream");
				return replacing(existing);
			});
			// Header values kept from before may be in the clear.
			await secrets.upstream.convert(settings);
			// Running sandboxes take them now where the backend can; the rest when they next boot. Each with its own
			// protected hosts and grants.
			if (backend.updateEgress !== undefined) {
				// Each one's revision moves on first, so a boot under way reconciles, and an egress read before is ignored.
				const live = await store.sandboxes.list({ accountId: account.id }, { state: ["running", "starting"] });
				const bumped = await Promise.all(live.map((sandbox) => bumpEgress(sandbox.id)));
				pushEgress(
					bumped.filter((sandbox): sandbox is StoredSandbox => sandbox !== undefined && sandbox.state === "running"),
				);
			}
			return proxyView(settings);
		},
	};
}
