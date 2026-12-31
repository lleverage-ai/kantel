/** The people who sign in (`PeopleStore`), in memory here and in SQL in `people-sql.ts`. */
import type { StoredAccount, StoredInvite, StoredMember } from "./accounts.ts";
import type { Collection } from "./collection.ts";
import type { StoredDeletion } from "./deletions.ts";
import type { MemoryTable } from "./memory.ts";

export interface StoredUser {
	readonly id: string;
	readonly email?: string;
	readonly name: string;
	readonly superAdmin: boolean;
	readonly personalAccountId: string;
	readonly createdAt: number;
	/**
	 * When their account deletion retired them: kept for good, with nothing else of theirs, so nothing is made for them
	 * again (`PersonWrites`) and they are never let back in.
	 */
	readonly retiredAt?: number;
	/**
	 * Set once the person's personal account and owner membership have been provisioned (`ensurePerson`), so warm
	 * signed-in calls skip checking `accounts` and `members` on every request while still repairing half-provisioned
	 * first sign-ins.
	 */
	readonly provisioned?: true;
}

/**
 * A person's first records, written only while they are active: their user record exists and isn't retired. Checked in
 * the same write, so a retirement and one of these never pass each other: the write lands first (and the deletion that
 * retired them finds it), or it doesn't land. (SQL: one conditional insert, which on Postgres holds the user's row.)
 */
export interface PersonWrites {
	/** Inserts a personal account of `userId`'s; whether it did (not when it is there already, or they aren't active). */
	insertAccount(account: StoredAccount, userId: string): Promise<boolean>;
	/** Inserts a membership; whether it did (not when it is there already, or its person isn't active). */
	insertMember(member: StoredMember): Promise<boolean>;
	/**
	 * Inserts a membership by an invite, used up in the same write: both land or neither does. Whether they did: not when
	 * the invite is no longer as it was read (used or revoked since), its organisation has closed or gone, or
	 * `insertMember` wouldn't.
	 */
	join(invite: StoredInvite, member: StoredMember, usedAt: number): Promise<boolean>;
}

/** An account, and how many people are in it. */
export type CountedAccount = StoredAccount & { readonly memberCount: number };

/** The people, and the first records made for them. */
export interface PeopleStore {
	readonly users: Collection<StoredUser>;
	/**
	 * Reads a user's `users` and `deletions` records together in one store lookup, and optionally their `accounts` and
	 * `members` records for `accountId` (`authenticate`, `watchEvents`), cutting multiple point reads down to one without
	 * caching.
	 */
	loadPerson(
		userId: string,
		accountId?: string,
	): Promise<{
		readonly user?: StoredUser;
		readonly deletion?: StoredDeletion;
		readonly account?: StoredAccount;
		readonly member?: StoredMember;
	}>;
	/** The accounts with these IDs, in no order, each with how many people are in it, counted as it is read. */
	accountsCounted(ids: readonly string[]): Promise<CountedAccount[]>;
	/** A person's first records, only while they are active. */
	readonly personWrites: PersonWrites;
}

/** Whether a person, by their ID, is active: their record is there and isn't retired. */
export const memoryActive =
	(users: MemoryTable<StoredUser>) =>
	(userId: string): boolean => {
		const user = users.records.get(userId);
		return user !== undefined && user.retiredAt === undefined;
	};

/** `PeopleStore` over memory tables: read and written with no await between, so nothing else runs in the middle. */
export function memoryPeople(
	users: MemoryTable<StoredUser>,
	accounts: MemoryTable<StoredAccount>,
	members: MemoryTable<StoredMember>,
	invites: MemoryTable<StoredInvite>,
	deletions: MemoryTable<StoredDeletion>,
): PeopleStore {
	const active = memoryActive(users);
	return {
		users: users.collection,
		async loadPerson(userId, accountId) {
			const [user, deletion, account, member] = await Promise.all([
				users.collection.get(userId),
				deletions.collection.get(userId),
				accountId === undefined ? Promise.resolve(undefined) : accounts.collection.get(accountId),
				accountId === undefined ? Promise.resolve(undefined) : members.collection.get(`${accountId}:${userId}`),
			]);
			return {
				...(user === undefined ? {} : { user }),
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
		},
		async accountsCounted(ids) {
			const found = await accounts.collection.list(undefined, { id: ids });
			const all = [...members.records.values()];
			return found.map((account) => ({
				...account,
				memberCount: all.filter(({ accountId }) => accountId === account.id).length,
			}));
		},
		personWrites: {
			async insertAccount(account, userId) {
				if (!active(userId) || accounts.records.has(account.id)) return false;
				accounts.set(account);
				return true;
			},
			async insertMember(member) {
				if (!active(member.userId) || members.records.has(member.id)) return false;
				members.set(member);
				return true;
			},
			async join(invite, member, usedAt) {
				const account = accounts.records.get(member.accountId);
				if (account === undefined || account.closedAt !== undefined) return false;
				if (JSON.stringify(invites.records.get(invite.id)) !== JSON.stringify(invite)) return false;
				if (!active(member.userId) || members.records.has(member.id)) return false;
				members.set(member);
				invites.set({ ...invite, usedAt, usedBy: member.userId });
				return true;
			},
		},
	};
}
