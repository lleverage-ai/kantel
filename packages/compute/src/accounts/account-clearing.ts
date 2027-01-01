/**
 * Clearing an account being deleted, a person's own or an organisation, of everything it owns. `clearAccount` is the
 * order that goes in, and why; each of its steps finds only what is left, so a pass that fails partway is made again.
 */
import { KantelError } from "@kantel/contracts";
import type { SandboxBackend } from "../backend.ts";
import type { Commands } from "../commands/commands.ts";
import type { StickyDisks } from "../disks/sticky-disks.ts";
import type { HostAdmin } from "../hosts/host-admin.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import type { Mounts } from "../mounts/mounts-service.ts";
import { pagesOf } from "../paging.ts";
import type { SnapshotBytes } from "../snapshots/snapshot-bytes.ts";
import { recordedHost } from "../snapshots/snapshot-refs.ts";
import type { Collection, ComputeStore, DeletionJob, NewestCursor, StoredHost, StoredSandbox } from "../store.ts";
import type { TemplateService } from "../templates/templates.ts";
import { messageOf } from "../util.ts";
import { waitsForHosts } from "./account-deletion-outcomes.ts";
import { stillOwned } from "./still-owned.ts";

/** How many records of a kind that grows without end (an account's events, say) a deletion reads at a time. */
const DELETION_PAGE = 100;

/** Keeps a deletion's pass its gateway's as it goes on; throws once another gateway has taken it over. */
export type HoldDeletion = () => Promise<void>;

/** The sandboxes a pass couldn't destroy: the hosts they are on, and why the first of them wasn't. */
interface SandboxesLeft {
	readonly hostIds: ReadonlySet<string | undefined>;
	readonly why: string;
}

export interface AccountClearingOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;

	// What an account holds, by who forgets it.
	readonly commands: Pick<Commands, "killCommandsOf">;
	readonly snapshotBytes: Pick<SnapshotBytes, "deleteForGood">;
	readonly mounts?: Pick<Mounts, "forgetBundle">;
	readonly templates: Pick<TemplateService, "retireAccount">;
	readonly hosts: Pick<HostRegistry, "ensureHosts">;
	readonly hostAdmin: Pick<HostAdmin, "revokeStoredHost">;
	readonly stickyDisks: Pick<StickyDisks, "forgetStickyDisks">;
	readonly forgetGithubRunners: (accountId: string) => Promise<void>;
}

export interface AccountClearing {
	/** Closes an account for good (`accountOpen`). */
	closeAccount(accountId: string): Promise<void>;
	/** Clears an account and removes it; fails while something of it is left that a later pass is to clear. */
	clearAccount(accountId: string, job: DeletionJob, hold: HoldDeletion): Promise<void>;
}

/** Deletes every record of a kind that `where` finds. */
export async function forgetAll<T extends { readonly id: string }>(
	collection: Pick<Collection<T>, "list" | "delete">,
	where: Partial<T>,
): Promise<void> {
	for (const { id } of await collection.list(where)) await collection.delete(id);
}

/** Forgets the answers kept for callers' retries (`once`), by the start of their IDs. */
export async function forgetAnswers(
	store: Pick<ComputeStore, "deleteIdempotencyByPrefix">,
	callers: readonly string[],
): Promise<void> {
	for (const caller of callers) {
		while ((await store.deleteIdempotencyByPrefix(caller, DELETION_PAGE)) >= DELETION_PAGE);
	}
}

