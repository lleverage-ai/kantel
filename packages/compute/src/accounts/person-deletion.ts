/** One pass of a person's account deletion: `personPass` is the order it goes in, and why. */
import { KantelError } from "@kantel/contracts";
import type { PersonPrincipal } from "../auth.ts";
import type { ComputeStore, StoredAccount, StoredDeletion } from "../store.ts";
import { type AccountClearing, forgetAnswers, type HoldDeletion } from "./account-clearing.ts";
import { personalAccountsOf, retiredUser } from "./account-deletion-outcomes.ts";
import type { Departures } from "./departures.ts";

/** How many times a person's record that keeps changing is retired again before the pass fails. */
const RETIRE_ATTEMPTS = 5;

export interface PersonDeletionOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly clearing: Pick<AccountClearing, "clearAccount">;
	readonly departures: Pick<Departures, "depart">;
	/** Tells the deployment a person has gone (`ComputeServiceOptions.deletePerson`). */
	readonly deletePerson?: (userId: string) => Promise<void>;
}

export interface PersonDeletion {
	/**
	 * One pass of a person's account deletion (`StoredDeletion`). Every step can be made again, and finds only what is
	 * left, so a pass that fails partway is finished by the next, and the last pass clears whatever writes already under
	 * way when the account closed stored since the first.
	 */
	personPass(job: StoredDeletion, hold: HoldDeletion): Promise<void>;
}

export function createPersonDeletion(options: PersonDeletionOptions): PersonDeletion {
	const { store, now } = options;
	const { clearAccount } = options.clearing;
	const { depart } = options.departures;

	async function personPass(job: StoredDeletion, hold: HoldDeletion): Promise<void> {
		const userId = job.id;
		// Retired first, for good: from here nothing more is made for them (`PersonWrites`), so what the accounts below hold
		// is all there will be. Their record stays, with nothing of theirs but their ID, so no sign-in makes them afresh.
		await retireUser(job);
		const memberships = await store.members.list({ userId });
		const accountIds = [...new Set(memberships.map(({ accountId }) => accountId))];
		const accounts = new Map<string, StoredAccount>(
			accountIds.length === 0
				? []
				: (await store.accounts.list(undefined, { id: accountIds })).map((account) => [account.id, account]),
		);
		const named: { accountId: string; account: StoredAccount | undefined }[] = memberships.map(({ accountId }) => ({
			accountId,
			account: accounts.get(accountId),
		}));
		const personal = personalAccountsOf(job, named);

		// No host joins with a token of theirs before the accounts' hosts are revoked below.
		for (const token of await store.joinTokens.list({ createdBy: userId })) {
			if (token.usedAt === undefined) await store.joinTokens.delete(token.id);
		}
		// Before their accounts are cleared: the last pass counts a live key left there.
		// Every key that acts for them, in any account (one stored after this works nowhere either: `ownerRemains`).
		const keys = await store.apiKeys.list({ ownerUserId: userId });
		for (const key of keys) {
			if (key.revokedAt === undefined) await store.apiKeys.put({ ...key, revokedAt: now() });
		}
		// And every personal access token of theirs.
		const tokens = await store.personalTokens.list({ userId });
		for (const token of tokens) {
			if (token.revokedAt === undefined) await store.personalTokens.put({ ...token, revokedAt: now() });
		}

		// They leave each organisation as anyone does: their private sandboxes stay, stopped. What that leaves to do is
		// written down with it, as later passes no longer find their membership. Before their own accounts, which may wait
		// for a host that is away: nobody else is to wait for it too.
		const principal = principalOf(job);
		for (const member of memberships) {
			if (!personal.has(member.accountId)) await depart(member, principal);
		}
		for (const accountId of personal) await clearAccount(accountId, job, hold);
		// And the answers kept for their retries (`once`), theirs, their keys' and their tokens': some hold what they made.
		await forgetAnswers(store, [
			`user:${userId}:`,
			...keys.map((key) => `key:${key.id}:`),
			...tokens.map((token) => `pat:${token.id}:`),
		]);
		// Signed out and forgotten by sign-in: on every pass, so a session made as the first ran goes in the last.
		await options.deletePerson?.(userId);
	}

	/** Retires a person's user record (`StoredUser.retiredAt`), making a retired one should theirs be missing. */
	async function retireUser(job: StoredDeletion): Promise<void> {
		for (let attempt = 0; attempt < RETIRE_ATTEMPTS; attempt++) {
			const current = await store.users.get(job.id);
			if (current?.retiredAt !== undefined) return;
			const retired =
				current === undefined
					? await store.users.insert(retiredUser(job, undefined, now()))
					: (await store.users.update(job.id, (latest) =>
							latest.retiredAt === undefined ? retiredUser(job, latest, now()) : undefined,
						)) !== undefined;
			if (retired) return;
		}
		throw new KantelError("unavailable", "The person kept changing while they were retired; the deletion tries again");
	}

	return { personPass };
}

/** The person being deleted, as whoever takes them out of their organisations. */
const principalOf = ({ id, name, email, personalAccountId }: StoredDeletion): PersonPrincipal => ({
	kind: "person",
	userId: id,
	name,
	superAdmin: false,
	personalAccountId,
	...(email === undefined ? {} : { email }),
});
