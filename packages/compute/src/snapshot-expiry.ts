/**
 * Expiry of automatic snapshots, and the taking back of saves that weren't admitted. A record goes ready → marked
 * (`deleting`, `retiring` {by, token, at}, which may be put back) → settling (`retiring.settling`, never put back) →
 * gone; each move a compare-and-set on the record (`update`, which the SQL store writes only over the version it read):
 *
 * - `markExpiring` marks only a ready automatic snapshot past its `expiresAt`, on a host that keeps a saved snapshot's
 *   own copy (`keepsCopies`, `snapshot-keep`), whose ref no other record has. On such a host nothing newly shares a
 *   ref (only a save on a host without `snapshot.keep` does), so expiry never touches bytes another record names. A
 *   host without it prunes its automatic snapshots itself, as before.
 * - `settleSnapshot` is the only way from a mark to settling: by the mark's owner (or another process once the mark
 *   is past `RETIRE_LEASE_MS`, taking it over with a new token), after reading afresh what depends on the snapshot
 *   (`dependents`: what a sandbox resumes from, its pause, what a never-placed one is to be made from) for that very
 *   token; something does, the mark is put back; the read fails, nothing moves.
 * - `adopt` is the only way a create, a fork or a sandbox's newest moved back to an older one comes to depend on an
 *   existing snapshot: the dependency is written first, then the snapshot read again, and anything but ready (or a
 *   failed read) rolls it back. A mark happens before every dependents read, so either expiry sees the dependency or
 *   the adopter sees the mark.
 * - `releaseBytes` deletes a settling record's bytes, unless another record has their ref, and then the record; a
 *   host that can't delete them leaves it settling, and the sweep tries again.
 * - `withdrawSave` moves a save's own record that its host's limit refused (`admitSave`) from `creating` straight to
 *   settling: nothing can depend on a snapshot that was never ready. The sweep retries these with expiry off too, and
 *   takes back a save left `creating` past `SAVE_ADMISSION_LEASE_MS` the same way.
 *
 * A delete by hand, a save and a sandbox's delete are as they were: a delete of a snapshot expiry has marked simply
 * wins (expiry's compare-and-sets then find no record and do nothing), and a record a delete removes is no holder.
 */
import { type BackendHost, SNAPSHOT_KEEP_FEATURE } from "./backend.ts";
import { LISTED_STATES } from "./sandbox-records.ts";
import type { SnapshotBytesOptions } from "./snapshot-bytes.ts";
import type { StoredSnapshot } from "./store.ts";
import { randomId } from "./util.ts";

/** How often the sweep looks for automatic snapshots past their `expiresAt` to delete (`expireSnapshots`). */
export const SNAPSHOT_EXPIRY_EVERY_MS = 10 * 60_000;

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
	expireSnapshots(): void;
}

