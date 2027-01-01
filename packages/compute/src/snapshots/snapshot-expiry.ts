/**
 * Expiry of automatic snapshots, the taking back of saves that weren't admitted, and the end of a snapshot deleted by
 * hand or replaced. A record goes ready → marked
 * (`deleting`, `retiring` {by, token, at}, which may be put back) → settling (`retiring.settling`, never put back) →
 * gone; each move a compare-and-set on the record (`update`, which the SQL store writes only over the version it read):
 *
 * - `markExpiring` marks only a ready automatic snapshot past its `expiresAt`, on a host that keeps a saved snapshot's
 *   own copy (`keepsCopies`, `snapshot-keep`), whose ref no other record has, and that nothing depends on as it looks. On such a host nothing newly shares a
 *   ref (only a save on a host without `snapshot.keep` does), so expiry never touches bytes another record names. A
 *   host without it prunes its automatic snapshots itself, as before.
 * - `settleMarked` is the only way from a mark to settling: by the mark's owner (or another process once the mark
 *   is past `RETIRE_LEASE_MS`, taking it over with a new token, `takeOver`), after reading what depends on the snapshot
 *   (`snapshotDependents`: what a sandbox resumes from, its pause, what a never-placed one is to be made from) since that
 *   very token was written; something does, or the read still fails when tried again, and the mark is put back. A pass
 *   makes one read for all it has taken over, then one for all it has newly marked, each after the last of those marks: a
 *   delete goes by the read after its own mark, and no other. What is put back is before any bytes are deleted, as a
 *   marked snapshot is hidden from every caller, and a delete may wait for its host. Only the snapshots' accounts are read, as a sandbox is made from, and names,
 *   none but its own account's (`snapshotFrom`, `forkedFrom`).
 * - `adopt` is the only way a create or a fork comes to depend on an existing snapshot: the dependency is written first,
 *   then the snapshot read again, and anything but ready (or a failed read) rolls it back. A mark happens before every
 *   dependents read, so either expiry sees the dependency or the adopter sees the mark. A sandbox's newest moved back to
 *   an older one is named only while that is ready, in one write (`nameSnapshot`), so it needs no rolling back.
 * - `releaseBytes` deletes a settling record's bytes, unless another record has their ref, and then the record; a
 *   host that can't delete them leaves it settling, and the sweep tries again.
 * - A save's own record, and that of a snapshot taken by hand, is stored before its host is asked for its bytes,
 *   `creating`, so they are on record whatever becomes of its gateway: its lease (`SAVE_ADMISSION_LEASE_MS`) begins once
 *   its gateway has stopped waiting for them (`SAVE_TAKING_MS`). Taken back with no answer seen
 *   (`StoredSnapshot.taking`), it stays settling until its host has deleted them, or says none is coming.
 * - `withdrawSave` moves a save's own record that its host's limit refused (`admitSave`) from `creating` straight to
 *   settling: nothing can depend on a snapshot that was never ready. The sweep retries these with expiry off too, and
 *   takes back a save left `creating` past `SAVE_ADMISSION_LEASE_MS` the same way. A saved snapshot that another replaces
 *   goes straight to settling too, in the write that makes the other `ready`.
 * - A delete by hand goes straight to settling, whatever marked it, in a write that holds only while its sandbox doesn't
 *   name it (`changeUnnamed`): expiry's compare-and-sets then find its own mark gone and do nothing.
 *
 * A settling record is for its bytes alone: to every caller, and for its name and its place, the snapshot has gone.
 */
import { loggedAs } from "@kantel/contracts/failure-log";
import { type BackendHost, SNAPSHOT_KEEP_FEATURE } from "../backend.ts";
import type { NewestCursor, StoredSnapshot } from "../store.ts";
import { takePass } from "../take-pass.ts";
import { inTurns, randomId } from "../util.ts";
import type { SnapshotBytes, SnapshotBytesOptions } from "./snapshot-bytes.ts";

/** How many snapshots' bytes a pass has hosts delete at once: one that is slow to answer holds up few others. */
const RELEASES_AT_ONCE = 4;

/** How many times a pass reads what depends on its snapshots before it gives them up till the next, and how long apart. */
const DEPENDENTS_READS = 3;
const DEPENDENTS_AGAIN_MS = 200;

/** How often the sweep looks for automatic snapshots past their `expiresAt` to delete (`expireSnapshots`). */
export const SNAPSHOT_EXPIRY_EVERY_MS = 10 * 60_000;