export function createAccountClearing(options: AccountClearingOptions): AccountClearing {
	const { store, backend, now, mounts, templates, forgetGithubRunners } = options;
	const { killCommandsOf } = options.commands;
	const { deleteForGood } = options.snapshotBytes;
	const { ensureHosts } = options.hosts;
	const { revokeStoredHost } = options.hostAdmin;
	const { forgetStickyDisks } = options.stickyDisks;

	async function clearAccount(accountId: string, job: DeletionJob, hold: HoldDeletion): Promise<void> {
		// Closed first, for good: what a write already under way stores after this is undone by whoever stores it, or
		// cleared by the last pass.
		await closeAccount(accountId);
		// No host joins it from here, to be missed as its hosts are revoked.
		await forgetAll(store.joinTokens, { accountId });

		// What its hosts hold, before them: it goes only over their connection, which revoking a host ends for good.
		const sandboxesLeft = await forgetSandboxes(accountId, hold);
		await forgetAll(store.fileUrls, { accountId });
		await forgetSnapshots({ accountId }, hold);
		await forgetBundles(accountId);
		await templates.retireAccount(accountId);
		const holdingDisks = await forgetStickyDisks(accountId);
		await hold();
		await revokeHosts(accountId, job, sandboxesLeft, holdingDisks);
		await hold();

		// What is only kept on record. Sandboxes that couldn't be destroyed don't hold this up.
		await forgetAll(store.bucketSources, { accountId });
		await forgetAll(store.invites, { accountId });
		await forgetAll(store.webhooks, { accountId });
		await forgetHistory("deliveries", accountId, hold);
		// Its GitHub runners' records: their sandboxes went with the account's.
		await forgetGithubRunners(accountId);
		await forgetAll(store.environments, { accountId });
		await forgetHistory("eventOutbox", accountId, hold);
		await forgetHistory("events", accountId, hold);
		await forgetHistory("egress", accountId, hold);
		await forgetHistory("sandboxSamples", accountId, hold);
		await store.telemetry.delete(accountId);
		await store.proxies.delete(accountId);
		await forgetAll(store.pools, { owner: accountId });

		await requireCleared(accountId, job, sandboxesLeft);
		// The account before its memberships: should what follows fail, a membership left names it, for the next pass.
		await store.accounts.delete(accountId);
		await forgetAll(store.members, { accountId });
	}

	async function closeAccount(accountId: string): Promise<void> {
		await store.accounts.update(accountId, (account) =>
			account.closedAt === undefined ? { ...account, closedAt: now() } : undefined,
		);
	}

	/**
	 * The sandboxes of an account being deleted: each one's machine destroyed (a boot under way destroys what it makes once
	 * it finds the record gone), then the rest of it forgotten. One whose machine can't be destroyed now, its host away,
	 * stops none of the others: its record stays, as all that says a machine is still there, until its host is back, or is
	 * revoked, which writes it off. Answers the hosts those are on, and why the first couldn't be.
	 */
	async function forgetSandboxes(accountId: string, hold: HoldDeletion): Promise<SandboxesLeft | undefined> {
		const hostIds = new Set<string | undefined>();
		let why: string | undefined;
		for await (const page of pagesOf(store.sandboxes, { accountId }, { limit: DELETION_PAGE })) {
			for (const sandbox of page) {
				try {
					if (sandbox.state !== "deleted") await destroyMachine(sandbox);
				} catch (error) {
					why ??= messageOf(error);
					// Where its backend has it too: its record names no host until it runs, and the one it left while it moves.
					for (const id of [sandbox.hostId, sandbox.moving?.to, await backend.scheduler?.placedOn(sandbox.id)])
						hostIds.add(id);
					await hold();
					continue;
				}
				await forgetSandbox(sandbox);
				await hold();
			}
		}
		return why === undefined ? undefined : { hostIds, why };
	}

	async function destroyMachine(sandbox: StoredSandbox): Promise<void> {
		await killCommandsOf(sandbox.id);
		await backend.destroy(sandbox.id, sandbox.hostId === undefined ? undefined : { hostId: sandbox.hostId });
	}

	/** A sandbox whose machine has gone: its snapshots, commands and record. */
	async function forgetSandbox(sandbox: StoredSandbox): Promise<void> {
		await forgetSnapshots({ accountId: sandbox.accountId, sandboxId: sandbox.id });
		while ((await store.deleteCommandsForSandbox(sandbox.id, 200)) === 200) {
			// Bounded SQL batches without loading command stdout/stderr JSON into memory.
		}
		await store.egressWrites.deleteForSandbox(sandbox.id);
		await store.sandboxes.delete(sandbox.id);
	}

	/**
	 * Deletes an account's snapshots, or one of its sandboxes' (`deleteForGood`), a page at a time, so a whole history is
	 * never in memory at once. Those being deleted too: one whose host is away still says what its people wrote. Older
	 * each time, whatever a page holds, as one whose bytes can't go yet stays: what is stored newer meanwhile isn't visited.
	 */
	async function forgetSnapshots(
		where: { readonly accountId: string; readonly sandboxId?: string },
		hold: HoldDeletion = async () => undefined,
	): Promise<void> {
		let after: NewestCursor | undefined;
		do {
			const page = await store.listSnapshotsPage(where, { limit: DELETION_PAGE, after, deleting: true });
			for (const { id } of page.items) {
				await deleteForGood(id);
				await hold();
			}
			after = page.next;
		} while (after !== undefined);
	}

	/** Deletes an account's bundles, bytes and all. */
	async function forgetBundles(accountId: string): Promise<void> {
		for (const bundle of await store.bundles.list({ accountId })) {
			if (mounts === undefined) throw new KantelError("unavailable", "Bundles can't be deleted while mounts are off");
			await mounts.forgetBundle(bundle);
		}
	}

	/**
	 * Revokes an account's own hosts. The pass waits (fails, to be made again) while one still has anything of the
	 * account's, connected now or not, as one away may come back and finish; but only for so long (`waitsForHosts`), after
	 * which a host that hasn't is revoked all the same. What it had of them stays on its disk then, and counts as deleted
	 * here: the machine is its person's, theirs to wipe, and it never signs in again to be asked. A revoke that can't be
	 * made fails the pass too.
	 */
	async function revokeHosts(
		accountId: string,
		{ startedAt }: DeletionJob,
		sandboxesLeft: SandboxesLeft | undefined,
		holdingDisks: ReadonlySet<string>,
	): Promise<void> {
		const own = (await ensureHosts()).filter((host) => host.accountId === accountId && host.state !== "revoked");
		if (own.length > 0 && waitsForHosts(startedAt, now())) {
			const held = await heldByHosts(accountId, own, sandboxesLeft, holdingDisks);
			if (held !== undefined) {
				throw new KantelError("unavailable", `${held} are still being removed from its hosts`);
			}
		}
		for (const host of own) await revokeStoredHost(host);
	}

	/** The first thing of an account's that its `own` hosts still have; undefined, they have nothing of it. */
	async function heldByHosts(
		accountId: string,
		own: readonly Pick<StoredHost, "id">[],
		sandboxesLeft: SandboxesLeft | undefined,
		holdingDisks: ReadonlySet<string>,
	): Promise<string | undefined> {
		const ownIds = new Set<string | undefined>(own.map((host) => host.id));
		if (own.some((host) => sandboxesLeft?.hostIds.has(host.id))) return "The account's sandboxes";
		const deleting = await store.snapshots.list({ accountId, state: "deleting" });
		if (deleting.some((snapshot) => ownIds.has(recordedHost(snapshot)))) return "The account's snapshots";
		// And copies of those whose record has gone: a holder with a ref owes its host's deletion (`deleteSnapshotCopies`).
		for (const { id: hostId } of own) {
			const copies = await store.diskHolders.list({ hostId, kind: "snapshot", state: "deleting" });
			if (copies.some((copy) => copy.ref !== undefined)) return "Copies of the account's snapshots";
		}
		const caches = await store.templateSnapshots.list({ accountId });
		if (caches.some((cache) => ownIds.has(cache.hostId))) return "The account's template caches";
		return own.some((host) => holdingDisks.has(host.id)) ? "The account's sticky disks" : undefined;
	}

	/** Deletes an account's records of a kind that grows without end, in bounded batches. */
	async function forgetHistory(
		kind: "deliveries" | "events" | "eventOutbox" | "egress" | "sandboxSamples",
		accountId: string,
		hold: HoldDeletion,
	): Promise<void> {
		while ((await store.deleteAccountHistory(kind, accountId, DELETION_PAGE)) >= DELETION_PAGE) await hold();
		await hold();
	}

	/**
	 * Fails the pass, to be made again, while sandboxes are left that couldn't be destroyed: on a host just revoked, which
	 * the next pass writes them off by, or on a shared one, which they wait for. The last pass (`clearedAt`) fails while
	 * anything at all is (`stillOwned`).
	 */
	async function requireCleared(
		accountId: string,
		job: DeletionJob,
		sandboxesLeft: SandboxesLeft | undefined,
	): Promise<void> {
		if (sandboxesLeft !== undefined) {
			throw new KantelError(
				"unavailable",
				`Some of the account's sandboxes can't be deleted yet: ${sandboxesLeft.why}`,
			);
		}
		if (job.clearedAt === undefined) return;
		const left = await stillOwned(store, accountId);
		if (left.length > 0) throw new KantelError("unavailable", `Still there: ${left.join(", ")}`);
	}

	return { closeAccount, clearAccount };
}
