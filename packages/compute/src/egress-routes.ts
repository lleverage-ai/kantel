/**
 * The routes on sandboxes' egress: an account's log of what they reached, one sandbox's egress, and its own grants.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { actingAccount, type Principal, requireScope } from "./auth.ts";
import type { Egress } from "./egress.ts";
import { EGRESS_LOOKED_THROUGH, egressPage, egressWanted, encodeArrivals, parseArrivals } from "./egress-log.ts";
import { grantsKey, normaliseGrants, requireUnchanged } from "./environment-forms.ts";
import { encodeNewestCursor, parseNewestCursor } from "./paging.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeStore, StoredEgressEntry } from "./store.ts";
import { notFound, unique } from "./util.ts";

type EgressRoutes = "listEgress" | "getSandboxEgress" | "putSandboxGrants";

export interface EgressHandlersOptions {
	readonly store: ComputeStore;
	readonly records: Pick<SandboxRecords, "later" | "patchSandbox">;
	readonly access: Pick<SandboxAccess, "readableIn" | "readableOf" | "sandboxFor">;
	readonly egress: Pick<Egress, "egressEntryView" | "pushEgress" | "requireEnforcing" | "sandboxEgressView">;
}

export function createEgressHandlers(
	options: EgressHandlersOptions,
): Pick<RouteHandlers<SignedInComputeRoutes, Principal>, EgressRoutes> {
	const { store } = options;
	const { later, patchSandbox } = options.records;
	const { readableIn, readableOf, sandboxFor } = options.access;
	const { egressEntryView, pushEgress, requireEnforcing, sandboxEgressView } = options.egress;

	return {
		listEgress: async (principal, { query }) => {
			// One sandbox's is read as `getSandboxEgress` reads it.
			const one =
				query.sandboxId === undefined
					? undefined
					: (await sandboxFor(principal, query.sandboxId, "account:read", true)).sandbox;
			if (one !== undefined && query.account !== undefined && one.accountId !== query.account)
				throw notFound("sandbox");
			let accountId = one?.accountId;
			if (accountId === undefined) {
				const { account, role } = await actingAccount(store, principal, query.account);
				requireScope(principal, "account:read", role);
				accountId = account.id;
			}
			const followed = { accountId, ...(one === undefined ? {} : { sandboxId: one.id }) };
			const wanted = egressWanted(query);
			const answer = (
				entries: readonly StoredEgressEntry[],
				sandboxes: ReadonlyMap<string, { readonly name: string }>,
			): computeSchema.EgressLogEntry[] =>
				entries.map((entry) => ({
					...egressEntryView(entry),
					sandboxId: entry.sandboxId,
					sandboxName: sandboxes.get(entry.sandboxId)?.name ?? entry.sandboxId,
				}));
			if (query.follow !== undefined) {
				const arrived = await store.egressReads.arrived(followed, parseArrivals(query.follow), EGRESS_LOOKED_THROUGH);
				if (arrived === undefined) return { items: [] };
				const entries = arrived.entries.filter(wanted);
				const readable =
					one === undefined
						? await readableOf(principal, unique(entries.map((entry) => entry.sandboxId)), "account:read")
						: new Map([[one.id, one]]);
				const items = entries.filter((entry) => readable.has(entry.sandboxId)).sort((a, b) => b.at - a.at);
				return { items: answer(items, readable), followCursor: encodeArrivals(arrived.last) };
			}
			const { size, after } = await parseNewestCursor(query.limit, query.cursor, (id) =>
				store.seqOf("egress", id, { accountId }),
			);
			// Before the page is read, so what arrives meanwhile is in it or in what follows.
			const arrivals = query.cursor === undefined ? await store.egressReads.arrivals(followed) : undefined;
			const readable =
				one === undefined ? await readableIn(principal, accountId, "account:read") : new Map([[one.id, one]]);
			const page = await egressPage(store.egressReads, [...readable.keys()], { size, after, wanted });
			return {
				items: answer(page.items, readable),
				...(page.next === undefined ? {} : { nextCursor: encodeNewestCursor(page.next) }),
				...(arrivals === undefined ? {} : { followCursor: encodeArrivals(arrivals) }),
			};
		},

		getSandboxEgress: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "account:read", true);
			return sandboxEgressView(sandbox, query.limit ?? 100);
		},

		putSandboxGrants: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "account:admin");
			const grants = normaliseGrants(body.grants);
			if (grants.length > 0) await requireEnforcing([sandbox]);
			// Its revision moves on with them, in the one write: an egress read before has the older revision, which its host
			// ignores once this one's has come; a boot under way sees it changed and reconciles.
			const expected = body.expected === undefined ? undefined : grantsKey(body.expected);
			const changed = await patchSandbox(sandbox.id, (current) => {
				requireUnchanged(expected, grantsKey(current.grants ?? []), "The sandbox's grants");
				return { ...current, grants, egressRevision: later(current.egressRevision) };
			});
			if (changed === undefined) throw notFound("sandbox");
			if (changed.state === "running") pushEgress([changed]);
			return sandboxEgressView(changed, 100);
		},
	};
}
