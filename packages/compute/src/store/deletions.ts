/** What is still to be done for a person or an organisation being deleted, or for someone who is out of one. */

/**
 * A person's account deletion, from when it is accepted until everything of theirs has gone: its ID is their user ID.
 * The deletion is carried on from here, by the call that started it and then by the sweep, never by the person (who
 * can't sign in once it exists), so one that fails partway is finished all the same.
 */
export interface StoredDeletion extends DeletionJob {
	/**
	 * `running` until its last pass is done; then `done`, kept for good, with nothing of the person's but their user ID,
	 * so that ID is never let in, made afresh or honoured on a key again (`authenticate`, `ownerRemains`).
	 */
	readonly stage: "running" | "done";
	readonly personalAccountId: string;
	readonly name: string;
	readonly email?: string;
}

/**
 * An organisation's deletion, from when its owner asks for it until everything it had has gone: its ID is the account's.
 * It is carried on as a person's is, and removed once done: an account's ID is random, and never made again.
 */
export interface StoredOrganisationDeletion extends DeletionJob {
	readonly stage: "running";
}

/** What carrying on a deletion, pass by pass, keeps of how far it is and who has it. */
export interface DeletionJob {
	readonly id: string;
	readonly startedAt: number;
	/** When its first pass finished; its last pass, which clears what writes already under way left, comes after. */
	readonly clearedAt?: number;
	/** When it is due to be carried on (`sweep`). */
	readonly dueAt: number;
	readonly attempts: number;
	readonly lastError?: string;
	/** Who is carrying it on, until when: one gateway at a time. */
	readonly lease?: { readonly token: string; readonly until: number };
}

/**
 * What is still to do for someone who is out of an organisation, removed, having left it or having deleted their
 * account: their keys there revoked and their private sandboxes stopped. Its ID is the membership's, which it takes the
 * place of in one write (`OwnerWrites.remove`), and it stays until all of it is done. The call that removes them
 * finishes it, and the sweep does should that gateway stop first. Nothing waits on it for safety: a key without its
 * person's membership is refused already (`ownerRemains`).
 */
export interface StoredDeparture {
	readonly id: string;
	readonly accountId: string;
	readonly userId: string;
	readonly startedAt: number;
	/** When the sweep takes it up, moved on by each pass that takes it: one gateway at a time. */
	readonly dueAt: number;
}
