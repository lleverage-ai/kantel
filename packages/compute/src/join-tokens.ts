/** Spending the host join tokens the compute API mints (`host-admin.ts`), for the host registry (`@kantel/hosts`). */
import { madeUnder, memberId } from "./auth.ts";
import type { ComputeStore, StoredJoinToken } from "./store.ts";

/**
 * Whether an account's join token may still join a host: its account is open, and who made it may still add hosts there
 * (`account:admin`), under the membership they made it in. Asked as it is spent, the one moment every way of losing that
 * place comes to: a removal, a demotion, a leaving, on any gateway, before the token was stored or after.
 */
async function mayJoin(store: ComputeStore, token: StoredJoinToken): Promise<boolean> {
	// The deployment's own, a super-admin's.
	if (token.accountId === undefined) return true;
	const account = await store.accounts.get(token.accountId);
	if (account === undefined || account.closedAt !== undefined) return false;
	// A personal account is its person's alone, and closes with them.
	if (account.kind === "personal") return true;
	if (token.createdBy === undefined) return false;
	const member = await store.members.get(memberId(token.accountId, token.createdBy));
	return member !== undefined && member.role !== "member" && madeUnder(token, member);
}

/**
 * Spends a host join token the compute API minted, once: for the host registry, which registers the host. Answers its
 * name, labels, account and pool, or undefined when it is unknown, used, expired or no longer good (`mayJoin`), which
 * spends nothing.
 */
export function joinTokenSpender(store: ComputeStore) {
	return {
		async accountOpen(accountId: string) {
			const account = await store.accounts.get(accountId);
			return account !== undefined && account.closedAt === undefined;
		},
		async spendJoinToken(hash: string, hostId: string, now: number) {
			const [token] = await store.joinTokens.list({ tokenHash: hash });
			if (token === undefined || !(await mayJoin(store, token))) return undefined;
			const spent = await store.joinTokens.update(token.id, (current) =>
				current.usedAt !== undefined || current.expiresAt <= now ? undefined : { ...current, usedAt: now, hostId },
			);
			if (spent === undefined) return undefined;
			return {
				id: spent.id,
				labels: { ...spent.labels },
				...(spent.name === undefined ? {} : { name: spent.name }),
				...(spent.accountId === undefined ? {} : { accountId: spent.accountId }),
				...(spent.poolId === undefined ? {} : { poolId: spent.poolId }),
			};
		},
	};
}
