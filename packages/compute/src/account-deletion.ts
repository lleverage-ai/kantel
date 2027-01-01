/**
 * The deletion of a person or an organisation, and a member's departure from one: each written down first, then carried
 * on in passes that find only what is left, by any gateway, until nothing is. Each subject forgets its own records here.
 */
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import { madeUnder, memberId, type PersonPrincipal, type Principal, personalAccountIdOf } from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import { leaseLapsed } from "./claims.ts";
import type { Commands } from "./commands.ts";
import { NEVER } from "./due.ts";
import { MAY_RUN_STATES } from "./egress-delivery.ts";
import type { HostAdmin } from "./host-admin.ts";
import type { HostRegistry } from "./host-registry.ts";
import type { Mounts } from "./mounts-service.ts";
import { pagesOf } from "./paging.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import { recordedHost } from "./snapshot-refs.ts";
import type { StickyDisks } from "./sticky-disks.ts";
import type { Stops } from "./stops.ts";
import type {
	Collection,
	ComputeStore,
	DeletionJob,
	MemberWritten,
	NewestCursor,
	StoredDeletion,
	StoredDeparture,
	StoredMember,
	StoredOrganisationDeletion,
	StoredSandbox,
	StoredUser,
} from "./store.ts";
import type { TemplateService } from "./templates.ts";
import { messageOf, randomSlug } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/**
 * An account deletion's last pass comes this long after its first: long enough for any write already under way when
 * the account closed (a request in flight, a host registering) to have landed, so that pass clears it.
 */
const DELETION_LAST_PASS_MS = 10 * 60_000;
/**
 * How long a deletion waits for its account's hosts to finish removing its data before revoking them all
 * the same: long enough for a host that is away for a while to come back, not so long a host gone for good holds the
 * deletion up for ever.
 */
const DELETION_HOST_WAIT_MS = 24 * 60 * 60_000;
/** How long one gateway carries on a deletion before another may (should it have died). */
export const DELETION_LEASE_MS = 5 * 60_000;
/** A failed pass is tried again after this, doubling to at most `DELETION_RETRY_MAX_MS`. */
const DELETION_RETRY_MS = 30_000;
const DELETION_RETRY_MAX_MS = 15 * 60_000;
/**
 * A member's removal is taken up by the sweep this long after a gateway last took it, if it isn't finished: longer than
 * any pass takes, so another gateway's is never cut across.
 */
const DEPARTURE_RETRY_MS = 60_000;
/** Keeps a deletion's pass its gateway's as it goes on; throws once another gateway has taken it over. */
type HoldDeletion = () => Promise<void>;
/** The sandboxes a pass couldn't destroy: the hosts they are on, and why the first of them wasn't. */
interface SandboxesLeft {
	readonly hostIds: ReadonlySet<string | undefined>;
	readonly why: string;
}
/** What an owner is told who deletes an organisation with something left that only its people may let go. */
export const ORGANISATION_NOT_EMPTY = "Delete the organisation's sandboxes, saved snapshots and bundles first";
/** How many of an account's records of a kind that grows without end (its events, say) its deletion reads at a time. */
const DELETION_PAGE = 100;

export interface AccountDeletionOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "patchSandbox" | "undeleted">;
	readonly fence: Pick<AccountFence, "accountOpen">;
	/** Asks the deployment to wake at a time, for the next pass. */
	readonly wake: (at: number) => Promise<void>;
	/** Tells the deployment a person has gone (`ComputeServiceOptions.deletePerson`). */
	readonly deletePerson?: (userId: string) => Promise<void>;
	/** Stops the private sandboxes of someone who has left. */
	readonly beginStop: Stops["beginStop"];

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

