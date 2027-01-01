/**
 * Expiry of automatic snapshots, the taking back of saves that weren't admitted, and the end of a snapshot deleted by
 * hand or replaced. A record goes ready → marked
 * (`deleting`, `retiring` {by, token, at}, which may be put back) → settling (`retiring.settling`, never put back) →
 * gone; each move a compare-and-set on the record (`update`, which the SQL store writes only over the version it read):
 *
 * - `markExpiring` marks only a ready automatic snapshot past its `expiresAt`, on a host that keeps a saved snapshot's
 *   own copy (`keepsCopies`, `snapshot-keep`), whose ref no other record has. On such a host nothing newly shares a
 *   ref (only a save on a host without `snapshot.keep` does), so expiry never touches bytes another record names. A
 *   host without it prunes its automatic snapshots itself, as before.
 * - `settleMarked` is the only way from a mark to settling: by the mark's owner (or another process once the mark
 *   is past `RETIRE_LEASE_MS`, taking it over with a new token, `takeOver`), after reading what depends on the snapshot
 *   (`snapshotDependents`: what a sandbox resumes from, its pause, what a never-placed one is to be made from) since that
 *   very token was written; something does, the mark is put back; the read fails, nothing moves. A pass makes one read for
 *   all it has taken over, then one for all it has newly marked, each after the last of those marks: a delete goes by the
 *   read after its own mark, and no other. Only the snapshots' accounts are read, as a sandbox is made from, and names,
 *   none but its own account's (`snapshotFrom`, `forkedFrom`).
 * - `adopt` is the only way a create or a fork comes to depend on an existing snapshot: the dependency is written first,
 *   then the snapshot read again, and anything but ready (or a failed read) rolls it back. A mark happens before every
 *   dependents read, so either expiry sees the dependency or the adopter sees the mark. A sandbox's newest moved back to
 *   an older one is named only while that is ready, in one write (`nameSnapshot`), so it needs no rolling back.
 * - `releaseBytes` deletes a settling record's bytes, unless another record has their ref, and then the record; a
 *   host that can't delete them leaves it settling, and the sweep tries again.
 * - `withdrawSave` moves a save's own record that its host's limit refused (`admitSave`) from `creating` straight to
 *   settling: nothing can depend on a snapshot that was never ready. The sweep retries these with expiry off too, and
 *   takes back a save left `creating` past `SAVE_ADMISSION_LEASE_MS` the same way. A saved snapshot that another replaces
 *   goes straight to settling too, in the write that makes the other `ready`.
 * - A delete by hand goes straight to settling, whatever marked it, in a write that holds only while its sandbox doesn't
 *   name it (`changeUnnamed`): expiry's compare-and-sets then find its own mark gone and do nothing.
 *
 * A settling record is for its bytes alone: to every caller, and for its name and its place, the snapshot has gone.
 */
import { type BackendHost, SNAPSHOT_KEEP_FEATURE } from "./backend.ts";
import type { SnapshotBytes, SnapshotBytesOptions } from "./snapshot-bytes.ts";
import type { StoredSnapshot } from "./store.ts";
import { takePass } from "./take-pass.ts";
import { randomId } from "./util.ts";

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

export interface SnapshotExpiry {
	/** Takes back a save that wasn't admitted, or, given a time, one left `creating` past its lease by then. */
	withdrawSave(snapshotId: string, expiredBy?: number): Promise<void>;
	/** A snapshot as it is marked settling: never put back, its bytes and record this process's to delete, or the sweep's. */
	settling(snapshot: StoredSnapshot): StoredSnapshot;
	expireSnapshots(): void;
}

