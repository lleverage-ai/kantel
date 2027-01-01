/**
 * An account's proxy settings: read, and replaced, which sends its running sandboxes their egress again.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { actingAccount, type Principal, requireScope } from "../auth.ts";
import { changedSince, checkUrl, proxyKey, requireUnchanged, unsetProxy } from "../environments/environment-forms.ts";
import { type ComputeStore, replaceRecord, type StoredProxy } from "../store.ts";
import { requireSameOrigin, type StoredSecrets } from "../stored-secrets.ts";
import type { PolicyChanges } from "./policy-changes.ts";
import {
	holdsCredentials,
	isAuthorisation,
	type ReadProxy,
	splitUpstream,
	upstreamKey,
	upstreamView,
	withCredentials,
	withoutAuthorisation,
} from "./upstream-credentials.ts";

type ProxyRoutes = "getProxySettings" | "putProxySettings";

export interface ProxyHandlersOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly secrets: StoredSecrets;
	readonly readProxy: ReadProxy;
	readonly policy: Pick<PolicyChanges, "changing">;
}

export function createProxyHandlers(
	options: ProxyHandlersOptions,
): Pick<RouteHandlers<SignedInComputeRoutes, Principal>, ProxyRoutes> {
	const { store, now, secrets, readProxy } = options;
	const { changing } = options.policy;

	const proxyView = (proxy: StoredProxy): computeSchema.ProxySettings => ({
		accountId: proxy.accountId,
		enabled: proxy.enabled,
		defaultAction: proxy.defaultAction,
		allow: [...proxy.allow],
		deny: [...proxy.deny],
		upstream: upstreamView(proxy),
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
			const { url = "", credentials } = body.upstream ? splitUpstream(body.upstream.url) : {};
			let given = body.upstream?.headers && withCredentials(body.upstream.headers, credentials);
			/** The `upstreamKey` of the settings `given` keeps header values of, where it adds the URL's credentials to them. */
			let addedTo: string | undefined;
			if (body.upstream && given === undefined) {
				const read = await readProxy(account.id);
				if (credentials !== undefined) {
					const values = read === undefined ? {} : await secrets.upstream.open(read);
					given = { ...withoutAuthorisation(values), ...credentials };
					addedTo = upstreamKey(read);
				}
			}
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
			// Running sandboxes take them now where the backend can; the rest when they next boot. Each with its own
			// protected hosts and grants.
			const settings = await changing({ accountId: account.id }, (owe) =>
				replaceRecord<StoredProxy>(
					{
						insert: (record) => store.proxies.insert(record, owe()),
						update: (id, change) => store.proxies.update(id, change, undefined, () => owe()),
					},
					account.id,
					what,
					(existing) => {
						// Settings never written read as `unsetProxy`'s.
						requireUnchanged(expected, proxyKey(proxyView(existing ?? unsetProxy(account))), what);
						const saved = existing && upstreamView(existing);
						if (saved && body.upstream) {
							const headerNames = saved.headerNames.filter(
								(name) => credentials === undefined || !isAuthorisation(name),
							);
							requireSameOrigin({ url: saved.url, headerNames }, body.upstream, "The upstream");
						}
						requireUnchanged(addedTo, upstreamKey(existing), what);
						// Kept header values are those just read, but for ones an older gateway has put in the URL since.
						if (body.upstream && given === undefined && holdsCredentials(existing)) {
							throw new KantelError("conflict", changedSince(what));
						}
						return replacing(existing);
					},
				),
			);
			// Header values kept from before may be in the clear.
			await secrets.upstream.convert(settings);
			return proxyView(settings);
		},
	};
}
