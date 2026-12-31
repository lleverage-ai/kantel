/**
 * The places an account's concurrent sandboxes limit gives: which states hold one, and the writes that take them
 * (`SandboxPlacesStore`), in memory here and in SQL in `sandbox-places-sql.ts`.
 */
import type { computeSchema } from "@kantel/api";
import type { MemoryTable } from "./memory.ts";
import type { StoredSandbox } from "./sandboxes.ts";

/** The states a sandbox counts against an account's concurrent sandboxes limit (`countActiveSandboxes`). */
export const ACTIVE_SANDBOX_STATES = [
	"starting",
	"running",
	"stopping",
] as const satisfies readonly computeSchema.SandboxState[];

/** Whether a sandbox in `state` holds one of its account's places. */
export const holdsPlace = (state: computeSchema.SandboxState): boolean =>
	(ACTIVE_SANDBOX_STATES as readonly computeSchema.SandboxState[]).includes(state);

/** Whether a sandbox's change takes one of its account's places: it begins to boot, having held none. A stop never does. */
export const takesPlace = (from: Pick<StoredSandbox, "state">, to: Pick<StoredSandbox, "state">): boolean =>
	to.state === "starting" && !holdsPlace(from.state);

/** Counts and writes of sandboxes that hold their account to its limit. */
export interface SandboxPlacesStore {
	/** Counts `accountId`'s sandboxes in `ACTIVE_SANDBOX_STATES` directly in the database via index. */
	countActiveSandboxes(accountId: string): Promise<number>;
	/**
	 * Inserts new `sandboxes` of `accountId`, all of them or none, only while its active count
	 * plus `sandboxes.length` is at most `limit` (unbounded when `limit` is undefined). Answers true if inserted, false if
	 * the limit would be exceeded.
	 */
	insertSandboxesWithinLimit(
		sandboxes: readonly StoredSandbox[],
		accountId: string,
		limit: number | undefined,
	): Promise<boolean>;
	/**
	 * Deletes these new sandboxes, those whose `sandbox.created` nobody has said yet (`createdOwed`), in one write. Answers
	 * those it deleted, as they were.
	 */
	withdrawSandboxes(ids: readonly string[]): Promise<readonly StoredSandbox[]>;
	/**
	 * As `sandboxes.update`, but a change that takes one of its account's places (`takesPlace`) is written only while the
	 * account's active count leaves one within `limit`, checked in the write as `insertSandboxesWithinLimit` checks a
	 * create's. Answers `full` when it doesn't, with nothing written.
	 */
	updateSandboxWithinLimit(
		id: string,
		change: (current: StoredSandbox) => StoredSandbox | undefined,
		limit: number,
	): Promise<StoredSandbox | "full" | undefined>;
}

/** `SandboxPlacesStore` over a memory table: read and written with no await between, so nothing else runs in the middle. */
export function memorySandboxPlaces(sandboxes: MemoryTable<StoredSandbox>): SandboxPlacesStore {
	const activeOf = (accountId: string) => {
		let count = 0;
		for (const sandbox of sandboxes.records.values()) {
			if (sandbox.accountId === accountId && holdsPlace(sandbox.state)) count++;
		}
		return count;
	};
	return {
		countActiveSandboxes: async (accountId) => activeOf(accountId),
		async insertSandboxesWithinLimit(records, accountId, limit) {
			if (limit !== undefined && activeOf(accountId) + records.length > limit) return false;
			// All copied before any is written.
			for (const record of structuredClone(records)) sandboxes.set(record);
			return true;
		},
		async withdrawSandboxes(ids) {
			const owing = ids.flatMap((id) => {
				const record = sandboxes.records.get(id);
				return record?.createdOwed === true ? [structuredClone(record)] : [];
			});
			for (const { id } of owing) sandboxes.remove(id);
			return owing;
		},
		async updateSandboxWithinLimit(id, change, limit) {
			let full = false;
			const written = await sandboxes.collection.update(id, (current) => {
				const next = change(current);
				full = next !== undefined && takesPlace(current, next) && activeOf(current.accountId) >= limit;
				return full ? undefined : next;
			});
			return full ? "full" : written;
		},
	};
}