/** How many expired automatic snapshots one pass reads and settles at a time. */
export const EXPIRED_SNAPSHOTS_PAGE = 200;

/**
 * How long after it starts a process first expires snapshots (`snapshotExpiry`): longer than any create or fork an older
 * version's process, replaced by this one, could still have had in flight.
 */
export const SNAPSHOT_EXPIRY_START_DELAY_MS = 15 * 60_000;

/** How long a process holds an expiry's mark (`markExpiring`) before another may take it over. */
export const RETIRE_LEASE_MS = 10 * 60_000;

/**
 * How long a save may stay `creating` while its host's limit admits it (`admitSave`, a few reads) before the sweep
 * takes it back as one whose gateway died, releasing its bytes (`withdrawSave`).
 */
export const SAVE_ADMISSION_LEASE_MS = 10 * 60_000;

/**
 * How long a save's gateway waits for its host's answer (`DISK_COPY_TIMEOUT_MS`), and so how long a save with no bytes yet
 * is left to it: its `createdAt` is this far ahead, which a gateway of a version before such records goes by too. Its host
 * may be at them for longer, so that none is coming is never told by this (`StoredSnapshot.taking`).
 */
export const SAVE_TAKING_MS = 30 * 60_000;

export interface SnapshotExpiry {
	/**
	 * Takes back a save that wasn't admitted, or a snapshot taken by hand that came to nothing; given a time, one left
	 * `creating` past its lease by then.
	 */
	withdrawSave(snapshotId: string, expiredBy?: number): Promise<void>;
	/** A snapshot as it is marked settling: never put back, its bytes and record this process's to delete, or the sweep's. */
	settling(snapshot: StoredSnapshot): StoredSnapshot;
	expireSnapshots(): void;
}