export interface AccountDeletion {
	/** Makes the pass of a person's deletion that is due. */
	carryOnDeletion(userId: string): Promise<void>;
	carryOnOrganisationDeletion(accountId: string, accepted?: () => void): Promise<void>;
	/** Whether an organisation still has what only its people may delete. */
	holdsItsPeoples(accountId: string): Promise<boolean>;
	depart(
		member: StoredMember,
		principal: Principal,
		should?: (current: StoredMember) => boolean,
	): Promise<MemberWritten>;
	finishDeparture(departure: StoredDeparture, principal: Principal | undefined): Promise<void>;
	revokeEndedKeys(accountId: string, userId: string): Promise<void>;
	/** Carries on every deletion and departure that is due, and answers when the next is (`NEVER` with none). */
	carryOnDeletions(): Promise<number>;
	nextDeletionDue(): Promise<number>;
}

export function createAccountDeletion(options: AccountDeletionOptions): AccountDeletion {
	const { store, backend, now, wake, beginStop, mounts, templates, forgetGithubRunners } = options;
	const { keepGoing } = options.work;
	const { patchSandbox, undeleted } = options.records;
	const { accountOpen } = options.fence;
	const { killCommandsOf } = options.commands;
	const { deleteForGood } = options.snapshotBytes;
	const { ensureHosts } = options.hosts;
	const { revokeStoredHost } = options.hostAdmin;
	const { forgetStickyDisks } = options.stickyDisks;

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
	 * One pass of a person's account deletion (`StoredDeletion`). Every step can be made again, and finds only what is
	 * left, so a pass that fails partway is finished by the next, and the last pass clears whatever writes already under
	 * way when the account closed stored since the first.
	 */
	async function deletionPass(job: StoredDeletion, hold: HoldDeletion): Promise<void> {
		const userId = job.id;
		const principal: PersonPrincipal = {
			kind: "person",
			userId,
			name: job.name,
			superAdmin: false,
			personalAccountId: job.personalAccountId,
			...(job.email === undefined ? {} : { email: job.email }),
		};
		// Retired first, for good: from here nothing more is made for them (`PersonWrites`), so what the accounts below hold
		// is all there will be. Their record stays, with nothing of theirs but their ID, so no sign-in makes them afresh.
		await retireUser(job);
		// Every personal account of theirs: the one the deletion began with, the one a sign-in racing it would make
		// (`personalAccountIdOf`, written before the deletion was recorded, as one written after undid itself), and any other
		// their memberships name.
		const personal = new Set([job.personalAccountId, personalAccountIdOf(userId)]);
		const memberships = await store.members.list({ userId });
		for (const member of memberships) {
			const account = await store.accounts.get(member.accountId);
			if (account === undefined || account.kind === "personal") personal.add(member.accountId);
		}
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
		for (const accountId of personal) await clearAccount(accountId, job, hold);
		// They leave each organisation as anyone does: their private sandboxes stay, stopped. What that leaves to do is
		// written down with it, as later passes no longer find their membership.
		for (const member of memberships) {
			if (!personal.has(member.accountId)) await depart(member, principal);
		}
		// And the answers kept for their retries (`once`), theirs, their keys' and their tokens': some hold what they made.
		await forgetAnswers([
			`user:${userId}:`,
			...keys.map((key) => `key:${key.id}:`),
			...tokens.map((token) => `pat:${token.id}:`),
		]);
		// Signed out and forgotten by sign-in: on every pass, so a session made as the first ran goes in the last.
		await options.deletePerson?.(userId);
	}

	/** Whether an organisation has what only its people may let go: a deletion of it is refused while it does. */
	async function holdsItsPeoples(accountId: string): Promise<boolean> {
		return (
			(await undeleted({ accountId })).length > 0 ||
			(await store.snapshots.list({ accountId, kind: "saved" })).some(({ state }) => state !== "deleting") ||
			(await store.bundles.list({ accountId })).length > 0
		);
	}

	/** Forgets the answers kept for callers' retries (`once`), by the start of their IDs. */
	async function forgetAnswers(callers: readonly string[]): Promise<void> {
		for (const caller of callers) {
			while ((await store.deleteIdempotencyByPrefix(caller, DELETION_PAGE)) >= DELETION_PAGE);
		}
	}

	/**
	 * One pass of an organisation's deletion (`StoredOrganisationDeletion`), made again as a person's is. Closed first, so
	 * nothing new is stored in it (its first pass decides whether it may be); then everyone out, and its keys with them, so nobody acts in it while the rest goes.
	 */
	async function organisationPass(
		job: StoredOrganisationDeletion,
		hold: HoldDeletion,
		accepted: () => void = () => undefined,
	): Promise<void> {
		const accountId = job.id;
		// Decided once: an organisation that has closed (or gone) is one whose deletion was accepted.
		if (await accountOpen(accountId)) {
			await store.accounts.update(accountId, (account) =>
				account.closedAt === undefined ? { ...account, closingAt: now() } : undefined,
			);
			// Asked once nothing more is made (`takesNew`), so of this and something being made, one sees the other: what was
			// kept before is found here, and what is stored after is undone by its maker. Nothing is closed yet, as that is for
			// good: what is written in a closed account is taken out (`fenceClosedAccounts`), what was there before included.
			if (await holdsItsPeoples(accountId)) {
				await hold();
				await store.accounts.update(accountId, ({ closingAt: _closing, ...account }) => account);
				await store.organisationDeletions.deleteIf(accountId, (current) => current.lease?.token === job.lease?.token);
				throw new KantelError("conflict", ORGANISATION_NOT_EMPTY);
			}
			await hold();
			await closeAccount(accountId);
		}
		accepted();
		for (const invite of await store.invites.list({ accountId })) await store.invites.delete(invite.id);
		for (const member of await store.members.list({ accountId })) await store.members.delete(member.id);
		const keys = await store.apiKeys.list({ accountId });
		for (const key of keys) {
			if (key.revokedAt !== undefined) continue;
			await store.apiKeys.update(key.id, (current) =>
				current.revokedAt === undefined ? { ...current, revokedAt: now() } : undefined,
			);
		}
		await clearAccount(accountId, job, hold);
		await forgetAnswers(keys.map((key) => `key:${key.id}:`));
	}

	/** Retires a person's user record (`StoredUser.retiredAt`), making a retired one should theirs be missing. */
	async function retireUser(job: StoredDeletion): Promise<void> {
		const retired = (current?: StoredUser): StoredUser => ({
			id: job.id,
			name: "",
			superAdmin: false,
			personalAccountId: current?.personalAccountId ?? job.personalAccountId,
			createdAt: current?.createdAt ?? job.startedAt,
			retiredAt: now(),
		});
		for (let attempt = 0; attempt < 5; attempt++) {
			const current = await store.users.get(job.id);
			if (current?.retiredAt !== undefined) return;
			if (current === undefined) {
				if (await store.users.insert(retired())) return;
				continue;
			}
			if (
				(await store.users.update(job.id, (latest) =>
					latest.retiredAt === undefined ? retired(latest) : undefined,
				)) !== undefined
			) {
				return;
			}
		}
		throw new KantelError("unavailable", "The person kept changing while they were retired; the deletion tries again");
	}

	/** Closes an account for good (`accountOpen`). */
	async function closeAccount(accountId: string): Promise<void> {
		await store.accounts.update(accountId, (account) =>
			account.closedAt === undefined ? { ...account, closedAt: now() } : undefined,
		);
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
	 * An account being deleted (a person's own, or an organisation), cleared and removed: closed for good first
	 * (`accountOpen`), then everything it holds. Every step finds only what is left, so it can be made again. The last
	 * pass then checks that nothing is left (`stillOwned`), and is made again while something is.
	 */
	async function clearAccount(accountId: string, job: DeletionJob, hold: HoldDeletion): Promise<void> {
		const { startedAt } = job;
		await closeAccount(accountId);
		for (const token of await store.joinTokens.list({ accountId })) await store.joinTokens.delete(token.id);
		// Sandboxes (their machines destroyed), saved snapshots, bundles (bytes and all).
		const sandboxesLeft = await forgetSandboxes(accountId, hold);
		for (const url of await store.fileUrls.list({ accountId })) await store.fileUrls.delete(url.id);
		await forgetSnapshots({ accountId }, hold);
		for (const bundle of await store.bundles.list({ accountId })) {
			if (mounts === undefined) throw new KantelError("unavailable", "Bundles can't be deleted while mounts are off");
			await mounts.forgetBundle(bundle);
		}
		// Its sandboxes, snapshots, templates and sticky disks before its hosts: they go only over their host's connection,
		// which revoking the host ends for good. So the pass waits (fails, to be made again) while a host of the account's
		// still has any, connected now or not, as one away may come back and finish; for `DELETION_HOST_WAIT_MS` from the
		// deletion's start, after which a host that hasn't is revoked all the same. What it had of them stays on its disk
		// then, and counts as deleted here: the machine is its person's, theirs to wipe, and it never signs in again to be
		// asked.
		await templates.retireAccount(accountId);
		const holdingDisks = await forgetStickyDisks(accountId);
		await hold();
		const own = (await ensureHosts()).filter((host) => host.accountId === accountId && host.state !== "revoked");
		if (own.length > 0 && now() - startedAt < DELETION_HOST_WAIT_MS) {
			const ownIds = new Set<string | undefined>(own.map((host) => host.id));
			if (own.some((host) => sandboxesLeft?.hostIds.has(host.id))) {
				throw new KantelError("unavailable", "The account's sandboxes are still being removed from its hosts");
			}
			const deleting = await store.snapshots.list({ accountId, state: "deleting" });
			if (deleting.some((snapshot) => ownIds.has(recordedHost(snapshot)))) {
				throw new KantelError("unavailable", "The account's snapshots are still being removed from its hosts");
			}
			// And copies of those whose record has gone: a holder with a ref owes its host's deletion (`deleteSnapshotCopies`).
			for (const { id: hostId } of own) {
				const copies = await store.diskHolders.list({ hostId, kind: "snapshot", state: "deleting" });
				if (copies.some((copy) => copy.ref !== undefined)) {
					throw new KantelError(
						"unavailable",
						"Copies of the account's snapshots are still being removed from its hosts",
					);
				}
			}
			const waiting = (await store.templateSnapshots.list({ accountId })).filter((entry) => ownIds.has(entry.hostId));
			if (waiting.length > 0) {
				throw new KantelError("unavailable", "The account's template caches are still being removed from its hosts");
			}
			if (own.some((host) => holdingDisks.has(host.id))) {
				throw new KantelError("unavailable", "The account's sticky disks are still being removed from its hosts");
			}
		}
		// Its hosts: a revoke that can't be made fails the pass, to be made again.
		for (const host of own) await revokeStoredHost(host);
		await hold();
		for (const source of await store.bucketSources.list({ accountId })) await store.bucketSources.delete(source.id);
		for (const invite of await store.invites.list({ accountId })) await store.invites.delete(invite.id);
		for (const webhook of await store.webhooks.list({ accountId })) await store.webhooks.delete(webhook.id);
		await forgetHistory("deliveries", accountId, hold);
		// Its GitHub runners' records: their sandboxes went with the account's.
		await forgetGithubRunners(accountId);
		for (const environment of await store.environments.list({ accountId })) {
			await store.environments.delete(environment.id);
		}
		await forgetHistory("eventOutbox", accountId, hold);
		await forgetHistory("events", accountId, hold);
		await forgetHistory("egress", accountId, hold);
		await forgetHistory("sandboxSamples", accountId, hold);
		await store.telemetry.delete(accountId);
		await store.proxies.delete(accountId);
		for (const pool of await store.pools.list({ owner: accountId })) await store.pools.delete(pool.id);
		// On a host just revoked, which the next pass writes them off by, or on a shared one, which they wait for.
		if (sandboxesLeft !== undefined) {
			throw new KantelError(
				"unavailable",
				`Some of the account's sandboxes can't be deleted yet: ${sandboxesLeft.why}`,
			);
		}
		if (job.clearedAt !== undefined) {
			const left = await stillOwned(accountId);
			if (left.length > 0) throw new KantelError("unavailable", `Still there: ${left.join(", ")}`);
		}
		// The account before its memberships: should what follows fail, a membership left names it, for the next pass.
		await store.accounts.delete(accountId);
		for (const member of await store.members.list({ accountId })) await store.members.delete(member.id);
	}

	/**
	 * The kinds of record a cleared account still has any of. Not those something else sees to the end, which outlive the
	 * account on purpose: a revoked host's or key's record, a deleted sticky disk's tombstone (`sweepStickyDisks`), and a
	 * snapshot (`expireSnapshots`) or template snapshot (`reconcileAll`) whose bytes are still being deleted.
	 */
	async function stillOwned(accountId: string): Promise<string[]> {
		const owned = async <T extends { readonly id: string; readonly accountId?: string }>(
			collection: Collection<T>,
			counts: (record: T) => boolean = () => true,
		) => (await collection.list({ accountId } as Partial<T>)).some(counts);
		const kinds: Record<string, Promise<boolean>> = {
			sandboxes: owned(store.sandboxes),
			snapshots: owned(store.snapshots, (snapshot) => snapshot.state !== "deleting"),
			bundles: owned(store.bundles),
			hosts: owned(store.hosts, (host) => host.state !== "revoked"),
			"join tokens": owned(store.joinTokens),
			"bucket sources": owned(store.bucketSources),
			"file URLs": owned(store.fileUrls),
			invites: owned(store.invites),
			webhooks: owned(store.webhooks),
			deliveries: owned(store.deliveries),
			"API keys": owned(store.apiKeys, (key) => key.revokedAt === undefined),
			environments: owned(store.environments),
			templates: owned(store.templates),
			"template snapshots": owned(
				store.templateSnapshots,
				(entry) => entry.state !== "deleting" && entry.state !== "discarded",
			),
			"GitHub runners": owned(store.githubRunners),
			"runner jobs": owned(store.githubRunnerJobs),
			runners: owned(store.githubRunnerMachines),
			"sticky disks": owned(store.stickyDisks, (disk) => disk.deletedAt === undefined),
			events: owned(store.events),
			"events to deliver": owned(store.eventOutbox),
			egress: owned(store.egress),
			"sandbox samples": owned(store.sandboxSamples),
			telemetry: store.telemetry.get(accountId).then((found) => found !== undefined),
			"proxy settings": store.proxies.get(accountId).then((found) => found !== undefined),
			pools: store.pools.list({ owner: accountId }).then((found) => found.length > 0),
		};
		const answers = await Promise.all(Object.values(kinds));
		return Object.keys(kinds).filter((_kind, at) => answers[at] === true);
	}

	function deletionsDueAt(
		deletions: readonly DeletionJob[],
		organisations: readonly DeletionJob[],
		departures: readonly Pick<StoredDeparture, "dueAt">[],
	): number {
		const running: readonly DeletionJob[] = [...deletions, ...organisations];
		return Math.min(
			NEVER,
			...running.map((deletion) => Math.max(deletion.dueAt, deletion.lease?.until ?? 0)),
			...departures.map((departure) => departure.dueAt),
		);
	}

	/**
	 * The soonest the next pass of a running deletion's, or of a member's removal, can be taken, or `NEVER` with none:
	 * its due time, or, while a pass holds it, when that pass's lease runs out (should it die, the next takes over then).
	 */
	async function nextDeletionDue(): Promise<number> {
		const [deletions, organisations, departures] = await Promise.all([
			store.deletions.list({ stage: "running" }),
			store.organisationDeletions.list(),
			store.departures.list(),
		]);
		return deletionsDueAt(deletions, organisations, departures);
	}

	/** Carries on every deletion, and every member's removal, whose pass is due: all at once, each on one gateway. */
	async function carryOnDeletions(): Promise<number> {
		const at = now();
		const [deletions, organisations, departures] = await Promise.all([
			store.deletions.list({ stage: "running" }),
			store.organisationDeletions.list(),
			store.departures.list(),
		]);
		const due = (
			records: readonly { readonly id: string; readonly dueAt: number }[],
			carryOn: (id: string) => Promise<void>,
		) => records.filter((record) => record.dueAt <= at).map((record) => carryOn(record.id).catch(() => undefined));
		const work = [
			...due(deletions, carryOnDeletion),
			...due(organisations, carryOnOrganisationDeletion),
			...due(departures, carryOnDeparture),
		];
		if (work.length === 0) return deletionsDueAt(deletions, organisations, departures);
		await Promise.all(work);
		return nextDeletionDue();
	}

	/** Asks the deployment to wake for the soonest next deletion pass. */
	async function wakeForDeletions(): Promise<void> {
		const at = await nextDeletionDue();
		if (at !== NEVER) await wake(at);
	}

	/**
	 * Revokes a person's keys in an organisation whose membership has ended, never one made under the membership they
	 * have now. The membership is read after the keys: a key listed was made under it or an earlier one, so however long
	 * this takes, and whoever joins again meanwhile, what it revokes had ended.
	 */
	async function revokeEndedKeys(accountId: string, userId: string): Promise<void> {
		const keys = await store.apiKeys.list({ accountId, ownerUserId: userId });
		const member = await store.members.get(memberId(accountId, userId));
		for (const key of keys) {
			if (key.revokedAt !== undefined || (member !== undefined && madeUnder(key, member))) continue;
			await store.apiKeys.update(key.id, (latest) =>
				latest.revokedAt === undefined ? { ...latest, revokedAt: now() } : undefined,
			);
		}
	}

	/**
	 * What follows a membership's end (`StoredDeparture`): the person's keys in the organisation revoked, then their
	 * private sandboxes there stopped. Every step finds only what is left, so it can be made again, by two gateways at
	 * once too. It touches nothing of a member's, as they may have joined again since. Then it is forgotten, unless it is
	 * a later removal's by now.
	 */
	async function finishDeparture(departure: StoredDeparture, principal: Principal | undefined): Promise<void> {
		// Their keys first: nothing below keeps them working.
		await revokeEndedKeys(departure.accountId, departure.userId);
		await stopPrivateSandboxesOf(departure.accountId, departure.userId, principal);
		await store.departures.deleteIf(departure.id, (current) => current.startedAt === departure.startedAt);
	}

	/**
	 * Takes `target` out of an organisation and does what follows (`finishDeparture`), which is written down as their
	 * membership goes, in one write, with a wake for it asked for first. So it is finished whatever becomes of this
	 * gateway, and a removal that isn't made, here or on another gateway, has written nothing and has nothing to take back.
	 */
	async function depart(
		{ id, accountId, userId }: StoredMember,
		principal: Principal,
		should?: (current: StoredMember) => boolean,
	): Promise<MemberWritten> {
		const startedAt = now();
		const departure: StoredDeparture = { id, accountId, userId, startedAt, dueAt: startedAt + DEPARTURE_RETRY_MS };
		await wake(departure.dueAt);
		const removed = await store.ownerWrites.remove(departure, should);
		if ("kept" in removed) return removed;
		// They are out, and their keys refused, from here: should the rest fail, the sweep carries it on. A wake again
		// then, in case the write took so long that the first has gone.
		await finishDeparture(departure, principal)
			.catch(() => wakeForDeletions())
			.catch(() => undefined);
		return removed;
	}

	/** Takes up a member's removal whose gateway stopped before it finished, unless another gateway has. */
	async function carryOnDeparture(id: string): Promise<void> {
		const departure = await store.departures.update(id, (current) =>
			current.dueAt > now() ? undefined : { ...current, dueAt: now() + DEPARTURE_RETRY_MS },
		);
		if (departure !== undefined) await finishDeparture(departure, undefined);
	}

	/**
	 * Stops a person's private sandboxes in an organisation they have left: they stay there, stopped. Each stop is written
	 * down as owed before it begins, so the sweep carries it out should this gateway stop, or its host be away: on the
	 * sandbox (`stopFor`), running, being stopped by someone else or in `error`, or, for one moving (whose stop and boot
	 * are its move's), on its move (`stopAfter`), which becomes its `stopFor` as it runs again. Those whose machine may be
	 * running are all there are to stop (`MAY_RUN_STATES`).
	 */
	async function stopPrivateSandboxesOf(
		accountId: string,
		userId: string,
		principal: Principal | undefined,
	): Promise<void> {
		const left = "Its person left the organisation";
		/** Whether they are out: asked after a sandbox is read, so what was read is from before any return of theirs. */
		const out = async () => (await store.members.get(memberId(accountId, userId))) === undefined;
		let unsettled = false;
		for (const listed of await store.sandboxes.list(
			{ accountId, ownerUserId: userId },
			{ state: [...MAY_RUN_STATES] },
		)) {
			let sandbox: StoredSandbox | undefined = listed;
			for (let attempt = 0; sandbox !== undefined; attempt++) {
				const seen: StoredSandbox = sandbox;
				if (seen.visibility !== "private" || !MAY_RUN_STATES.has(seen.state)) break;
				const errored = seen.state === "error";
				// Its machine is its delete's to end, or it never got a host to have one on.
				if (errored && (seen.deleteOwed !== undefined || seen.hostId === undefined)) break;
				// On its way to running, or to having no machine, or what failed still to be settled: looked at again then.
				const passing = errored
					? seen.moving !== undefined || seen.upgrading !== undefined
					: seen.moving === undefined && (seen.state === "starting" || seen.state === "deleting");
				if (passing) {
					unsettled = true;
					break;
				}
				if (!(await out())) return;
				// Only while it is as it was read. One that has moved on (a move ended, or they are back and restarted it) is
				// read again, and so is whether they are out.
				let changed = false;
				const due: StoredSandbox | undefined = await patchSandbox(seen.id, (latest) => {
					changed =
						(latest.lifecycle ?? 0) !== (seen.lifecycle ?? 0) ||
						latest.state !== seen.state ||
						latest.visibility !== seen.visibility ||
						latest.moving?.operationId !== seen.moving?.operationId;
					if (changed) return undefined;
					if (latest.moving !== undefined) {
						return latest.moving.stopAfter !== undefined
							? undefined
							: { ...latest, moving: { ...latest.moving, stopAfter: left } };
					}
					if (latest.stopFor !== undefined) return undefined;
					// One being stopped already, by a call whose gateway may go before it is: owed too, from now, so the sweep
					// takes it up once its lease has gone, as it does any stop taken on and not finished.
					return latest.state === "stopping"
						? { ...latest, stopFor: left, stopClaimedAt: latest.stopClaimedAt ?? now() }
						: { ...latest, stopFor: left };
				});
				if (changed) {
					if (attempt >= 4) {
						unsettled = true;
						break;
					}
					sandbox = await store.sandboxes.get(seen.id);
					continue;
				}
				if (due !== undefined && due.moving === undefined && due.state !== "stopping") {
					// Now rather than at the next sweep, which has it from here if this can't be made or doesn't finish.
					const owed = (current: StoredSandbox) =>
						current.stopFor === left && (current.lifecycle ?? 0) === (due.lifecycle ?? 0);
					const began = await beginStop(due, {
						reason: left,
						actor: principal,
						still: owed,
						handBack: true,
					}).catch(() => undefined);
					if (began !== undefined) keepGoing(began.work, "account-delete");
				}
				break;
			}
		}
		// The removal isn't finished: it is kept, and made again.
		if (unsettled) throw new KantelError("unavailable", "Some of their sandboxes are still changing");
	}

	/** Makes the pass of a person's account deletion that is due. */
	const carryOnDeletion = (userId: string): Promise<void> =>
		carryOn(store.deletions, userId, deletionPass, async (mine) => {
			// Done: kept as the user ID alone, for good, so it is never let in or made afresh again.
			await store.deletions.update(userId, (current) =>
				mine(current)
					? {
							id: current.id,
							stage: "done",
							personalAccountId: current.personalAccountId,
							name: "",
							startedAt: current.startedAt,
							clearedAt: now(),
							dueAt: Number.MAX_SAFE_INTEGER,
							attempts: 0,
						}
					: undefined,
			);
		});

	/** Makes the pass of an organisation's deletion that is due. */
	const carryOnOrganisationDeletion = (accountId: string, accepted?: () => void): Promise<void> =>
		carryOn(
			store.organisationDeletions,
			accountId,
			(job, hold) => organisationPass(job, hold, accepted),
			async (mine) => {
				await store.organisationDeletions.deleteIf(accountId, mine);
			},
		);

	/**
	 * Makes a deletion's pass, if one is due and no other gateway has it: its first, which clears everything, then, once
	 * writes already under way have landed, its last, after which `finish` ends it. One that fails is made again later.
	 */
	async function carryOn<T extends StoredDeletion | StoredOrganisationDeletion>(
		jobs: Collection<T>,
		id: string,
		pass: (job: T, hold: HoldDeletion) => Promise<void>,
		finish: (mine: (current: T) => boolean) => Promise<void>,
	): Promise<void> {
		const token = randomSlug(12);
		// Only a running deletion whose pass is due now, as stored now: a caller holding an older copy can't bring its last
		// pass forward, nor take one another gateway is carrying on.
		const job = await jobs.update(id, (current) =>
			current.stage !== "running" || current.dueAt > now() || !leaseLapsed(current.lease, now())
				? undefined
				: { ...current, lease: { token, until: now() + DELETION_LEASE_MS } },
		);
		if (job === undefined) return;
		const mine = (current: T) => current.lease?.token === token;
		// A wake for when this lease runs out, before any work: should this pass die, the next takes over then.
		let until = job.lease?.until ?? now() + DELETION_LEASE_MS;
		await wake(until);
		// A long pass keeps its lease, renewed once half of it has gone; one that has lost it stops at its next step, for
		// the gateway that took it over.
		const hold: HoldDeletion = async () => {
			if (until - now() > DELETION_LEASE_MS / 2) return;
			const next = now() + DELETION_LEASE_MS;
			const held = await jobs.update(id, (current) =>
				mine(current) ? { ...current, lease: { token, until: next } } : undefined,
			);
			if (held === undefined) throw new KantelError("unavailable", "Another gateway has taken the deletion over");
			until = next;
			await wake(until);
		};
		const released = ({ lease: _lease, ...current }: T) => current as T;
		try {
			await pass(job, hold);
		} catch (error) {
			const attempts = job.attempts + 1;
			await jobs.update(id, (current) =>
				mine(current)
					? {
							...released(current),
							attempts,
							lastError: messageOf(error),
							dueAt: now() + Math.min(DELETION_RETRY_MS * 2 ** (attempts - 1), DELETION_RETRY_MAX_MS),
						}
					: undefined,
			);
			await wakeForDeletions();
			throw error;
		}
		if (job.clearedAt === undefined) {
			await jobs.update(id, (current) => {
				if (!mine(current)) return undefined;
				const { lastError: _error, ...rest } = released(current);
				return { ...rest, clearedAt: now(), dueAt: now() + DELETION_LAST_PASS_MS, attempts: 0 } as T;
			});
			await wakeForDeletions();
		} else await finish(mine);
	}

	return {
		carryOnDeletion,
		carryOnOrganisationDeletion,
		holdsItsPeoples,
		depart,
		finishDeparture,
		revokeEndedKeys,
		carryOnDeletions,
		nextDeletionDue,
	};
}
