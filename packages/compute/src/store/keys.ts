/**
 * What a caller signs in with: API keys, personal tokens, and the device sign-ins that make them (`KeysStore`), in
 * memory here and in SQL in `keys-sql.ts`.
 */
import type { computeSchema } from "@kantel/api";
import { PERSONAL_ACCOUNT_PREFIX, type StoredAccount, type StoredMember } from "./accounts.ts";
import type { Collection } from "./collection.ts";
import type { StoredDeletion } from "./deletions.ts";
import { type MemoryTable, memoryCollection, memoryTable, removeSome } from "./memory.ts";
import type { PeopleStore } from "./people.ts";

export type StoredApiKey = computeSchema.ApiKey & {
	/**
	 * The membership of its person's in its organisation that it was made under (`membershipOf`): it ends with that one,
	 * and works under no later one. Absent for a personal account's key, and for one an older gateway made, which is
	 * taken as made under theirs now unless it is older than that (`madeUnder`).
	 */
	readonly membership?: string;
	/** The SHA-256 hex of the secret. */
	readonly secretHash: string;
	/** The person the key acts for: its maker, or its maker key's person. */
	readonly ownerUserId: string;
};

export type StoredPersonalToken = computeSchema.PersonalToken & {
	/** The SHA-256 hex of the secret. */
	readonly secretHash: string;
	/** The person it acts as. */
	readonly userId: string;
};

/** A device sign-in (`kantel login` in a browser); its ID is the SHA-256 hex of its device code. */
export interface StoredDeviceLogin {
	readonly id: string;
	/**
	 * `ABCD-EFGH`, as the device shows it: an API key's sign-in's. A personal token's keeps it in `personalUserCode`
	 * instead, which a gateway from before personal tokens never looks up, so it can't approve one as an API key.
	 */
	readonly userCode?: string;
	readonly personalUserCode?: string;
	readonly clientName: string;
	readonly state: computeSchema.DeviceLoginState;
	readonly createdAt: number;
	readonly expiresAt: number;
	/** It asked for a personal access token rather than an API key. */
	readonly personal?: boolean;
	/** The key, or personal token, made when it was approved, and its secret until the device collects it. */
	readonly apiKeyId?: string;
	readonly personalTokenId?: string;
	readonly secret?: string;
	readonly decidedBy?: string;
	readonly collectedAt?: number;
}

/** The keys, the tokens and the device sign-ins. */
export interface KeysStore {
	/**
	 * Reads an API key (by `secretHash` or `id`) together with its owner's deletion, account and membership in one store
	 * lookup (`authenticate`, `liveKeyPrincipal`), cutting four reads down to one without caching.
	 */
	loadApiKey(by: { readonly secretHash: string } | { readonly id: string }): Promise<{
		readonly key?: StoredApiKey;
		readonly deletion?: StoredDeletion;
		readonly account?: StoredAccount;
		readonly member?: StoredMember;
	}>;
	/**
	 * Reads a personal token as `loadApiKey` does a key, beside its person (`PeopleStore.loadPerson`) and their place in
	 * `accountId`, or in their personal account without one.
	 */
	loadPersonalToken(
		by: { readonly secretHash: string } | { readonly id: string },
		accountId?: string,
	): Promise<{ readonly token?: StoredPersonalToken } & Awaited<ReturnType<PeopleStore["loadPerson"]>>>;
	readonly apiKeys: Collection<StoredApiKey>;
	readonly personalTokens: Collection<StoredPersonalToken>;
	readonly deviceLogins: Collection<StoredDeviceLogin>;
	/**
	 * Deletes up to `limit` expired device sign-ins (`expiresAt <= before`) directly in the database without loading
	 * the collection into memory; answers how many rows were removed.
	 */
	pruneExpiredDeviceLogins(before: number, limit: number): Promise<number>;
	/**
	 * Counts active pending device sign-ins (`state === "pending" && expiresAt > at`) directly in the database
	 * without loading device login records into memory.
	 */
	countPendingDeviceLogins(at: number): Promise<number>;
}

/** `KeysStore` over memory tables: the keys', and those of whom they act for. */
export function memoryKeys(
	apiKeys: MemoryTable<StoredApiKey>,
	accounts: MemoryTable<StoredAccount>,
	members: MemoryTable<StoredMember>,
	deletions: MemoryTable<StoredDeletion>,
	loadPerson: PeopleStore["loadPerson"],
): KeysStore {
	const personalTokens = memoryCollection<StoredPersonalToken>();
	const deviceLogins = memoryTable<StoredDeviceLogin>();
	return {
		async loadApiKey(by) {
			const key =
				"id" in by
					? await apiKeys.collection.get(by.id)
					: (await apiKeys.collection.list({ secretHash: by.secretHash }))[0];
			if (key === undefined) return {};
			const [deletion, account, member] = await Promise.all([
				deletions.collection.get(key.ownerUserId),
				accounts.collection.get(key.accountId),
				members.collection.get(`${key.accountId}:${key.ownerUserId}`),
			]);
			return {
				key,
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
		},
		async loadPersonalToken(by, accountId) {
			const token = "id" in by ? await personalTokens.get(by.id) : (await personalTokens.list(by))[0];
			if (token === undefined) return {};
			return { token, ...(await loadPerson(token.userId, accountId ?? `${PERSONAL_ACCOUNT_PREFIX}${token.userId}`)) };
		},
		apiKeys: apiKeys.collection,
		personalTokens,
		deviceLogins: deviceLogins.collection,
		pruneExpiredDeviceLogins: async (before, limit) =>
			removeSome(deviceLogins, limit, (login) => login.expiresAt <= before),
		async countPendingDeviceLogins(at) {
			let count = 0;
			for (const login of deviceLogins.records.values()) {
				if (login.state === "pending" && login.expiresAt > at) count++;
			}
			return count;
		},
	};
}
