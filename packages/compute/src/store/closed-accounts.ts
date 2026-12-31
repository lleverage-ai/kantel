/**
 * The store as the service has it: what an account keeps beside its sandboxes is refused once the account has closed.
 */
import { KantelError } from "@kantel/contracts";
import type { ComputeStore } from "../store.ts";
import type { Collection } from "./collection.ts";
import type { StoredEvent } from "./events.ts";
import { OPERATOR_POOLS } from "./hosts.ts";
import type { Says } from "./sandboxes.ts";
import { stickyDiskNameId } from "./sticky-disks.ts";

/** Refused: the account a write is for has closed (its person deleted their account) or gone. */
export const ACCOUNT_CLOSED_MESSAGE = "This account is being deleted";

/**
 * The store, with the records an account keeps beside its sandboxes (environments, bucket sources, webhooks and their
 * deliveries, telemetry, proxy settings, join tokens, pools, events and their outbox, GitHub runner integrations and their jobs, new sticky disks, sandboxes' samples) fenced against its deletion: a write is checked once it
 * has landed, and one that landed in an account that has closed or gone is taken out again and refused. So a write
 * already under way when the account closed, however late it lands, never leaves a record behind, and an update never
 * brings a deleted record back (`update` writes only a record that is there). Sandboxes, snapshots and commands have
 * fences of their own, which know their lifecycles. Events, written on every sandbox's change, are checked behind the
 * write, so the caller waits no longer; one that landed in a closed account is still taken out again.
 */
