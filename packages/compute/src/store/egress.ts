/**
 * The egress log (`EgressStore`), in memory here and in SQL in `egress-sql.ts`; `egress-log.ts` reads it for the API.
 */
import type { computeSchema } from "@kantel/api";
import type { Collection, NewestCursor } from "./collection.ts";
import { type MemoryTable, recordsOf } from "./memory.ts";
import type { StoredSandbox } from "./sandboxes.ts";

/** One entry of a sandbox's egress log, as its host reported it; the newest `MAX_EGRESS_ENTRIES` are kept per sandbox. */
export type StoredEgressEntry = computeSchema.EgressEntry & {
	readonly sandboxId: string;
	readonly accountId: string;
};

/**
 * Fast-path egress log writes on SQL stores: batch-inserts and trims in SQL without loading a sandbox's whole log into
 * memory, deletes one sandbox's log in one statement, and prunes expired egress of deleted
 * sandboxes in bounded cursor batches.
 */
export interface EgressWrites {
	/**
	 * Adds these entries, all of one account, to their sandboxes' logs only while that account is open. Answers whether
	 * any row landed.
	 */
	append(entries: readonly StoredEgressEntry[]): Promise<boolean>;
	/** Leaves the sandbox's log its newest `maxEntries`. It reads that many places however few go, so not at every append. */
	trim(sandboxId: string, maxEntries: number): Promise<void>;
	deleteForSandbox(sandboxId: string): Promise<void>;
	pruneDeleted(
		afterSeq: number,
		before: number,
		limit: number,
	): Promise<{ readonly removed: number; readonly nextAfterSeq: number; readonly done: boolean }>;
}

/** Whose entries a reader follows: an account's, or one of its sandboxes' alone. */
export interface FollowedLog {
	readonly accountId: string;
	readonly sandboxId?: string;
}

/** What of an entry the store narrows `at` by, before sending full rows back. */
export interface EgressEntryFilter {
	readonly decision?: StoredEgressEntry["decision"] | undefined;
	readonly swapped?: boolean | undefined;
	/** A place always returned with the matches so a page that matched nothing still knows where the next begins. */
	readonly keepSeq?: number | undefined;
}

/** One row read from an account's newest-first egress index (`EgressReads.accountEntries`). */
export interface AccountEgressRow {
	readonly seq: number;
	readonly id: string;
	readonly at: number;
	readonly sandboxId: string;
	/** The full entry when it matched `filter` (or when no `filter` was given). */
	readonly entry?: StoredEgressEntry;
}

/** Reads of the egress log, by the indexes it has: `egress-log.ts` makes one log of several sandboxes' with them. */
export interface EgressReads {
	/** The next `take` places in each sandbox's log, newest first, strictly past `after`; one list for each asked for. */
	places(
		logs: readonly { readonly sandboxId: string; readonly after?: NewestCursor }[],
		take: number,
	): Promise<readonly (readonly NewestCursor[])[]>;
	/** The entries at these places in the store, by place, narrowed by `filter` where given. One trimmed since is missing. */
	at(seqs: readonly number[], filter?: EgressEntryFilter): Promise<ReadonlyMap<number, StoredEgressEntry>>;
	/**
	 * Up to `limit` entries of `accountId`'s log, newest first (`at DESC, seq DESC`), strictly past `after`.
	 * When `filter` is given, non-matching entries omit `entry` so full payloads aren't sent back while keeping their
	 * place and `sandboxId` for visibility checks and cursor tracking.
	 */
	accountEntries(
		accountId: string,
		options: {
			readonly after?: NewestCursor | undefined;
			readonly limit: number;
			readonly filter?: Pick<EgressEntryFilter, "decision" | "swapped"> | undefined;
		},
	): Promise<readonly AccountEgressRow[]>;
	/** The ID of the log's last entry to arrive, where a reader of what arrives from now on begins; `""` for none. */
	arrivals(log: FollowedLog): Promise<string>;
	/**
	 * The log's entries that arrived after `last`, in the order they did, and the last of them, where the next read
	 * begins. `last` is any entry of the account's, so a sandbox's log is followed from another's too. None where more
	 * than `limit` did, or `last` is gone, or isn't the account's: the log is to be read again.
	 */
	arrived(
		log: FollowedLog,
		last: string,
		limit: number,
	): Promise<{ readonly entries: readonly StoredEgressEntry[]; readonly last: string } | undefined>;
}

/** The egress log's entries, and its writes and reads. */
export interface EgressStore {
	readonly egress: Collection<StoredEgressEntry>;
	/** Batched egress writes, per-sandbox trims and dead-sandbox pruning. */
	readonly egressWrites: EgressWrites;
	readonly egressReads: EgressReads;
}

