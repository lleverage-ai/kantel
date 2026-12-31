/**
 * The writes that can take an owner from an organisation (`OwnerWrites`), in memory here and in SQL in
 * `owners-sql.ts`.
 */
import type { StoredAccount, StoredMember } from "./accounts.ts";
import type { StoredDeletion, StoredDeparture } from "./deletions.ts";
import type { MemoryTable } from "./memory.ts";

/** What a write of `OwnerWrites` did: the membership written (or removed), or why nothing was. */
export type MemberWritten =
	| { readonly member: StoredMember }
	/** `refused`: the caller's own check of the membership as it is now (`change`, `should`) said no. */
	| { readonly kept: "missing" | "last_owner" | "refused" };

/**
 * The writes that can take an owner from an organisation. Each checks that another stays and writes in one step, so of
 * several at once, on any gateway, the one that would leave none is refused. Whoever is deleting their account (a
 * `StoredDeletion` is recorded) doesn't count as staying, though their membership goes a little later, and taking them
 * needs no check: recording it made theirs. Every write that may take an owner goes through here. (SQL: one conditional
 * statement; on Postgres they also take turns, as two there would each still see the owner the other is removing.)
 */
export interface OwnerWrites {
	/** Changes a membership as it is now; `change` answers undefined to refuse it, and may run more than once. */
	update(id: string, change: (current: StoredMember) => StoredMember | undefined): Promise<MemberWritten>;
	/**
	 * Removes the membership `departure` is of (its ID) as it is now, if `should` (given) approves it; it may run more
	 * than once. The departure is written in the same step, over any there is, so there is one exactly when someone has
	 * been taken out, and a removal that isn't made leaves whatever another wrote.
	 */
	remove(departure: StoredDeparture, should?: (current: StoredMember) => boolean): Promise<MemberWritten>;
	/**
	 * Records a person's account deletion, unless they are the last owner of an organisation (any account that exists
	 * and isn't closing, but their personal one): then answers that account's ID and records nothing. One recorded
	 * already stays as it is.
	 */
	recordDeletion(deletion: StoredDeletion): Promise<{ readonly lastOwnerOf: string } | undefined>;
	/**
	 * Inserts a new organisation and its first owner's membership, both or neither, only while that person is there and
	 * isn't deleting their account. Whether it did.
	 */
	found(account: StoredAccount, owner: StoredMember): Promise<boolean>;
}

/** `OwnerWrites` over memory tables: each is made in one turn, so nothing changes between its check and its write. */
export function memoryOwnerWrites(
	members: MemoryTable<StoredMember>,
	accounts: MemoryTable<StoredAccount>,
	deletions: MemoryTable<StoredDeletion>,
	departures: MemoryTable<StoredDeparture>,
	active: (userId: string) => boolean,
): OwnerWrites {
	const lastOwner = (member: StoredMember) =>
		member.role === "owner" &&
		!deletions.records.has(member.userId) &&
		![...members.records.values()].some(
			(other) =>
				other.accountId === member.accountId &&
				other.id !== member.id &&
				other.role === "owner" &&
				!deletions.records.has(other.userId),
		);
	return {
		async update(id, change) {
			const current = members.records.get(id);
			if (current === undefined) return { kept: "missing" };
			const next = change(structuredClone(current));
			if (next === undefined) return { kept: "refused" };
			if (next.role !== "owner" && lastOwner(current)) return { kept: "last_owner" };
			members.set(next);
			return { member: structuredClone(next) };
		},
		async remove(departure, should) {
			const current = members.records.get(departure.id);
			if (current === undefined) return { kept: "missing" };
			if (should !== undefined && !should(structuredClone(current))) return { kept: "refused" };
			if (lastOwner(current)) return { kept: "last_owner" };
			members.remove(departure.id);
			departures.set(departure);
			return { member: structuredClone(current) };
		},
		async recordDeletion(deletion) {
			if (deletions.records.has(deletion.id)) return undefined;
			for (const member of members.records.values()) {
				if (member.userId !== deletion.id || member.accountId === deletion.personalAccountId) continue;
				const account = accounts.records.get(member.accountId);
				if (account === undefined || account.closedAt !== undefined || !lastOwner(member)) continue;
				return { lastOwnerOf: member.accountId };
			}
			deletions.set(deletion);
			return undefined;
		},
		async found(account, owner) {
			if (!active(owner.userId) || deletions.records.has(owner.userId)) return false;
			// Both copied before either is written.
			const made = structuredClone({ account, owner });
			accounts.set(made.account);
			members.set(made.owner);
			return true;
		},
	};
}