export function fenceClosedAccounts(store: ComputeStore): ComputeStore {
	const open = async (accountId: string) => {
		const account = await store.accounts.get(accountId);
		return account !== undefined && account.closedAt === undefined;
	};
	function fenced<T extends { readonly id: string }>(
		collection: Collection<T>,
		accountOf: (record: T) => string | undefined,
		/**
		 * Check the account after the write without making the caller wait for it: no round trip added, for writes on a hot
		 * path. A record that landed in a closed account is still taken out again, a moment later.
		 */
		behind = false,
		/**
		 * Fence changes to records that exist, not only new ones. Off for records whose own cleanup must outlive the
		 * account's closing (GitHub runners: their leases and ending runners), which a closed account's writes can't add to.
		 */
		updates = true,
	): Collection<T> {
		const refuse = async (record: T): Promise<never> => {
			await collection.delete(record.id).catch(() => false);
			throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
		};
		const check = async (record: T | undefined): Promise<void> => {
			const accountId = record === undefined ? undefined : accountOf(record);
			if (record === undefined || accountId === undefined || (await open(accountId))) return;
			await refuse(record);
		};
		return {
			get: (id) => collection.get(id),
			list: (where, anyOf) => collection.list(where, anyOf),
			listNewest: (where, options) => collection.listNewest(where, options),
			delete: (id) => collection.delete(id),
			deleteIf: (id, should) => collection.deleteIf(id, should),
			async put(record) {
				await collection.put(record);
				if (behind) {
					check(record).catch(() => undefined);
					return;
				}
				await check(record);
			},
			async insert(record) {
				const inserted = await collection.insert(record);
				if (inserted) await check(record);
				return inserted;
			},
			async update(id, change, expected) {
				const updated = await collection.update(id, change, expected);
				if (updates) await check(updated);
				return updated;
			},
		};
	}
	// An event that landed in a closed account is taken out again, its outbox record first. Behind the write: one is
	// written on every sandbox's change, so a read more, but no round trip more for the caller.
	const holdEvent = (event: StoredEvent): void => {
		open(event.accountId)
			.then(async (yes) => {
				if (yes) return;
				await store.eventOutbox.delete(event.id);
				await store.events.delete(event.id);
			})
			.catch(() => undefined);
	};
	const heldSays = (says: Says | undefined): Says | undefined =>
		says && {
			events: (written, was) => says.events(written, was),
			stored(event, sandbox, wanted) {
				holdEvent(event);
				return says.stored(event, sandbox, wanted);
			},
		};
	const byAccount = <T extends { readonly accountId?: string }>(record: T) => record.accountId;
	const isAccount = <T extends { readonly id: string }>(record: T) => record.id;
	return {
		...store,
		environments: fenced(store.environments, byAccount),
		bucketSources: fenced(store.bucketSources, byAccount),
		webhooks: fenced(store.webhooks, byAccount),
		deliveries: fenced(store.deliveries, byAccount),
		completeDelivery: async (deliveryId, webhookId, apply) => {
			const updated = await store.completeDelivery(deliveryId, webhookId, apply);
			if (updated !== undefined && !(await open(updated.accountId))) {
				await store.deliveries.delete(updated.id).catch(() => false);
				await store.webhooks.delete(webhookId).catch(() => false);
				throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
			}
			return updated;
		},
		joinTokens: fenced(store.joinTokens, byAccount),
		pools: fenced(store.pools, (pool) => (pool.owner === OPERATOR_POOLS ? undefined : pool.owner)),
		// Written on every sandbox's change, so checked behind the write: one read more, no round trip more for the caller.
		events: fenced(store.events, byAccount, true),
		eventOutbox: fenced(store.eventOutbox, byAccount),
		eventWrites: {
			async put(event) {
				const wanted = await store.eventWrites.put(event);
				holdEvent(event);
				return wanted;
			},
		},
		sandboxes: {
			get: (id) => store.sandboxes.get(id),
			list: (where, anyOf) => store.sandboxes.list(where, anyOf),
			listNewest: (where, options) => store.sandboxes.listNewest(where, options),
			put: (record) => store.sandboxes.put(record),
			insert: (record) => store.sandboxes.insert(record),
			update: (id, change, expected, says) => store.sandboxes.update(id, change, expected, heldSays(says)),
			delete: (id) => store.sandboxes.delete(id),
			deleteIf: (id, should) => store.sandboxes.deleteIf(id, should),
		},
		sandboxSamples: fenced(store.sandboxSamples, byAccount),
		// Keyed by their account.
		telemetry: fenced(store.telemetry, isAccount),
		proxies: fenced(store.proxies, isAccount),
		// New ones only: their cleanup (leases, ending runners) runs on while their account closes, and consumes them.
		githubRunners: fenced(store.githubRunners, byAccount, false, false),
		async connectGithubRunners(record, key) {
			await store.connectGithubRunners(record, key);
			if (await open(record.accountId)) return;
			await store.githubRunners.delete(record.id).catch(() => false);
			await store.apiKeys.delete(key.id).catch(() => false);
			throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
		},
		githubRunnerJobs: fenced(store.githubRunnerJobs, byAccount, true),
		githubRunnerMachines: fenced(store.githubRunnerMachines, byAccount, false, false),
		stickyDisks: fenced(store.stickyDisks, byAccount),
		stickyDiskVersions: fenced(store.stickyDiskVersions, byAccount),
		stickyDiskNames: fenced(store.stickyDiskNames, byAccount),
		// A new disk only. Tombstones aren't fenced: an account's teardown writes them after it has closed, and they
		// outlive it, so hosts that were away still have the disk's versions deleted (`STICKY_TOMBSTONE_MS`). A commit
		// needs a live disk, and the teardown tombstones every disk before it reads their versions.
		stickyDiskWrites: {
			...store.stickyDiskWrites,
			async create(disk) {
				const created = await store.stickyDiskWrites.create(disk);
				if (created && !(await open(disk.accountId))) {
					await store.stickyDiskNames
						.deleteIf(stickyDiskNameId(disk.accountId, disk.name), (claim) => claim.diskId === disk.id)
						.catch(() => false);
					await store.stickyDisks.delete(disk.id).catch(() => false);
					throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
				}
				return created;
			},
		},
	};
}
