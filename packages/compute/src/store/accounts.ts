/** Accounts, personal ones and organisations, and who is in them. Those who own them change through `owners.ts`. */
import type { computeSchema } from "@kantel/api";

export interface StoredAccount {
	readonly id: string;
	readonly kind: computeSchema.AccountKind;
	readonly name: string;
	readonly defaultVisibility: computeSchema.SandboxVisibility;
	/** An organisation's members' personal tokens may act in it unless `blocked`; absent is `allowed`. */
	readonly personalTokens?: computeSchema.PersonalTokenPolicy;
	/** Each saved snapshot is kept on two hosts of its pool (`snapshot-copies.ts`) unless this is false; absent is on. */
	readonly snapshotCopies?: boolean;
	readonly createdAt: number;
	/**
	 * When its deletion closed it, for good: its person's account deletion (`deleteCaller`), or an organisation's own
	 * (`deleteOrganisation`). From then on nothing new is stored in it, and the deletion, made again if it fails, clears
	 * it and removes it.
	 */
	readonly closedAt?: number;
	/**
	 * Since when an organisation's deletion is being decided: while it is, nothing its people must delete themselves is
	 * newly made in it (a sandbox, a saved snapshot, a bundle), so that none lands as it is checked for them. Everything
	 * else goes on as before, as the deletion may be refused: then this goes, and else it closes (`closedAt`).
	 */
	readonly closingAt?: number;
}

/** A person's role in an account; its ID is `<accountId>:<userId>`. */
export interface StoredMember {
	readonly id: string;
	readonly accountId: string;
	readonly userId: string;
	readonly role: computeSchema.MemberRole;
	readonly joinedAt: number;
	/**
	 * Tells this membership from any other the person has had or will have here, made at random as they join. Absent from
	 * one an older gateway wrote, which its `joinedAt` tells apart (`membershipOf`).
	 */
	readonly joinId?: string;
}

export interface StoredInvite {
	readonly id: string;
	readonly accountId: string;
	readonly role: computeSchema.MemberRole;
	readonly email?: string;
	/** The SHA-256 hex of the join code. */
	readonly codeHash: string;
	readonly expiresAt: number;
	readonly createdAt: number;
	readonly usedAt?: number;
	readonly usedBy?: string;
	readonly revokedAt?: number;
}

/** Personal accounts made for a person get this, then their user ID (`personalAccountIdOf` in auth/ensure-person.ts). */
export const PERSONAL_ACCOUNT_PREFIX = "acc_p_";
