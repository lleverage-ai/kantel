/** One pass of an organisation's deletion: `organisationPass` is the order it goes in, and why. */
import { KantelError } from "@kantel/contracts";
import { type AccountClearing, forgetAll, forgetAnswers, type HoldDeletion } from "./account-clearing.ts";
import type { AccountFence } from "./account-fence.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeStore, StoredOrganisationDeletion } from "./store.ts";

/** What an owner is told who deletes an organisation with something left that only its people may let go. */
export const ORGANISATION_NOT_EMPTY = "Delete the organisation's sandboxes, saved snapshots and bundles first";

export interface OrganisationDeletionOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly records: Pick<SandboxRecords, "undeleted">;
	readonly fence: Pick<AccountFence, "accountOpen">;
	readonly clearing: AccountClearing;
}

export interface OrganisationDeletion {
	/** Whether an organisation has what only its people may let go: a deletion of it is refused while it does. */
	holdsItsPeoples(accountId: string): Promise<boolean>;
	/**
	 * One pass of an organisation's deletion (`StoredOrganisationDeletion`), made again as a person's is. Its first
	 * decides whether it may be deleted, and calls `accepted` once it is closed.
	 */
	organisationPass(job: StoredOrganisationDeletion, hold: HoldDeletion, accepted?: () => void): Promise<void>;
}

export function createOrganisationDeletion(options: OrganisationDeletionOptions): OrganisationDeletion {
	const { store, now } = options;
	const { undeleted } = options.records;
	const { accountOpen } = options.fence;
	const { closeAccount, clearAccount } = options.clearing;

	async function organisationPass(
		job: StoredOrganisationDeletion,
		hold: HoldDeletion,
		accepted: () => void = () => undefined,
	): Promise<void> {
		const accountId = job.id;
		// Closed first, so nothing new is stored in it. Decided once: an organisation that has closed (or gone) is one
		// whose deletion was accepted.
		if (await accountOpen(accountId)) await closeIfEmpty(job, hold);
		accepted();
		// Then everyone out, and its keys with them, so nobody acts in it while the rest goes.
		await forgetAll(store.invites, { accountId });
		await forgetAll(store.members, { accountId });
		const keys = await store.apiKeys.list({ accountId });
		for (const key of keys) {
			if (key.revokedAt !== undefined) continue;
			await store.apiKeys.update(key.id, (current) =>
				current.revokedAt === undefined ? { ...current, revokedAt: now() } : undefined,
			);
		}
		await clearAccount(accountId, job, hold);
		await forgetAnswers(
			store,
			keys.map((key) => `key:${key.id}:`),
		);
	}

	/** Closes an organisation, or, where it has what only its people may let go, ends its deletion and refuses it. */
	async function closeIfEmpty(job: StoredOrganisationDeletion, hold: HoldDeletion): Promise<void> {
		const accountId = job.id;
		await store.accounts.update(accountId, (account) =>
			account.closedAt === undefined ? { ...account, closingAt: now() } : undefined,
		);
		// Asked once nothing more is made (`takesNew`), so of this and something being made, one sees the other: what was
		// kept before is found here, and what is stored after is undone by its maker. Nothing is closed yet, as that is for
		// good: what is written in a closed account is taken out (`fenceClosedAccounts`), what was there before included.
		const refused = await holdsItsPeoples(accountId);
		await hold();
		if (!refused) return closeAccount(accountId);
		await store.accounts.update(accountId, ({ closingAt: _closing, ...account }) => account);
		await store.organisationDeletions.deleteIf(accountId, (current) => current.lease?.token === job.lease?.token);
		throw new KantelError("conflict", ORGANISATION_NOT_EMPTY);
	}

	async function holdsItsPeoples(accountId: string): Promise<boolean> {
		return (
			(await undeleted({ accountId })).length > 0 ||
			(await store.snapshots.list({ accountId, kind: "saved" })).some(({ state }) => state !== "deleting") ||
			(await store.bundles.list({ accountId })).length > 0
		);
	}

	return { holdsItsPeoples, organisationPass };
}
