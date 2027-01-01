import type { ComputeStore } from "../src/store.ts";

/**
 * Opens accounts in `store`, for a test that stores an account's records itself: an account is given new ones only while
 * it is open. Answers `store`; in memory they are there at once.
 */
export async function openAccounts<S extends Pick<ComputeStore, "accounts">>(store: S, ...ids: string[]): Promise<S> {
	await Promise.all(
		ids.map((id) =>
			store.accounts.insert({ id, kind: "personal", name: id, defaultVisibility: "private", createdAt: 0 }),
		),
	);
	return store;
}

/**
 * Lands `write` in an account that has closed and gone: as one that began just before it closed may on Postgres, and one
 * of a gateway from before the write itself asked.
 */
export async function landLate(
	store: Pick<ComputeStore, "accounts">,
	accountId: string,
	write: () => Promise<unknown>,
): Promise<void> {
	await openAccounts(store, accountId);
	await write();
	await store.accounts.delete(accountId);
}
