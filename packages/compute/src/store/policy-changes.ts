/**
 * Changes to what sandboxes may reach that may not have been told to every sandbox they are for (`PolicyChangesStore`),
 * each written with the environment or proxy settings it changed, in memory here and in SQL in `policy-changes-sql.ts`.
 */
import type { Collection } from "./collection.ts";
import type { StoredEnvironment } from "./environments.ts";
import type { MemoryTable } from "./memory.ts";
import type { StoredProxy } from "./settings.ts";

/**
 * A change to an account's proxy settings or to one of its environments, stored in the write that made it and deleted
 * once every sandbox it is for is marked with it (`../egress/policy-changes.ts`). So one still there after a while is a change
 * whose gateway stopped, or failed, before it had marked them.
 */
export interface StoredPolicyChange {
	readonly id: string;
	readonly accountId: string;
	readonly createdAt: number;
	/** The environment that changed; absent, the account's proxy settings, which every sandbox of its has. */
	readonly environmentId?: string;
	/** The environment's `secretsVersion`, where its protected values changed: its sandboxes' versions move past it. */
	readonly secretsVersion?: number;
	/**
	 * A plain variable of the environment that was set or deleted: for the sandboxes with a placeholder of its name and
	 * another environment alone, whose protected value it may now shadow, or no longer does.
	 */
	readonly shadowing?: string;
	/** The environment was deleted: it is taken off its sandboxes, whose signing versions move past `signingVersion`. */
	readonly deleted?: { readonly signingVersion?: number };
	/** The sandboxes it has yet to be marked on, once an attempt marked the rest; absent, every one it is for. */
	readonly left?: readonly string[];
}

/** The records a sandbox's policy is made of: a write of one takes the change it `owes`, stored with it or not at all. */
export interface PolicyCollection<T extends { readonly id: string }> extends Collection<T> {
	insert(record: T, owes?: StoredPolicyChange): Promise<boolean>;
	update(
		id: string,
		change: (current: T) => T | undefined,
		expected?: T,
		/** Asked of the record as it is about to be written; none where its sandboxes needn't hear of it. */
		owes?: (written: T) => StoredPolicyChange | undefined,
	): Promise<T | undefined>;
	/** `owes` is asked of the record as it is deleted. */
	delete(id: string, owes?: (deleted: T) => StoredPolicyChange): Promise<boolean>;
}

export interface PolicyChangesStore {
	readonly proxies: PolicyCollection<StoredProxy>;
	/** No two with one account and name (`environmentNameKey`): a write that would make two throws. */
	readonly environments: PolicyCollection<StoredEnvironment>;
	readonly policyChanges: Collection<StoredPolicyChange>;
}

/** A memory collection as a `PolicyCollection`. */
export function memoryPolicyCollection<T extends { readonly id: string }>(
	collection: Collection<T>,
	changes: MemoryTable<StoredPolicyChange>,
): PolicyCollection<T> {
	return {
		...collection,
		async insert(record, owes) {
			const inserted = await collection.insert(record);
			if (inserted && owes !== undefined) changes.set(owes);
			return inserted;
		},
		async update(id, change, expected, owes) {
			const written = await collection.update(id, change, expected);
			const owed = written === undefined ? undefined : owes?.(written);
			if (owed !== undefined) changes.set(owed);
			return written;
		},
		async delete(id, owes) {
			let owed: StoredPolicyChange | undefined;
			const deleted = await collection.deleteIf(id, (current) => {
				owed = owes?.(current);
				return true;
			});
			if (deleted && owed !== undefined) changes.set(owed);
			return deleted;
		},
	};
}
