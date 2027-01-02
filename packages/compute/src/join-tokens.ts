/**
 * Spending the host join tokens the compute API mints (`hosts/host-joining.ts`), for the host registry (`@kantel/hosts`).
 */
import { madeUnder } from "./auth.ts";
import type { ComputeStore, JoinTokenMaker, StoredJoinToken } from "./store.ts";

/**
 * Whether an account's join token may still join a host: its account is open, and who made it is there still and may add
 * hosts (`account:admin`), under the membership they made it in. Asked as it is spent, in that write
 * (`ComputeStore.updateJoinToken`), and once more when its host is stored: whichever way they lose that place (a
 * removal, a demotion, a leaving, a deletion), on any gateway, it is found by one or the other.
 */
function mayJoin(token: StoredJoinToken, { account, member, deletion }: JoinTokenMaker): boolean {
	// The deployment's own, a super-admin's.
	if (token.accountId === undefined) return true;
	if (account === undefined || account.closedAt !== undefined || account.closingAt !== undefined) return false;
	if (deletion !== undefined) return false;
	// A personal account is its person's alone.
	if (account.kind === "personal") return true;
	return member !== undefined && member.role !== "member" && madeUnder(token, member);
}

/**
 * Spends a host join token the compute API minted, once: for the host registry, which registers the host. Answers its
 * name, labels, account and pool, or undefined when it is unknown, used, expired or no longer good (`mayJoin`), which
 * spends nothing.
 */
export function joinTokenSpender(store: ComputeStore) {
	return {
		/** Whether an account's token, spent already, would still be good: asked once the host it joined is stored. */
		async stillGood(tokenId: string): Promise<boolean> {
			let good = false;
			await store.updateJoinToken(tokenId, (token, maker) => {
				good = mayJoin(token, maker);
				return undefined;
			});
			return good;
		},
		async spendJoinToken(hash: string, hostId: string, now: number) {
			const [token] = await store.joinTokens.list({ tokenHash: hash });
			if (token === undefined) return undefined;
			const spent = await store.updateJoinToken(token.id, (current, maker) =>
				current.usedAt !== undefined || current.expiresAt <= now || !mayJoin(current, maker)
					? undefined
					: { ...current, usedAt: now, hostId },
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
