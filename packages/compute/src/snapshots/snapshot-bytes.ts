/**
 * Snapshots' bytes, on their hosts: which host has them, how many copies each saved one has (`snapshot-copy-keeping.ts`),
 * what they take and whether a host has room for another (`snapshot-sizes.ts`), and their release once nothing depends
 * on them, by a delete or by expiry (`snapshot-expiry.ts`).
 */
import { isKantelError, KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import { type SandboxBackend, SNAPSHOT_MAKING_FEATURE } from "../backend.ts";
import type { DiskHolders } from "../disks/disk-holders.ts";
import { goneAlready } from "../disks/disk-holdings.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import type { ComputeStore, SavedForName, Says, StoredSandbox, StoredSnapshot } from "../store.ts";
import type { GatewayWork } from "../work.ts";
import { createSnapshotCopyKeeping, type SnapshotCopyKeeping } from "./snapshot-copy-keeping.ts";
import { createSnapshotExpiry, type SnapshotExpiry } from "./snapshot-expiry.ts";
import { hostRef, recordedHost, refHost, refId } from "./snapshot-refs.ts";
import { createSnapshotSizes, type SnapshotSizes } from "./snapshot-sizes.ts";

export {
	RETIRE_LEASE_MS,
	SAVE_ADMISSION_LEASE_MS,
	SAVE_TAKING_MS,
	SNAPSHOT_EXPIRY_EVERY_MS,
	SNAPSHOT_EXPIRY_START_DELAY_MS,
} from "./snapshot-expiry.ts";
export { attributeSnapshotBytes, type SnapshotSizeReport } from "./snapshot-sizes.ts";

export interface SnapshotBytesOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** Whether automatic snapshots expire (`ComputeServiceOptions.snapshotExpiry`), and how long after the start at first. */
	readonly snapshotExpiry?: boolean;
	readonly snapshotExpiryDelayMs?: number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing" | "pauseUnlessClosed">;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "hostMeshAddress">;
	readonly diskHolders: DiskHolders;
	/** Whether a sandbox was never placed on a host: it then depends on the snapshot it was to be made from. */
	readonly neverPlaced: (sandbox: StoredSandbox) => boolean;
}

/** What a save is let through on (`admitSave`). */
export interface SaveTerms {
	/** Its record as stored before its host was asked for its bytes, where it was. */
	readonly reserved?: StoredSnapshot | undefined;
	/** The saved snapshot it replaces, as last read, whose bytes don't count against it. */
	readonly replacing: StoredSnapshot | undefined;
	/** What it is refused with where its account takes nothing new (`AccountFence.accountClosed`). */
	readonly closed: () => KantelError;
	/** Those it replaces, of what its account has saved as it is let through; throws to refuse it. */
	readonly replaces: (saved: SavedForName) => readonly StoredSnapshot[];
	/** What it says as it is let through, and those it replaces as they go. */
	readonly says: Says<StoredSnapshot>;
}

export interface SnapshotBytes
	extends SnapshotCopyKeeping,
		SnapshotSizes,
		Pick<SnapshotExpiry, "expireSnapshots" | "withdrawSave"> {
	hostOfSnapshot(snapshot: StoredSnapshot): Promise<string | undefined>;
	holdsMemory(snapshot: StoredSnapshot): Promise<boolean>;
	/** Lets a stored save through or refuses it; the bytes of those it replaced are deleted in the background. */
	admitSave(snapshot: StoredSnapshot, terms: SaveTerms): Promise<void>;
	/**
	 * Stores a snapshot just taken of a sandbox, and what `change` makes of the sandbox with it (`putSnapshotOf`).
	 * `conflict`, its bytes deleted as `deleteForGood` has them, where the sandbox was deleted or lost as it was taken, or
	 * the record `reserved` for it before its bytes were asked for was given up on.
	 */
	publishSnapshotOf(
		snapshot: StoredSnapshot & { readonly sandboxId: string },
		change?: (current: StoredSandbox) => StoredSandbox | undefined,
		reserved?: boolean,
	): Promise<void>;
	adopt(snapshotId: string, depend: () => Promise<void>, undo: () => Promise<void>): Promise<boolean>;
	deletedMeanwhile(): KantelError;
	/**
	 * Deletes a snapshot unless its sandbox names it as its newest, and answers whether it did: it is gone to every caller
	 * from then on, and its record stays, settling, until its bytes are deleted (`releaseBytes`). What `says` has of that
	 * is written with it.
	 */
	deleteUnnamed(snapshot: StoredSnapshot, says: Says<StoredSnapshot>): Promise<boolean>;
	/**
	 * Deletes a snapshot of a sandbox that is lost, or of a sandbox or account being deleted, whatever names it, without
	 * waiting for its host: its record stays, settling, until its bytes are deleted (`releaseBytes`), and keeps nothing
	 * its people wrote.
	 */
	deleteForGood(snapshotId: string): Promise<void>;
	/** Deletes a settling snapshot's bytes, then its record. False: its host couldn't, and the sweep will try again. */
	releaseBytes(snapshot: StoredSnapshot): Promise<boolean>;
	releaseRef(bytes: Pick<StoredSnapshot, "ref" | "hostId">): Promise<void>;
}