export function createSnapshotExpiry(
	options: Omit<SnapshotBytesOptions, "hosts" | "diskHolders"> & {
		/** Deletes a settling record's bytes and then the record; false, the record kept, where they couldn't be yet. */
		readonly releaseBytes: (snapshot: StoredSnapshot) => Promise<boolean>;
	},
): SnapshotExpiry {
	const { store, backend, now, neverPlaced, releaseBytes } = options;
	const { closed, keepGoing } = options.work;

	/** When `expireSnapshots` last began a pass. */
	let snapshotsExpiredAt = Number.NEGATIVE_INFINITY;
	/** When this process may first expire snapshots (`snapshotExpiryDelayMs` after it started). */
	const expiryStartsAt = now() + (options.snapshotExpiryDelayMs ?? SNAPSHOT_EXPIRY_START_DELAY_MS);
	/** This process, as the owner of the expiry marks it makes (`markExpiring`). */
	const retireOwner = crypto.randomUUID();

	/**
	 * Whether the host a snapshot's bytes are on keeps a copy of its own for every save (`snapshot.keep`), so nothing
	 * there ever shares the snapshot's ref. The host is its ref's (`<hostId>/<id>`), else its sandbox's. A backend that
	 * can't keep copies, or a host that can't be told, doesn't.
	 */
	async function keepsCopies(snapshot: StoredSnapshot, hosts: ReadonlyMap<string, BackendHost>): Promise<boolean> {
		if (backend.keepSnapshot === undefined || snapshot.ref === undefined) return false;
		const slash = snapshot.ref.indexOf("/");
		const hostId =
			slash > 0
				? snapshot.ref.slice(0, slash)
				: snapshot.sandboxId === undefined
					? undefined
					: (await store.sandboxes.get(snapshot.sandboxId))?.hostId;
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

	/** Puts this process's provisional mark back (`ready`), while it is still the mark with `token`. */
	async function unmarkExpiring(snapshotId: string, token: string | undefined): Promise<void> {
		await store.snapshots.update(snapshotId, (latest) => {
			if (
				latest.state !== "deleting" ||
				latest.retiring?.by !== retireOwner ||
				latest.retiring.token !== token ||
				latest.retiring.settling === true
			) {
				return undefined;
			}
			const { retiring: _, ...rest } = latest;
			return { ...rest, state: "ready" };
		});
	}

	/**
	 * Of `snapshotIds`, those a sandbox depends on, read afresh: what one resumes from (its newest), its pause while it is
	 * paused or resuming, and what a never-placed one is to be made from. Only a deleted sandbox depends on nothing: one
	 * being deleted may yet fail back to `error`, as it was. Throws when the read fails.
	 */
	async function dependents(snapshotIds: ReadonlySet<string>): Promise<Set<string>> {
		const needed = new Set<string>();
		for (const sandbox of await store.sandboxes.list(undefined, { state: LISTED_STATES })) {
			if (sandbox.state === "deleted") continue;
			for (const id of [
				sandbox.latestSnapshotId,
				sandbox.state === "paused" || sandbox.state === "starting" ? sandbox.pausedSnapshotId : undefined,
				neverPlaced(sandbox) ? sandbox.source?.snapshotId : undefined,
				// What an upgrade under way starts its microVM from.
				sandbox.upgrading?.snapshotId,
			]) {
				if (id !== undefined && snapshotIds.has(id)) needed.add(id);
			}
		}
		return needed;
	}

	/**
	 * Carries an expiry's mark on to settling (the model above): this process's mark, or one held past its lease, taken
	 * over; one that is fresh and not this process's is left to its owner. Answers `kept` when it isn't this process's to
	 * settle, something depends on it (put back), or a read failed; `settling` when its bytes couldn't be released yet;
	 * `gone` when its record is gone.
	 */
	async function settleSnapshot(
		snapshot: StoredSnapshot,
		/** What depends on it, read after it was marked (a pass's one read for all it marked). */
		read?: ReadonlySet<string>,
	): Promise<"kept" | "settling" | "gone"> {
		const at = now();
		const mine = (latest: StoredSnapshot) => latest.retiring?.by === retireOwner;
		const stale = (latest: StoredSnapshot) =>
			latest.retiring === undefined || latest.retiring.at + RETIRE_LEASE_MS <= at;
		let current = await store.snapshots.get(snapshot.id);
		if (current === undefined) return "gone";
		if (current.state !== "deleting") return "kept";
		if (!mine(current) || current.retiring?.token === undefined) {
			current = await store.snapshots.update(current.id, (latest) =>
				latest.state === "deleting" && stale(latest)
					? { ...latest, retiring: { ...latest.retiring, by: retireOwner, token: randomId("ret"), at } }
					: undefined,
			);
			if (current === undefined) return "kept";
		}
		if (current.retiring?.settling !== true) {
			const token = current.retiring?.token;
			let needed: boolean;
			try {
				// A pass's one read stands only for the mark it was read after.
				const fresh = read !== undefined && snapshot.retiring?.token === token;
				needed = (fresh ? read : await dependents(new Set([current.id]))).has(current.id);
			} catch {
				return "kept";
			}
			if (needed) {
				await unmarkExpiring(current.id, token);
				return "kept";
			}
			const claimed = await store.snapshots.update(current.id, (latest) =>
				latest.state === "deleting" &&
				mine(latest) &&
				latest.retiring?.token === token &&
				latest.retiring?.settling !== true
					? {
							...latest,
							retiring: { ...latest.retiring, by: retireOwner, at: latest.retiring?.at ?? at, settling: true },
						}
					: undefined,
			);
			if (claimed === undefined) return (await store.snapshots.get(current.id)) === undefined ? "gone" : "kept";
			current = claimed;
		}
		return (await releaseBytes(current).catch(() => false)) ? "gone" : "settling";
	}

	/**
	 * How many snapshot records name each of `refs`, in one bulk read (indexed by snapshots_by_ref on SQLite; a single
	 * pass on Postgres rather than one full scan per expired ref).
	 */
	async function recordsNaming(refs: readonly string[]): Promise<ReadonlyMap<string, number>> {
		const named = new Map<string, number>();
		if (refs.length <= 500) {
			for (const snapshot of await store.snapshots.list(undefined, { ref: refs })) {
				if (snapshot.ref !== undefined) named.set(snapshot.ref, (named.get(snapshot.ref) ?? 0) + 1);
			}
		} else {
			const wanted = new Set(refs);
			let beforeSeq: number | undefined;
			for (;;) {
				const batch = await store.snapshots.listNewest(undefined, { limit: 500, beforeSeq });
				for (const snapshot of batch.items) {
					if (snapshot.ref !== undefined && wanted.has(snapshot.ref)) {
						named.set(snapshot.ref, (named.get(snapshot.ref) ?? 0) + 1);
					}
				}
				if (batch.nextBeforeSeq === undefined) break;
				beforeSeq = batch.nextBeforeSeq;
			}
		}
		return named;
	}

	/** Marks what is past its `expiresAt` at `at` and may go (the model above), and answers what it marked. */
	async function markExpired(at: number): Promise<readonly StoredSnapshot[]> {
		const ready = await store.snapshots.list({ kind: "automatic", state: "ready" });
		const expired = ready.filter((snapshot) => snapshot.expiresAt !== undefined && snapshot.expiresAt <= at);
		if (expired.length === 0) return [];
		const hosts = new Map((await backend.capabilities()).hosts.map((host) => [host.id, host]));
		const candidates: StoredSnapshot[] = [];
		for (const snapshot of expired) {
			if (snapshot.ref === undefined || !(await keepsCopies(snapshot, hosts))) continue;
			candidates.push(snapshot);
		}
		if (candidates.length === 0) return [];
		const candidateRefs = [...new Set(candidates.flatMap((snapshot) => (snapshot.ref ? [snapshot.ref] : [])))];
		const named = await recordsNaming(candidateRefs);
		const marked: StoredSnapshot[] = [];
		for (const snapshot of candidates) {
			if (snapshot.ref === undefined || (named.get(snapshot.ref) ?? 0) > 1) continue;
			const written = await markExpiring(snapshot.id).catch(() => undefined);
			if (written !== undefined) marked.push(written);
		}
		return marked;
	}

	/**
	 * Expires automatic snapshots past their `expiresAt` (the model above), at most once each `SNAPSHOT_EXPIRY_EVERY_MS`,
	 * in the background: first what is left `deleting` (settling ones, and marks past their lease), then the expired,
	 * marked, one read of what depends on them, and each settled for its own mark. With expiry off, only the settling
	 * ones (a refused save's bytes, `withdrawSave`) are tried again. Either way, a save left `creating` past
	 * `SAVE_ADMISSION_LEASE_MS` (its gateway died) is taken back first.
	 */
	function expireSnapshots(): void {
		const expiring = options.snapshotExpiry === true;
		if (expiring && now() < expiryStartsAt) return;
		if (now() - snapshotsExpiredAt < SNAPSHOT_EXPIRY_EVERY_MS) return;
		snapshotsExpiredAt = now();
		keepGoing(
			(async () => {
				const at = now();
				// A save left `creating` past its lease (its gateway died mid-admission): taken back, its bytes with it.
				for (const creating of await store.snapshots.list({ state: "creating", kind: "saved" })) {
					if (closed.aborted) return;
					if (creating.createdAt + SAVE_ADMISSION_LEASE_MS > at) continue;
					await withdrawSave(creating.id, at).catch(() => undefined);
				}
				for (const deleting of await store.snapshots.list({ state: "deleting" })) {
					if (closed.aborted) return;
					const fresh = deleting.retiring !== undefined && deleting.retiring.at + RETIRE_LEASE_MS > at;
					if (deleting.retiring?.settling !== true && (fresh || !expiring)) continue;
					await settleSnapshot(deleting).catch(() => "kept");
				}
				if (!expiring) return;
				const marked = await markExpired(at);
				if (marked.length === 0) return;
				const read = await dependents(new Set(marked.map((snapshot) => snapshot.id))).catch(() => undefined);
				if (read === undefined) return;
				for (const snapshot of marked) {
					if (closed.aborted) return;
					await settleSnapshot(snapshot, read).catch(() => "kept");
				}
			})(),
			"snapshot-expiry",
		);
	}

	/**
	 * Takes back a save's record that wasn't admitted (`admitSave`) as expiry deletes a snapshot: settling, then its
	 * bytes deleted unless another record has their ref (a save that shares its source's), then the record
	 * (`releaseBytes`). A host that can't delete them now leaves it settling, and the sweep (`expireSnapshots`) tries
	 * again, so bytes taken for a refused save are never left on the host unrecorded.
	 */
	async function withdrawSave(snapshotId: string, expiredBy?: number): Promise<void> {
		const settling = await store.snapshots.update(snapshotId, (latest) =>
			latest.state !== "creating" || (expiredBy !== undefined && latest.createdAt + SAVE_ADMISSION_LEASE_MS > expiredBy)
				? undefined
				: {
						...latest,
						state: "deleting",
						retiring: { by: retireOwner, token: randomId("ret"), at: now(), settling: true },
					},
		);
		if (settling !== undefined) await releaseBytes(settling);
	}

	return { withdrawSave, expireSnapshots };
}