export function createSnapshotExpiry(
	options: Omit<SnapshotBytesOptions, "hosts" | "diskHolders"> & Pick<SnapshotBytes, "hostOfSnapshot" | "releaseBytes">,
): SnapshotExpiry {
	const { store, backend, now, hostOfSnapshot, releaseBytes } = options;
	const { closed, keepGoing } = options.work;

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
	async function markExpiring(snapshotId: string): Promise<StoredSnapshot | undefined> {
		return store.snapshots.update(snapshotId, (latest) =>
			latest.state !== "ready" || latest.kind !== "automatic"
				? undefined
				: { ...latest, state: "deleting", retiring: { by: retireOwner, token: randomId("ret"), at: now() } },
		);
	}

	/** Whether a mark is its owner's alone still. */
	const held = ({ retiring }: StoredSnapshot): boolean =>
		retiring !== undefined && retiring.at + RETIRE_LEASE_MS > now();

	/** Takes over a mark held past its lease, whoever's, with a token of its own; undefined while it is its owner's still. */
	async function takeOver(snapshotId: string): Promise<StoredSnapshot | undefined> {
		return store.snapshots.update(snapshotId, (latest) =>
			latest.state !== "deleting" || held(latest)
				? undefined
				: { ...latest, retiring: { ...latest.retiring, by: retireOwner, token: randomId("ret"), at: now() } },
		);
	}

	/** Deletes the bytes of one settling already: this process's, or one held past its lease, taken over. */
	async function releaseSettling(snapshot: StoredSnapshot): Promise<void> {
		const mine = snapshot.retiring?.by === retireOwner;
		const current = await (mine ? store.snapshots.get(snapshot.id) : takeOver(snapshot.id));
		if (current?.retiring?.settling === true) await releaseBytes(current);
	}

	/**
	 * Carries marks this process has just made or taken over on to settling (the model above), by one read of what depends
	 * on any of them, made here, after the last mark: one that something depends on is put back, and the rest settle and
	 * have their bytes deleted. Each only while it is still the very mark given; should the read fail, none moves.
	 */
	async function settleMarked(marked: readonly StoredSnapshot[]): Promise<void> {
		if (marked.length === 0) return;
		const needed = await store.snapshotDependents(marked).catch(() => undefined);
		if (needed === undefined) return;
		for (const { id, retiring: mark } of marked) {
			if (closed.aborted) return;
			const moved = await store.snapshots
				.update(id, (latest) => {
					const { retiring, ...rest } = latest;
					if (latest.state !== "deleting" || retiring?.by !== retireOwner) return undefined;
					if (retiring.token !== mark?.token || retiring.settling === true) return undefined;
					return needed.has(id)
						? { ...rest, state: "ready" }
						: { ...latest, retiring: { ...retiring, settling: true } };
				})
				.catch(() => undefined);
			if (moved?.retiring?.settling === true) await releaseBytes(moved);
		}
	}

	const parseCursor = (raw: string): number => {
		const parsed = Number(raw);
		return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
	};

	/** Marks one page of what is past its `expiresAt` at `at` after `after` and may go, answering them and the next cursor. */
	async function markExpired(
		at: number,
		after: number,
	): Promise<{ readonly marked: readonly StoredSnapshot[]; readonly next?: number }> {
		const page = await store.listExpiredAutomaticSnapshots(at, { limit: EXPIRED_SNAPSHOTS_PAGE, after });
		if (page.items.length === 0) return { marked: [] };
		const hosts = new Map((await backend.capabilities()).hosts.map((host) => [host.id, host]));
		const candidates: StoredSnapshot[] = [];
		for (const snapshot of page.items) {
			if (snapshot.ref === undefined || !(await keepsCopies(snapshot, hosts))) continue;
			candidates.push(snapshot);
		}
		if (candidates.length === 0) return { marked: [], ...(page.next === undefined ? {} : { next: page.next }) };
		const candidateRefs = [...new Set(candidates.flatMap((snapshot) => (snapshot.ref ? [snapshot.ref] : [])))];
		const named = await store.snapshotRefCounts(candidateRefs);
		const marked: StoredSnapshot[] = [];
		for (const snapshot of candidates) {
			if (snapshot.ref === undefined || (named.get(snapshot.ref) ?? 0) > 1) continue;
			const written = await markExpiring(snapshot.id).catch(() => undefined);
			if (written !== undefined) marked.push(written);
		}
		return { marked, ...(page.next === undefined ? {} : { next: page.next }) };
	}

	/**
	 * Expires a bounded page of automatic snapshots past their `expiresAt` (the model above), at most once each
	 * `SNAPSHOT_EXPIRY_EVERY_MS` across all gateways (`takePass`), in the background: first what is left `deleting`
	 * (settling ones, and marks past their lease, taken over), then the next page of expired snapshots, marked and
	 * settled together (`settleMarked`), advancing the persisted cursor so snapshots that cannot be expired yet do not
	 * starve the rest. With expiry off, or before it may start, only the settling ones are tried again. Either way, a
	 * save left `creating` past `SAVE_ADMISSION_LEASE_MS` (its gateway died) is taken back first.
	 */
	function expireSnapshots(): void {
		const expiring = options.snapshotExpiry === true && now() >= expiryStartsAt;
		const first = expiring && snapshotsExpiredAt < expiryStartsAt;
		if (!first && now() - snapshotsExpiredAt < SNAPSHOT_EXPIRY_EVERY_MS) return;
		snapshotsExpiredAt = now();
		keepGoing(
			(async () => {
				const at = now();
				// Separate lease keys so pre-start-delay cleanup never holds off the first expiry pass once the delay elapses.
				const turn = await takePass(
					store,
					expiring ? "snapshotExpiry" : "snapshotCleanup",
					SNAPSHOT_EXPIRY_EVERY_MS,
					at,
				);
				if (turn === undefined) return;
				// A save left `creating` past its lease (its gateway died mid-admission): taken back, its bytes with it.
				for (const creating of await store.snapshots.list({ state: "creating", kind: "saved" })) {
					if (closed.aborted) return;
					if (creating.createdAt + SAVE_ADMISSION_LEASE_MS > at) continue;
					await withdrawSave(creating.id, at).catch(() => undefined);
				}
				const taken: StoredSnapshot[] = [];
				for (const deleting of await store.snapshots.list({ state: "deleting" })) {
					if (closed.aborted) return;
					if (deleting.retiring?.settling === true) await releaseSettling(deleting).catch(() => undefined);
					else if (expiring && !held(deleting)) {
						const mark = await takeOver(deleting.id).catch(() => undefined);
						if (mark !== undefined) taken.push(mark);
					}
				}
				if (!expiring) return;
				await settleMarked(taken);
				const after = parseCursor(turn.value);
				const { marked, next } = await markExpired(at, after);
				await settleMarked(marked);
				if (closed.aborted) return;
				const nextAfter = next ?? 0;
				if (nextAfter !== after) {
					const value = nextAfter === 0 ? "" : String(nextAfter);
					await store.settings
						.update(turn.id, (latest) => (latest.updatedAt === turn.updatedAt ? { ...latest, value } : undefined), turn)
						.catch(() => undefined);
				}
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
		const withdrawn = await store.snapshots.update(snapshotId, (latest) =>
			latest.state !== "creating" || (expiredBy !== undefined && latest.createdAt + SAVE_ADMISSION_LEASE_MS > expiredBy)
				? undefined
				: settling(latest),
		);
		if (withdrawn !== undefined) await releaseBytes(withdrawn);
	}

	return { withdrawSave, settling, expireSnapshots };
}
