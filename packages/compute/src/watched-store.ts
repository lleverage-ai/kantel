/**
 * The store as every other part has it: each write of a sandbox is told to the live feed, and to whoever listens (the
 * deployment's wakes, the GitHub runner broker). Those are made of parts that need the store, so they are made after it
 * and listen, rather than the store be given them. It keeps who listens, and nothing of what it tells.
 */
import { type LiveFeed, watchSandboxes } from "./live.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";

export interface WatchedStoreOptions {
	/** The store itself, whose writes nobody hears of. */
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly live: Pick<LiveFeed, "publish">;
}

export interface WatchedStore {
	readonly store: ComputeStore;
	/** Tells `listener` of every write of a sandbox, whatever it changed, before the feed. */
	onWrite(listener: (record: StoredSandbox) => void): void;
	/** Tells `listener` of each change the feed is told of but a delete, after it, with the record as it was before (absent for a new one). */
	onChange(listener: (record: StoredSandbox, before: StoredSandbox | undefined) => void): void;
}

export function createWatchedStore(options: WatchedStoreOptions): WatchedStore {
	const { now, live } = options;
	const writes: ((record: StoredSandbox) => void)[] = [];
	const changes: ((record: StoredSandbox, before: StoredSandbox | undefined) => void)[] = [];
	const written = (record: StoredSandbox) => {
		for (const listener of writes) listener(record);
	};
	const changed = (record: StoredSandbox, before: StoredSandbox | undefined) => {
		for (const listener of changes) listener(record, before);
	};
	// Every change of a sandbox's state is a write of its record, so the feed publishes from the store itself: whoever moved
	// it (a call, the sweep's auto-stop, a host's report), the watchers hear of it (`live.ts`).
	const notifySandboxInserted = (record: StoredSandbox) => {
		written(record);
		live.publish({ sandboxId: record.id, accountId: record.accountId, state: record.state, at: now() }, record);
		changed(record, undefined);
	};
	const watched = (sandboxes: ComputeStore["sandboxes"]) =>
		watchSandboxes(sandboxes, (change, record) => live.publish(change, record), now, changed, written);
	const store: ComputeStore = {
		...options.store,
		sandboxes: watched(options.store.sandboxes),
		async updateSandboxWithinLimit(sandboxId, change, limit) {
			let full = false;
			const update = async (id: string, by: typeof change) => {
				const answer = await options.store.updateSandboxWithinLimit(id, by, limit);
				full = answer === "full";
				return answer === "full" ? undefined : answer;
			};
			const updated = await watched({ ...options.store.sandboxes, update }).update(sandboxId, change);
			return full ? "full" : updated;
		},
		async putSnapshotOf(snapshot, change, late, reserved) {
			let wasLate = false;
			const update = async (_id: string, by: typeof change) => {
				const answer = await options.store.putSnapshotOf(snapshot, by, late, reserved);
				wasLate = answer === "late";
				return answer === "late" ? undefined : answer;
			};
			const updated = await watched({ ...options.store.sandboxes, update }).update(snapshot.sandboxId, change);
			return wasLate ? "late" : updated;
		},
		nameSnapshot: (sandboxId, snapshotId, change) =>
			watched({
				...options.store.sandboxes,
				update: (id, by) => options.store.nameSnapshot(id, snapshotId, by),
			}).update(sandboxId, change),
		async insertSandboxesWithinLimit(records, accountId, limit) {
			const inserted = await options.store.insertSandboxesWithinLimit(records, accountId, limit);
			if (inserted) for (const record of records) notifySandboxInserted(record);
			return inserted;
		},
		// As `watchSandboxes` publishes a delete.
		async withdrawSandboxes(ids) {
			const withdrawn = await options.store.withdrawSandboxes(ids);
			for (const record of withdrawn) {
				const { id, accountId, state } = record;
				live.publish({ sandboxId: id, accountId, state: "deleted", previousState: state, at: now() }, record);
			}
			return withdrawn;
		},
	};

	return {
		store,
		onWrite: (listener) => void writes.push(listener),
		onChange: (listener) => void changes.push(listener),
	};
}
