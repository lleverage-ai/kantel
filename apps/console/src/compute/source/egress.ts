// What a sandbox may reach and what it has reached, and the account's egress log.

import {
	type EgressEntry as ApiEgressEntry,
	type EgressLogEntry as ApiEgressLogEntry,
	type SandboxEgress as ApiSandboxEgress,
	KantelApiError,
	type ListEgressQuery,
} from "@kantel/api/sdk";
import type {
	EgressLogPage,
	EgressSource,
	EnvironmentRef,
	ReadNewerEgress,
	EgressEntry as UiEgressEntry,
	EgressLogEntry as UiEgressLogEntry,
	SandboxEgress as UiSandboxEgress,
} from "@kantel/ui";
import { bindingOf, expectedOf, grantInput, grantOf } from "./environments.ts";
import { after, allPages, type Context, LIST_PAGE } from "./shared.ts";

/** How much of an account's egress log is read at once. */
const EGRESS_PAGE = 100;
/** How many sandboxes' logs are read at once from a gateway without `/v1/egress`. */
const LEGACY_AT_ONCE = 6;
/** The most entries kept when merging sandboxes' logs from an older gateway. */
const LEGACY_MAX_ITEMS = 1000;

const egressEntryOf = (entry: ApiEgressEntry): UiEgressEntry => {
	// A refusal's `X-Kantel-Proxy-Error` code says why when the proxy gave no reason in words.
	const reason = entry.reason ?? entry.code;
	return {
		id: entry.id,
		at: entry.at,
		method: entry.method,
		host: entry.host,
		port: entry.port,
		...(entry.path === undefined ? {} : { path: entry.path }),
		decision: entry.decision,
		...(reason === undefined ? {} : { reason }),
		...(entry.rule === undefined ? {} : { rule: entry.rule }),
		...(entry.code === undefined ? {} : { code: entry.code }),
		...(entry.variable === undefined ? {} : { variable: entry.variable }),
		...(entry.noRule === undefined ? {} : { noRule: entry.noRule }),
		swapped: entry.swapped,
		inspected: entry.inspected,
		...(entry.status === undefined ? {} : { status: entry.status }),
		bytesUp: entry.bytesUp,
		bytesDown: entry.bytesDown,
	};
};

/** A sandbox's environments, in order; a gateway from before `environments` named its one as `environment`. */
const egressEnvironmentsOf = (egress: ApiSandboxEgress): readonly EnvironmentRef[] =>
	(egress.environments ?? (egress.environment === undefined ? [] : [egress.environment])).map((environment) => ({
		id: environment.id,
		name: environment.name,
	}));

const sandboxEgressOf = (egress: ApiSandboxEgress): UiSandboxEgress => ({
	sandboxId: egress.sandboxId,
	sandboxName: egress.sandboxName,
	accountId: egress.accountId,
	environments: egressEnvironmentsOf(egress),
	protectedVariables: egress.protectedVariables.map((variable) => ({
		name: variable.name,
		placeholderPrefix: variable.placeholderPrefix,
		bindings: variable.bindings.map(bindingOf),
		...(variable.environmentId === undefined ? {} : { environmentId: variable.environmentId }),
	})),
	environmentGrants: egress.environmentGrants.map(grantOf),
	grants: egress.grants.map(grantOf),
	...(egress.pending === true ? { pending: true } : {}),
});

/** The log a sandbox's egress comes with: its newest 100. */
const ownLogOf = ({ entries, sandboxId, sandboxName }: ApiSandboxEgress): UiEgressLogEntry[] =>
	entries.map((entry) => ({ ...egressEntryOf(entry), sandboxId, sandboxName }));

const egressLogEntryOf = (entry: ApiEgressLogEntry): UiEgressLogEntry => ({
	...egressEntryOf(entry),
	sandboxId: entry.sandboxId,
	sandboxName: entry.sandboxName,
});