/** `EgressWrites` over memory tables, matching the SQL store's ordering, trimming and cursor pruning. */
function memoryEgressWrites(
	egress: MemoryTable<StoredEgressEntry>,
	sandboxes: MemoryTable<StoredSandbox>,
): EgressWrites {
	return {
		async append(entries) {
			for (const entry of entries) egress.set(entry);
			return entries.length > 0;
		},
		async trim(sandboxId, maxEntries) {
			const ordered = egress
				.entries()
				.filter(({ record }) => record.sandboxId === sandboxId)
				.sort((a, b) => b.record.at - a.record.at || b.seq - a.seq);
			for (const stale of ordered.slice(Math.max(0, maxEntries))) egress.remove(stale.record.id);
		},
		async deleteForSandbox(sandboxId) {
			for (const { record } of egress.entries()) {
				if (record.sandboxId === sandboxId) egress.remove(record.id);
			}
		},
		async pruneDeleted(afterSeq, before, limit) {
			const batch = Math.max(1, Math.min(limit, 500));
			const rows = egress
				.entries()
				.filter(({ seq }) => seq > afterSeq)
				.slice(0, batch);
			if (rows.length === 0) return { removed: 0, nextAfterSeq: afterSeq, done: true };
			let removed = 0;
			for (const { record } of rows) {
				if (record.at >= before) continue;
				const sandbox = sandboxes.records.get(record.sandboxId);
				if (sandbox === undefined || sandbox.state === "deleted") {
					if (egress.remove(record.id)) removed++;
				}
			}
			const last = rows.at(-1);
			return {
				removed,
				nextAfterSeq: last === undefined ? afterSeq : last.seq,
				done: rows.length < batch,
			};
		},
	};
}

/** `EgressReads` over a memory table. */
function memoryEgressReads(egress: MemoryTable<StoredEgressEntry>): EgressReads {
	const ofAccount = (accountId: string) => recordsOf(egress).filter((entry) => entry.accountId === accountId);
	const isOf = (sandboxId: string | undefined) => (entry: StoredEgressEntry) =>
		sandboxId === undefined || entry.sandboxId === sandboxId;
	return {
		places: async (logs, take) =>
			logs.map(({ sandboxId, after }) =>
				egress
					.entries()
					.filter(({ record }) => record.sandboxId === sandboxId)
					.map(({ record, seq }) => ({ at: record.at, seq }))
					.filter(({ at, seq }) => after === undefined || at < after.at || (at === after.at && seq < after.seq))
					.sort((a, b) => b.at - a.at || b.seq - a.seq)
					.slice(0, take),
			),
		async at(seqs, filter) {
			const wanted = new Set(seqs);
			const narrowed = filter !== undefined && (filter.decision !== undefined || filter.swapped !== undefined);
			return new Map(
				egress.entries().flatMap(({ record, seq }) => {
					if (!wanted.has(seq)) return [];
					if (narrowed && seq !== filter.keepSeq) {
						if (filter.decision !== undefined && record.decision !== filter.decision) return [];
						if (filter.swapped !== undefined && record.swapped.length > 0 !== filter.swapped) return [];
					}
					return [[seq, structuredClone(record)]];
				}),
			);
		},
		async accountEntries(accountId, { after, limit, filter }) {
			const narrowed = filter !== undefined && (filter.decision !== undefined || filter.swapped !== undefined);
			return egress
				.entries()
				.filter(({ record }) => record.accountId === accountId)
				.filter(
					({ record, seq }) =>
						after === undefined || record.at < after.at || (record.at === after.at && seq < after.seq),
				)
				.sort((a, b) => b.record.at - a.record.at || b.seq - a.seq)
				.slice(0, Math.max(0, limit))
				.map(({ record, seq }): AccountEgressRow => {
					const matched =
						!narrowed ||
						((filter.decision === undefined || record.decision === filter.decision) &&
							(filter.swapped === undefined || record.swapped.length > 0 === filter.swapped));
					return {
						seq,
						id: record.id,
						at: record.at,
						sandboxId: record.sandboxId,
						...(matched ? { entry: structuredClone(record) } : {}),
					};
				});
		},
		arrivals: async ({ accountId, sandboxId }) => ofAccount(accountId).filter(isOf(sandboxId)).at(-1)?.id ?? "",
		async arrived({ accountId, sandboxId }, last, limit) {
			const all = ofAccount(accountId);
			const from = last === "" ? 0 : all.findIndex(({ id }) => id === last) + 1;
			const entries = structuredClone(all.slice(from).filter(isOf(sandboxId)));
			if ((last !== "" && from === 0) || entries.length > limit) return undefined;
			return { entries, last: entries.at(-1)?.id ?? last };
		},
	};
}

/** `EgressStore` over memory tables. */
export const memoryEgress = (
	egress: MemoryTable<StoredEgressEntry>,
	sandboxes: MemoryTable<StoredSandbox>,
): EgressStore => ({
	egress: egress.collection,
	egressWrites: memoryEgressWrites(egress, sandboxes),
	egressReads: memoryEgressReads(egress),
});
