/** A person's record and their personal account, made the first time they are seen. */

import { KantelError } from "@kantel/contracts";
import { isPlaceholderName, personName } from "../names.ts";
import { type ComputeStore, PERSONAL_ACCOUNT_PREFIX, type StoredAccount, type StoredUser } from "../store.ts";
import type { PersonIdentity } from "./principals.ts";
import { memberId } from "./standing.ts";

/**
 * The ID of the personal account a person is given when first seen: theirs alone, so a deletion of theirs knows it
 * without looking for it, however far a sign-in racing the deletion got.
 */
export const personalAccountIdOf = (userId: string): string => `${PERSONAL_ACCOUNT_PREFIX}${userId}`;

/**
 * The name a person's record should have: the one sign-in gives, else the real one stored (a sign-in that carries no
 * name never wipes it), else their email, else their user ID. A stored name that was only their email stands in for a
 * name, so a later sign-in's email replaces it.
 */
function nameFor(identity: PersonIdentity, existing: StoredUser | undefined): string {
	if (!isPlaceholderName(identity.name, identity.userId)) return identity.name.trim();
	const email = identity.email ?? existing?.email;
	if (existing !== undefined && !isPlaceholderName(existing.name, existing.id) && existing.name !== existing.email) {
		return existing.name;
	}
	return personName({ userId: identity.userId, email });
}

/**
 * A person's owner membership and personal account, each only while they are active (`PersonWrites`) and only if
 * absent: a retirement landing in between stops the rest, and the deletion that retired them finds whatever had landed
 * before (by its ID, which is theirs: `personalAccountIdOf`).
 */
async function provisionPersonal(
	store: ComputeStore,
	user: StoredUser,
	account: StoredAccount,
	now: number,
): Promise<void> {
	await store.personWrites.insertMember({
		id: memberId(account.id, user.id),
		accountId: account.id,
		userId: user.id,
		role: "owner",
		joinedAt: now,
	});
	await store.personWrites.insertAccount(account, user.id);
}

/**
 * The person's user record, made with their personal account the first time they are seen, and kept up to date. Their
 * personal account is named as they are, and renamed with them unless they renamed it (one made while gateways named
 * people by their user ID is).
 */
export async function ensurePerson(
	store: ComputeStore,
	identity: PersonIdentity,
	now: number,
	again = true,
): Promise<StoredUser> {
	return (await ensurePersonLoaded(store, identity, now, await store.users.get(identity.userId), again)).user;
}

export async function ensurePersonLoaded(
	store: ComputeStore,
	identity: PersonIdentity,
	now: number,
	existing: StoredUser | undefined,
	again = true,
): Promise<{ readonly user: StoredUser; readonly wrote: boolean }> {
	const superAdmin = identity.superAdmin === true;
	const name = nameFor(identity, existing);
	if (existing !== undefined) {
		// Retired by their account deletion: never let in, nor made again.
		if (existing.retiredAt !== undefined) throw new KantelError("forbidden", "This account has been deleted");
		let wrote = false;
		// A first sign-in that stopped after making them, before their membership or account: finished now, as it would
		// have been (both inserts are only-if-absent and only while they are active, so this can be made any number of
		// times). Once marked `provisioned`, subsequent warm calls skip these two reads.
		const needsProvisionCheck =
			existing.provisioned !== true && existing.personalAccountId === personalAccountIdOf(existing.id);
		if (needsProvisionCheck) {
			const [account, member] = await Promise.all([
				store.accounts.get(existing.personalAccountId),
				store.members.get(memberId(existing.personalAccountId, existing.id)),
			]);
			if (account === undefined || member === undefined) {
				wrote = true;
				await provisionPersonal(
					store,
					existing,
					{
						id: existing.personalAccountId,
						kind: "personal",
						name: existing.name,
						defaultVisibility: "private",
						createdAt: now,
					},
					now,
				);
			}
		}
		const email = identity.email ?? existing.email;
		const profileChanged = existing.name !== name || existing.email !== email || existing.superAdmin !== superAdmin;
		if (profileChanged || needsProvisionCheck) {
			// An update of the record as it is, never a write over a retirement that landed meanwhile.
			const updated = await store.users.update(existing.id, (current) =>
				current.retiredAt !== undefined
					? undefined
					: {
							...current,
							name,
							superAdmin,
							...(needsProvisionCheck ? { provisioned: true as const } : {}),
							...(email === undefined ? {} : { email }),
						},
			);
			if (updated === undefined) throw new KantelError("forbidden", "This account has been deleted");
			wrote = true;
			if (existing.name !== name) {
				// Unless they renamed it themselves, as the account is when the write lands: a name saved meanwhile stays.
				await store.accounts.update(existing.personalAccountId, (personal) =>
					personal.name !== name && (personal.name === existing.name || isPlaceholderName(personal.name, existing.id))
						? { ...personal, name }
						: undefined,
				);
			}
			return { user: updated, wrote };
		}
		return { user: existing, wrote };
	}
	const account: StoredAccount = {
		id: personalAccountIdOf(identity.userId),
		kind: "personal",
		name,
		defaultVisibility: "private",
		createdAt: now,
	};
	const user: StoredUser = {
		id: identity.userId,
		name,
		superAdmin,
		personalAccountId: account.id,
		createdAt: now,
		...(identity.email === undefined ? {} : { email: identity.email }),
	};
	// The person first, unique by their ID: two first sign-ins make one, and the other carries on as an existing person.
	if (!(await store.users.insert(user))) {
		if (!again) throw new KantelError("conflict", "This person was being made by another call; try again");
		return ensurePersonLoaded(store, identity, now, await store.users.get(identity.userId), false);
	}
	await provisionPersonal(store, user, account, now);
	const marked = await store.users.update(user.id, (current) =>
		current.retiredAt !== undefined ? undefined : { ...current, provisioned: true as const },
	);
	if (marked === undefined) {
		throw new KantelError("forbidden", "This account has been deleted");
	}
	return { user: marked, wrote: true };
}