export function egressSource(context: Context): EgressSource {
	const { api } = context;
	const view = (egress: ApiSandboxEgress): UiSandboxEgress => {
		for (const environment of egressEnvironmentsOf(egress))
			context.environmentNames.set(environment.id, environment.name);
		return sandboxEgressOf(egress);
	};
	/** What an egress log `asked` has had since `follow`. */
	const newer =
		(asked: ListEgressQuery, follow: string): ReadNewerEgress =>
		async () => {
			const { items, followCursor } = await api.listEgress({ ...asked, follow });
			return followCursor === undefined
				? undefined
				: { items: items.map(egressLogEntryOf), newer: newer(asked, followCursor) };
		};
	const logPage = async (asked: ListEgressQuery, cursor?: string): Promise<EgressLogPage> => {
		const { items, nextCursor, followCursor } = await api.listEgress({
			...asked,
			limit: EGRESS_PAGE,
			...after(cursor),
		});
		return {
			items: items.map(egressLogEntryOf),
			...(nextCursor === undefined ? {} : { more: () => logPage(asked, nextCursor) }),
			...(followCursor === undefined ? {} : { newer: newer(asked, followCursor) }),
			// Unfiltered for this scope (the account, or one sandbox): further show/search filters need no other read.
			...(nextCursor === undefined &&
			cursor === undefined &&
			asked.decision === undefined &&
			asked.swapped === undefined &&
			asked.search === undefined
				? { whole: true as const }
				: {}),
		};
	};
	/**
	 * A gateway from before the account's log has each sandbox's: read a few at a time and merged into the newest
	 * `LEGACY_MAX_ITEMS`, so many sandboxes neither flood the gateway nor buffer unbounded rows.
	 */
	const oneByOne = async (accountId: string): Promise<EgressLogPage> => {
		const sandboxes = await allPages((cursor) =>
			api.listSandboxes({ account: accountId, all: true, limit: LIST_PAGE, ...after(cursor) }),
		);
		let items: UiEgressLogEntry[] = [];
		const unread: (string | undefined)[] = Array.from({ length: sandboxes.length });
		const left = sandboxes.entries();
		const turn = async () => {
			for (const [index, sandbox] of left) {
				try {
					const own = ownLogOf(await api.getSandboxEgress(sandbox.id));
					if (own.length === 0) continue;
					items = [...items, ...own].sort((a, b) => b.at - a.at).slice(0, LEGACY_MAX_ITEMS);
				} catch {
					unread[index] = sandbox.name;
				}
			}
		};
		await Promise.all(Array.from({ length: Math.min(LEGACY_AT_ONCE, sandboxes.length) }, turn));
		return {
			items,
			whole: true,
			unread: unread.filter((name): name is string => name !== undefined),
		};
	};
	return {
		// Its log is `log`'s to read: the fewest entries this may be asked for.
		get: async (sandboxId) => view(await api.getSandboxEgress(sandboxId, { limit: 1 })),
		log: async (accountId, { show, sandbox, search }) => {
			const asked = {
				account: accountId,
				...(sandbox === "" ? {} : { sandboxId: sandbox }),
				...(show === "denied" ? { decision: "denied" as const } : show === "swapped" ? { swapped: true } : {}),
				...(search.trim() === "" ? {} : { search: search.trim() }),
			};
			const missing = (caught: unknown): undefined => {
				if (caught instanceof KantelApiError && caught.status === 404) return undefined;
				throw caught;
			};
			const page = await logPage(asked).catch(missing);
			if (page !== undefined) return page;
			// Not there: the route, or the sandbox an old address names.
			const served =
				sandbox !== "" && (await api.listEgress({ account: accountId, limit: 1 }).catch(missing)) !== undefined;
			if (served) return { items: [] };
			if (sandbox === "") return oneByOne(accountId);
			const own = await api.getSandboxEgress(sandbox).catch(missing);
			// As the route answers it: another account's sandbox isn't in this one's log.
			return own?.accountId === accountId ? { items: ownLogOf(own), whole: true } : { items: [] };
		},
		setGrants: async (sandboxId, grants, expected) =>
			view(await api.putSandboxGrants(sandboxId, { grants: grants.map(grantInput), ...expectedOf(expected) })),
	};
}