export function createSnapshotBytes(options: SnapshotBytesOptions): SnapshotBytes {
	const { store, backend, diskHolders } = options;
	const { keepGoing } = options.work;

	/**
	 * The host a snapshot's bytes are on: its record's (`recordedHost`), else, for one that says none, its sandbox's while
	 * that is placed. Undefined when neither says.
	 */
	async function hostOfSnapshot(snapshot: StoredSnapshot): Promise<string | undefined> {
		const named = recordedHost(snapshot);
		if (named !== undefined) return named;
		if (snapshot.sandboxId === undefined) return undefined;
		return (await store.sandboxes.get(snapshot.sandboxId))?.hostId;
	}

	/**
	 * Whether a snapshot's bytes hold memory: its own say, or that of another snapshot of the same bytes (a save made
	 * before saves kept the flag shares its pause's ref but says no). Reads report it, so a client sees what a create
	 * from it will be held to.
	 */
	async function holdsMemory(snapshot: StoredSnapshot): Promise<boolean> {
		if (snapshot.memory) return true;
		if (snapshot.ref === undefined) return false;
		return (await store.snapshots.list({ ref: snapshot.ref, memory: true })).length > 0;
	}

	async function deleteUnnamed(snapshot: StoredSnapshot, says: Says<StoredSnapshot>): Promise<boolean> {
		const settled = await store.changeUnnamed(snapshot.id, settling, says);
		if (settled === "named") return false;
		if (settled !== undefined) await releaseBytes(settled);
		return true;
	}

	async function deleteForGood(snapshotId: string): Promise<void> {
		const settled = await store.snapshots.update(snapshotId, forItsBytes);
		if (settled !== undefined) await releaseBytes(settled);
	}

	/** A snapshot as it is kept for its bytes alone until they are deleted: settling, with nothing its people wrote. */
	function forItsBytes(snapshot: StoredSnapshot): StoredSnapshot {
		const { name: _name, description: _description, labels: _labels, createdBy: _by, ...bytes } = settling(snapshot);
		return bytes;
	}

	async function publishSnapshotOf(
		snapshot: StoredSnapshot & { readonly sandboxId: string },
		change: (current: StoredSandbox) => StoredSandbox | undefined = () => undefined,
		reserved = false,
	): Promise<void> {
		const late = forItsBytes(snapshot);
		if ((await store.putSnapshotOf(snapshot, change, late, reserved)) !== "late") return;
		await releaseBytes(late);
		throw new KantelError(
			"conflict",
			"The sandbox was deleted or lost, or the snapshot given up on, while it was taken",
		);
	}

	/**
	 * Before a snapshot's record goes: one that holds memory passes that on to every other record of its bytes (a save made
	 * before saves kept the flag says no), so none of them stops saying so once it is gone.
	 */
	async function passMemoryOn(snapshot: StoredSnapshot): Promise<void> {
		if (snapshot.memory && snapshot.ref !== undefined) {
			for (const other of await store.snapshots.list({ ref: snapshot.ref, memory: false })) {
				await store.snapshots.update(other.id, (latest) => (latest.memory ? undefined : { ...latest, memory: true }));
			}
		}
	}

	/** Lets the backend drop a snapshot's bytes (`ref`, on `hostId` where it names none) once no record has their ref. */
	async function releaseRef(bytes: Pick<StoredSnapshot, "ref" | "hostId">): Promise<void> {
		const { ref } = bytes;
		if (ref === undefined) return;
		if ((await store.snapshots.list({ ref })).length > 0) return;
		await deleteSnapshotBytes({ ...bytes, ref }).catch(loggedAs("deleting a snapshot's bytes", ref));
	}

	/**
	 * Deletes a snapshot's bytes on the host they were taken on (its ref's, or `hostId` for a ref naming none), and the
	 * copies other hosts fetched of it, or are fetching (`disks/disk-holders.ts`, kind `snapshot`: the holders recorded
	 * as copies of this ref, never of another ref that shares its host's ID). Bytes their host no longer has count as
	 * deleted, as do those of a host that is revoked, which never answers again, but not those a host may be making yet
	 * (`taking`), where it can't say that it isn't; any other failure on the host they were taken on is thrown, once the
	 * copies have been seen to, for the snapshot's record to be kept and this tried again.
	 *
	 * A copy that can't be deleted now doesn't keep the snapshot's record: its holder stays, owing the deletion
	 * (`deleteSnapshotCopies`). One recorded only just as this ran is deleted once the sweep finds it with no record, or
	 * its host reports it (`DiskHolders.recordHoldings`).
	 */
	async function deleteSnapshotBytes(
		bytes: Pick<StoredSnapshot, "hostId" | "taking"> & { readonly ref: string },
	): Promise<void> {
		const { ref, taking } = bytes;
		const named = hostRef(bytes) ?? ref;
		const failed = await backend.deleteSnapshot(named).then(
			() => undefined,
			async (error: unknown) => {
				if (goneAlready(error) && (taking !== true || (await saysMaking(named)))) return undefined;
				return (await hostState(named)) === "revoked" ? undefined : { error };
			},
		);
		const hostId = refHost(named);
		if (hostId !== undefined) {
			const holders = [...(await diskHolders.holdersOf("snapshot", refId(named))).values()]
				.flat()
				.filter((holder) => holder.ref === ref);
			await diskHolders.deleteSnapshotCopies(holders.filter((holder) => holder.hostId !== hostId));
			if (failed === undefined) {
				for (const holder of holders) if (holder.hostId === hostId) await store.diskHolders.delete(holder.id);
			}
		}
		if (failed !== undefined) throw failed.error;
	}

	/** Whether the host a ref names would say so of a snapshot it is still making, asked to delete it. */
	const saysMaking = async (ref: string) => {
		const hostId = refHost(ref);
		const { hosts } = await backend.capabilities();
		// A backend's own hosts that say nothing of features, or whose refs name none (the stub), have none coming.
		const features = hosts.find((host) => host.id === hostId)?.features;
		return hostId === undefined || features?.includes(SNAPSHOT_MAKING_FEATURE) === true;
	};

	const hostState = async (ref: string) => {
		const hostId = refHost(ref);
		return hostId === undefined ? undefined : (await store.hosts.get(hostId))?.state;
	};

	/**
	 * Deletes a settling record: its bytes, unless another record has their ref, then the record. False, the record
	 * kept for the sweep to try again, when a read or a write failed or the host couldn't delete them. Another that is
	 * settling too has no need of them, so of two that go at once one always deletes them.
	 */
	async function releaseBytes(snapshot: StoredSnapshot): Promise<boolean> {
		const { id, ref, hostId, taking } = snapshot;
		try {
			const others = ref === undefined ? [] : await store.snapshots.list({ ref });
			if (ref !== undefined && others.every((other) => other.id === id || other.retiring?.settling === true)) {
				await deleteSnapshotBytes({ ref, hostId, taking });
			}
			await passMemoryOn(snapshot);
			await store.snapshots.deleteIf(id, (latest) => latest.state === "deleting");
			return true;
		} catch (error) {
			// Its host away, mostly, and tried again at each pass.
			if (!isKantelError(error, "unavailable")) loggedAs("releasing a snapshot", id)(error);
			return false;
		}
	}

	const copies = createSnapshotCopyKeeping({ ...options, hostOfSnapshot, holdsMemory });
	const sizes = createSnapshotSizes({ ...options, hostOfSnapshot });
	const { expireSnapshots, settling, withdrawSave } = createSnapshotExpiry({
		...options,
		hostOfSnapshot,
		releaseBytes,
	});

	/**
	 * Makes something depend on an existing snapshot (the model in `snapshot-expiry.ts`): `depend` writes the dependency,
	 * then the snapshot is read again, and anything but ready, or a read that fails, has `undo` roll it back. Answers whether it stands.
	 */
	async function adopt(snapshotId: string, depend: () => Promise<void>, undo: () => Promise<void>): Promise<boolean> {
		await depend();
		const still = await store.snapshots.get(snapshotId).then(
			(read) => read?.state === "ready",
			() => false,
		);
		if (still) return true;
		await undo();
		return false;
	}

	/** The error a create or fork answers when the snapshot it is made from was deleted under it. */
	const deletedMeanwhile = () => new KantelError("conflict", "The snapshot was deleted while it was being used");

	/**
	 * Admits a save's record against its host's limit on saved snapshot bytes (`savedBytesOver`): stored first,
	 * `creating` with what its bytes take (over `reserved`, unless that has gone), so every other save counts it from then
	 * on, on any gateway; then the account's total read again with it in, and the record made `ready` only when that
	 * fits. Of two saves at once, the one that reads second counts both: both may be refused, never both let through.
	 * Refused, or failing on the way, the record is taken back (`withdrawSave`) and the error thrown. One whose gateway
	 * died on the way is taken back by the sweep once it is `SAVE_ADMISSION_LEASE_MS` old; `ready` is written only over
	 * `creating` (compare-and-set), so an admission the sweep took back meanwhile fails, `conflict`, its bytes already
	 * released.
	 *
	 * Those it replaces are marked settling in the write that makes it `ready` (`admitSavedSnapshot`), so one is ready
	 * under its name whatever is cut short. Their bytes are deleted in the background (`releaseBytes`), as their hosts may
	 * be slow to or away, and nothing counts them any more: what fails, or goes with this gateway, is the sweep's.
	 */
	async function admitSave(
		snapshot: StoredSnapshot,
		{ reserved, replacing, closed, replaces, says }: SaveTerms,
	): Promise<void> {
		const gone = () =>
			new KantelError("conflict", "The snapshot was deleted, or given up on, while it was being saved");
		const creating: StoredSnapshot = { ...snapshot, state: "creating" };
		if (reserved === undefined) await store.snapshots.put(creating);
		try {
			const stored =
				reserved === undefined
					? creating
					: await store.snapshots.update(
							snapshot.id,
							(latest) => (latest.state === "creating" ? creating : undefined),
							reserved,
						);
			if (stored === undefined) {
				// Whatever deleted it may have come before its bytes did.
				await releaseRef(snapshot);
				throw gone();
			}
			const over = await sizes.savedBytesOver(snapshot.accountId, await hostOfSnapshot(snapshot), replacing, snapshot);
			if (over !== undefined) throw over;
			const replaced = await store.admitSavedSnapshot(snapshot, (saved) => replaces(saved).map(settling), says);
			if (replaced === "closed") throw closed();
			if (replaced === undefined) throw gone();
			keepGoing(copiesOnceReady(snapshot), "snapshot-copies", `snapshot ${snapshot.id}`);
			for (const gone of replaced) keepGoing(releaseBytes(gone), "snapshot-release", `snapshot ${gone.id}`);
		} catch (error) {
			await withdrawSave(snapshot.id).catch(() => undefined);
			throw error;
		}
	}

	/**
	 * Keeps the copies of a saved snapshot just made ready, where its host reported it before that: there were none to keep
	 * then, and it won't say so again until something changes there. One it reports from now on has them kept as it does.
	 */
	async function copiesOnceReady({ ref }: StoredSnapshot): Promise<void> {
		if (ref === undefined || refHost(ref) !== undefined || !diskHolders.syncsSnapshots) return;
		if ((await diskHolders.holdersOf("snapshot", refId(ref))).has("disk")) await copies.keepCopiesOf([ref]);
	}

	return {
		...copies,
		...sizes,
		expireSnapshots,
		withdrawSave,
		hostOfSnapshot,
		holdsMemory,
		admitSave,
		publishSnapshotOf,
		adopt,
		deletedMeanwhile,
		deleteUnnamed,
		deleteForGood,
		releaseBytes,
		releaseRef,
	};
}
