/**
 * The fence around an account that is closing or closed, and a membership that has ended: whether an account still takes
 * something new, and what is stored first and then held here undone where it no longer does.
 */
import { KantelError } from "@kantel/contracts";
import { type Acting, ownerRemains, type Principal, roleNow } from "./auth.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import type { ComputeStore, StoredAccount, StoredApiKey, StoredSandbox, StoredSnapshot } from "./store.ts";

export interface AccountFenceOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly records: Pick<SandboxRecords, "transition">;
	readonly snapshotBytes: Pick<SnapshotBytes, "forgetSnapshot" | "releaseRef">;
}

export interface AccountFence {
	accountOpen(accountId: string): Promise<boolean>;
	/** Those of these accounts that are open (`accountOpen`), in one read. */
	accountsOpen(accountIds: readonly string[]): Promise<ReadonlySet<string>>;
	takesNew(accountId: string, reading?: Promise<StoredAccount | undefined>): Promise<boolean>;
	/** What a call is refused with once its account has closed. */
	accountClosed(): KantelError;
	holdSnapshot(snapshot: StoredSnapshot): Promise<void>;
	holdAccount(principal: Principal, accountId: string, undo: () => Promise<unknown>): Promise<void>;
	holdStart(principal: Principal, was: StoredSandbox, starting: StoredSandbox): Promise<void>;
	putBack(was: StoredSandbox, starting: StoredSandbox): Promise<unknown>;
	holdKey(key: StoredApiKey, revoke?: (revoked: StoredApiKey) => Promise<unknown>): Promise<void>;
	boundTo(acting: Acting): Pick<StoredApiKey, "membership">;
}

export function createAccountFence(options: AccountFenceOptions): AccountFence {
	const { store, now } = options;
	const { transition } = options.records;
	const { forgetSnapshot, releaseRef } = options.snapshotBytes;

	/**
	 * Whether an account takes new records: it exists, and its person's account deletion hasn't closed it
	 * (`StoredAccount.closedAt`). Closing is for good, so what lands in a closed account is always the deletion's to
	 * clear: a write checks before it starts and again once it has written, and undoes itself if the account closed
	 * meanwhile. Of a write and a deletion that overlap, one always sees the other: the deletion's sweep finds what was
	 * written before its close, and anything written after finds the account closed.
	 */
	async function accountOpen(accountId: string): Promise<boolean> {
		const account = await store.accounts.get(accountId);
		return account !== undefined && account.closedAt === undefined;
	}

	async function accountsOpen(accountIds: readonly string[]): Promise<ReadonlySet<string>> {
		const accounts = await store.accounts.list(undefined, { id: accountIds });
		return new Set(accounts.filter((account) => account.closedAt === undefined).map(({ id }) => id));
	}

	/** Whether an account takes new sandboxes, saved snapshots and bundles: open, and its deletion not being decided. */
	async function takesNew(accountId: string, reading = store.accounts.get(accountId)): Promise<boolean> {
		const account = await reading;
		return account !== undefined && account.closedAt === undefined && account.closingAt === undefined;
	}

	const accountClosed = (): KantelError => new KantelError("conflict", "This account is being deleted");

	/** What a key made by a call in `acting`'s account keeps of the membership it is made under; none in a personal one. */
	const boundTo = ({ account, membership }: Acting): Pick<StoredApiKey, "membership"> =>
		account.kind === "organisation" && membership !== undefined ? { membership } : {};

	/**
	 * A key, once stored: revoked and refused if its person left its account (or was removed) as it was being made, though
	 * they may be back by now. It works nowhere either way (`ownerRemains`); this says so to whoever asked for it. So where
	 * that can't be read the key stands: each use of it asks again. `revoke` takes back what was stored with it too.
	 */
	async function holdKey(
		key: StoredApiKey,
		revoke: (revoked: StoredApiKey) => Promise<unknown> = ({ id, revokedAt }) =>
			store.apiKeys.update(id, (current) => (current.revokedAt === undefined ? { ...current, revokedAt } : undefined)),
	): Promise<void> {
		if (await ownerRemains(store, key).catch(() => true)) return;
		await revoke({ ...key, revokedAt: now() });
		throw new KantelError("forbidden", "You are not a member of that account");
	}

	/**
	 * A snapshot, once stored: forgotten, its bytes released as a delete does (`forgetSnapshot`, `releaseRef`), if its
	 * account has closed or gone meanwhile, so a snapshot taken as the account was deleted never outlives it.
	 */
	async function holdSnapshot(snapshot: StoredSnapshot): Promise<void> {
		// A stop's own snapshot is its sandbox's disk, and that sandbox refuses the deletion: only a new save waits on it.
		const { accountId } = snapshot;
		if (await (snapshot.kind === "saved" ? takesNew(accountId) : accountOpen(accountId))) return;
		await forgetSnapshot(snapshot);
		await releaseRef(snapshot);
		throw accountClosed();
	}

	/**
	 * What a call will boot (new sandboxes, or one on its way to running again), once stored and before anything boots:
	 * undone and refused if its account has closed, or whoever asked may no longer act there. Of this and their departure,
	 * one sees the other: `stopPrivateSandboxesOf` finds what was stored before their membership went.
	 */
	async function holdAccount(principal: Principal, accountId: string, undo: () => Promise<unknown>): Promise<void> {
		const reading = store.accounts.get(accountId);
		const [open, role] = await Promise.all([
			takesNew(accountId, reading),
			roleNow(store, principal, accountId, reading),
		]);
		if (open && role !== undefined) return;
		await undo();
		throw open ? new KantelError("forbidden", "You are not a member of that account") : accountClosed();
	}

	/**
	 * Puts a sandbox a call moved to `starting` from `was` back as it was, but for what has changed on it since, its
	 * machine never asked for anything. One stopped, deleted or started again meanwhile is left as that left it.
	 */
	function putBack(was: StoredSandbox, starting: StoredSandbox) {
		const fields = Object.keys({ ...was, ...starting }) as (keyof StoredSandbox)[];
		const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);
		const written = fields.filter((field) => !same(was[field], starting[field]));
		return transition(
			starting.id,
			"starting",
			(latest) => ({
				...latest,
				// Only what is still as the start wrote it.
				...Object.fromEntries(
					written.filter((field) => same(latest[field], starting[field])).map((field) => [field, was[field]]),
				),
				// Its machine was asked for nothing, so the ports the start let go of are exposed still, beside any since.
				...(written.includes("ports")
					? {
							ports: [
								...was.ports.filter(({ port }) => !latest.ports.some((each) => each.port === port)),
								...latest.ports,
							],
						}
					: {}),
				lifecycle: (latest.lifecycle ?? 0) + 1,
				egressRevision: latest.egressRevision,
			}),
			(latest) => latest.lifecycle === starting.lifecycle,
		);
	}

	/** `holdAccount` for a sandbox a call moved to `starting` from `was`: `putBack` where it is refused. */
	const holdStart = (principal: Principal, was: StoredSandbox, starting: StoredSandbox): Promise<void> =>
		holdAccount(principal, starting.accountId, () => putBack(was, starting));

	return {
		accountOpen,
		accountsOpen,
		takesNew,
		accountClosed,
		holdSnapshot,
		holdAccount,
		holdStart,
		putBack,
		holdKey,
		boundTo,
	};
}