export function createSnapshotExpiry(
	options: Omit<SnapshotBytesOptions, "hosts" | "diskHolders"> & Pick<SnapshotBytes, "hostOfSnapshot" | "releaseBytes">,
): SnapshotExpiry {
	const { store, backend, now, hostOfSnapshot, releaseBytes } = options;
	const { closed, keepGoing, pauseUnlessClosed } = options.work;

	/** When `expireSnapshots` last began a pass. */
	let snapshotsExpiredAt = Number.NEGATIVE_INFINITY;
	/** When this process may first expire snapshots (`snapshotExpiryDelayMs` after it started). */
	const expiryStartsAt = now() + (options.snapshotExpiryDelayMs ?? SNAPSHOT_EXPIRY_START_DELAY_MS);
	/** This process, as the owner of the expiry marks it makes (`markExpiring`). */
	const retireOwner = crypto.randomUUID();

	/**
	 * Whether the host a snapshot's bytes are on keeps a copy of its own for every save (`snapshot.keep`), so nothing
	 * there ever shares the snapshot's ref. One that can't be told (`hostOfSnapshot`) doesn't.
	 */
	async function keepsCopies(snapshot: StoredSnapshot, hosts: ReadonlyMap<string, BackendHost>): Promise<boolean> {
		if (snapshot.ref === undefined) return false;
		const hostId = await hostOfSnapshot(snapshot);
		const host = hostId === undefined ? undefined : hosts.get(hostId);
		// A backend's own hosts that say nothing of features (the stub) keep copies when the backend does.
		return host !== undefined && (host.features === undefined || host.features.includes(SNAPSHOT_KEEP_FEATURE));
	}

	/** Marks an expired automatic snapshot `deleting`, provisionally, owned by this process; undefined when it isn't to be. */
	async function markExpiring(snapshot: StoredSnapshot): Promise<StoredSnapshot | undefined> {
		return store.snapshots.update(
			snapshot.id,
			(latest) =>
				latest.state !== "ready" || latest.kind !== "automatic"
					? undefined
					: { ...latest, state: "deleting", retiring: { by: retireOwner, token: randomId("ret"), at: now() } },
			snapshot,
		);
	}

	/** Whether a mark is its owner's alone still. */
	const held = ({ retiring }: StoredSnapshot): boolean =>
		retiring !== undefined && retiring.at + RETIRE_LEASE_MS > now();

	/** Takes over a mark held past its lease, whoever's, with a token of its own; undefined while it is its owner's still. */
	async function takeOver(snapshot: StoredSnapshot): Promise<StoredSnapshot | undefined> {
		return store.snapshots.update(
			snapshot.id,
			(latest) =>
				latest.state !== "deleting" || held(latest)
					? undefined
					: { ...latest, retiring: { ...latest.retiring, by: retireOwner, token: randomId("ret"), at: now() } },
			snapshot,
		);
	}

	/** Deletes the bytes of one settling already: this process's, or one held past its lease, taken over. */
	async function releaseSettling(snapshot: StoredSnapshot): Promise<void> {
		const mine = snapshot.retiring?.by === retireOwner;
		const current = await (mine ? store.snapshots.get(snapshot.id) : takeOver(snapshot));
		if (current?.retiring?.settling === true) await releaseBytes(current);
	}

	/** Which of `snapshots` something depends on, read afresh: undefined, and said so, where it can't be read. */
	async function dependedOn(snapshots: readonly StoredSnapshot[]): Promise<ReadonlySet<string> | undefined> {
		for (let read = 1; !closed.aborted; read++) {
			try {
				return await store.snapshotDependents(snapshots);
			} catch (error) {
				if (read < DEPENDENTS_READS) await pauseUnlessClosed(DEPENDENTS_AGAIN_MS);
				else {
					keepGoing(Promise.reject(error), "snapshot-expiry", "what depends on expired snapshots");
					break;
				}
			}
		}
		return undefined;
	}

	/** Moves a mark on, or puts it back: only while it is still the very mark given. */
	function moveMark(marked: StoredSnapshot, to: "ready" | "settling"): Promise<StoredSnapshot | undefined> {
		return store.snapshots
			.update(
				marked.id,
				(latest) => {
					const { retiring, ...rest } = latest;
					if (latest.state !== "deleting" || retiring?.by !== retireOwner) return undefined;
					if (retiring.token !== marked.retiring?.token || retiring.settling === true) return undefined;
					return to === "ready"
						? { ...rest, state: "ready" }
						: { ...latest, retiring: { ...retiring, settling: true } };
				},
				marked,
			)
			.catch(() => undefined);
	}

	/**
	 * Carries marks this process has just made or taken over on to settling (the model above), by one read of what depends
	 * on any of them, made here, after the last mark: those that something depends on are put back first, all of them
	 * where that can't be read, and then the rest settle and have their bytes deleted, a few at a time.
	 */
	async function settleMarked(marked: readonly StoredSnapshot[]): Promise<void> {
		if (marked.length === 0) return;
		const needed = await dependedOn(marked);
		const going: StoredSnapshot[] = [];
		for (const snapshot of marked) {
			if (needed?.has(snapshot.id) === false) going.push(snapshot);
			else await moveMark(snapshot, "ready");
		}
		await inTurns(going, RELEASES_AT_ONCE, async (snapshot) => {
			if (closed.aborted) return;
			const settled = await moveMark(snapshot, "settling");
			if (settled !== undefined) await releaseBytes(settled);
		});
	}

	/** Marks what may go of the page after `after` of what is past its `expiresAt` at `at`, and answers it and `next`, the page after. */
	async function markExpired(
		at: number,
		after: NewestCursor | undefined,
	): Promise<{ readonly marked: readonly StoredSnapshot[]; readonly next: NewestCursor | undefined }> {
		const page = await store.listExpiredAutomaticSnapshots(at, { limit: EXPIRED_SNAPSHOTS_PAGE, after });
		const next = page.next;
		if (page.items.length === 0) return { marked: [], next };
		const hosts = new Map((await backend.capabilities()).hosts.map((host) => [host.id, host]));
		const candidates: StoredSnapshot[] = [];
		for (const snapshot of page.items) {
			if (snapshot.ref === undefined || !(await keepsCopies(snapshot, hosts))) continue;
			candidates.push(snapshot);
		}
		if (candidates.length === 0) return { marked: [], next };
		const candidateRefs = [...new Set(candidates.flatMap((snapshot) => (snapshot.ref ? [snapshot.ref] : [])))];
		const named = await store.snapshotRefCounts(candidateRefs);
		const alone = candidates.filter(({ ref }) => ref !== undefined && (named.get(ref) ?? 0) <= 1);
		if (alone.length === 0) return { marked: [], next };
		// Before any is marked, which hides it: one a stopped sandbox starts from is past its time at every pass.
		const needed = await dependedOn(alone);
		const marked: StoredSnapshot[] = [];
		for (const snapshot of alone) {
			if (needed?.has(snapshot.id) !== false) continue;
			const written = await markExpiring(snapshot).catch(loggedAs("expiring a snapshot", snapshot.id));
			if (written !== undefined) marked.push(written);
		}
		return { marked, next };
	}

	/**
	 * Expires automatic snapshots past their `expiresAt` (the model above), at most once each `SNAPSHOT_EXPIRY_EVERY_MS`
	 * by all gateways (`takePass`), in the background: first what is left `deleting` (marks past their lease, taken over,
	 * then settling ones), then the expired, a page at a time, each marked and settled together (`settleMarked`), past any
	 * that can't go yet. With expiry off, or before it may start, only the settling ones are tried again. Either way, a
	 * snapshot left `creating` past `SAVE_ADMISSION_LEASE_MS` (its gateway died) is taken back.
	 */
	function expireSnapshots(): void {
		const expiring = options.snapshotExpiry === true && now() >= expiryStartsAt;
		const first = expiring && snapshotsExpiredAt < expiryStartsAt;
		if (!first && now() - snapshotsExpiredAt < SNAPSHOT_EXPIRY_EVERY_MS) return;
		snapshotsExpiredAt = now();
		keepGoing(
			(async () => {
				const at = now();
				// Two passes, so one before expiry may start never holds off the first that expires any.
				const pass = expiring ? "snapshotExpiry" : "snapshotCleanup";
				if (!(await takePass(store, pass, SNAPSHOT_EXPIRY_EVERY_MS, at))) return;
				const deleting = await store.snapshots.list({ state: "deleting" });
				if (expiring) {
					// Before any bytes are deleted: one of these may be needed, and is hidden until it is put back.
					const taken: StoredSnapshot[] = [];
					for (const marked of deleting) {
						if (closed.aborted) return;
						if (marked.retiring?.settling === true || held(marked)) continue;
						const mark = await takeOver(marked).catch(() => undefined);
						if (mark !== undefined) taken.push(mark);
					}
					await settleMarked(taken);
				}
				// One left `creating` past its lease (its gateway died as it was taken or let through): taken back, its bytes too.
				const creating = await store.snapshots.list({ state: "creating" });
				const left = creating.filter(({ createdAt }) => createdAt + SAVE_ADMISSION_LEASE_MS <= at);
				await inTurns(left, RELEASES_AT_ONCE, async ({ id }) => {
					if (!closed.aborted) await withdrawSave(id, at).catch(loggedAs("withdrawing a save", id));
				});
				const settling = deleting.filter(({ retiring }) => retiring?.settling === true);
				await inTurns(settling, RELEASES_AT_ONCE, async (snapshot) => {
					if (!closed.aborted) await releaseSettling(snapshot).catch(loggedAs("releasing a snapshot", snapshot.id));
				});
				if (!expiring) return;
				let after: NewestCursor | undefined;
				do {
					const { marked, next } = await markExpired(at, after);
					await settleMarked(marked);
					after = next;
				} while (after !== undefined && !closed.aborted);
			})(),
			"snapshot-expiry",
		);
	}

	const settling = (snapshot: StoredSnapshot): StoredSnapshot => ({
		...snapshot,
		state: "deleting",
		retiring: { by: retireOwner, token: randomId("ret"), at: now(), settling: true },
	});

	/**
	 * Takes back a save's record that wasn't admitted (`admitSave`) as expiry deletes a snapshot: settling, then its
	 * bytes deleted unless another record has their ref (a save that shares its source's), then the record
	 * (`releaseBytes`). A host that can't delete them now leaves it settling, and the sweep (`expireSnapshots`) tries
	 * again, so bytes taken for a refused save are never left on the host unrecorded.
	 */
	async function withdrawSave(snapshotId: string, expiredBy?: number): Promise<void> {
		const withdrawn = await store.snapshots.update(snapshotId, (latest) => {
			if (latest.state !== "creating") return undefined;
			if (expiredBy !== undefined) {
				return latest.createdAt + SAVE_ADMISSION_LEASE_MS > expiredBy ? undefined : settling(latest);
			}
			// By the gateway its host has answered: it isn't at them any more.
			const { taking: _, ...answered } = latest;
			return settling(answered);
		});
		if (withdrawn !== undefined) await releaseBytes(withdrawn);
	}

	return { withdrawSave, settling, expireSnapshots };
}
