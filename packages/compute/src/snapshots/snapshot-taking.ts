/**
 * A new snapshot's bytes, and its record until it has them: taken of its sandbox as it is, or copied from a snapshot there
 * already. The record it then has, and whether it is let through, are `snapshots/snapshots.ts`'s.
 */
import { isKantelError, KantelError } from "@kantel/contracts";
import type { KeepSnapshotOptions, SandboxBackend, SnapshotMadeOn } from "../backend.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import { recordedMachine, recordsMachine } from "../machine.ts";
import type { ComputeStore, StoredSandbox, StoredSnapshot } from "../store.ts";
import { SAVE_TAKING_MS, type SnapshotBytes } from "./snapshot-bytes.ts";
import type { SnapshotReading } from "./snapshot-reading.ts";
import { readyRef } from "./snapshot-refs.ts";

/** What a snapshot was made on (`SnapshotMadeOn`), copied for another record: none where it says none. */
export function madeOnOf(made: SnapshotMadeOn): SnapshotMadeOn {
	return {
		...(made.cpu === undefined ? {} : { cpu: { ...made.cpu } }),
		...(made.runtime === undefined ? {} : { runtime: made.runtime }),
	};
}

/** What a saved snapshot's record says of its bytes. */
export interface SavedBytes
	extends Pick<StoredSnapshot, "ref" | "hostId" | "sizeBytes" | "fullSizeBytes" | "base" | "takenAt"> {
	readonly ref: string;
	readonly memory: boolean;
	/** What its memory was made on, where its host said. */
	readonly made: SnapshotMadeOn;
	/** The machine of the sandbox when they were taken: a copied snapshot's own, where it records one. */
	readonly machine: ReturnType<typeof recordedMachine>;
}

/** Stores a snapshot's record with its bytes' ref, before its host is asked for them (`KeepSnapshotOptions.reserve`). */
type Reserve = NonNullable<KeepSnapshotOptions["reserve"]>;

export interface SnapshotTakingOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly hosts: Pick<HostRegistry, "requireHostReachable">;
	readonly snapshotBytes: Pick<SnapshotBytes, "holdsMemory" | "keptSize" | "savedBytesOver" | "withdrawSave">;
	readonly reading: Pick<SnapshotReading, "requireSnapshotHostReachable">;
}

export type SnapshotTaking = ReturnType<typeof createSnapshotTaking>;

export function createSnapshotTaking(options: SnapshotTakingOptions) {
	const { store, backend, now } = options;
	const { requireHostReachable } = options.hosts;
	const { holdsMemory, keptSize, savedBytesOver, withdrawSave } = options.snapshotBytes;
	const { requireSnapshotHostReachable } = options.reading;

	/**
	 * A new snapshot's record while it has no bytes yet: `reserve` stores it, `creating`, before its host is asked for
	 * them, so the sweep finds them should this gateway go.
	 */
	function reservation(own: Omit<StoredSnapshot, "state" | "memory" | "createdAt">) {
		let stored: StoredSnapshot | undefined;
		const reserve: Reserve = async (at) => {
			const record: StoredSnapshot = {
				...own,
				...at,
				state: "creating",
				taking: true,
				memory: false,
				createdAt: now() + SAVE_TAKING_MS,
			};
			await store.snapshots.put(record);
			stored = record;
		};
		return {
			reserve,
			/** The record, where its backend had it stored. */
			stored: () => stored,
			/**
			 * Takes it back, its bytes with it, once its host is known to have `answered`. Where it may be making them still, the
			 * record stays for the sweep: a delete now could come first.
			 */
			async giveUp(error: unknown, answered: boolean): Promise<void> {
				if (stored === undefined) return;
				if (!answered && !(isKantelError(error) && error.code !== "unavailable")) return;
				await withdrawSave(own.id).catch(() => undefined);
			},
		};
	}

	/**
	 * A save's bytes from a snapshot there already: kept under a ref of the saved snapshot's own, or, by a host that
	 * doesn't, its source's, shared.
	 */
	async function copyForSave(
		source: StoredSnapshot,
		current: StoredSandbox,
		replacing: StoredSnapshot | undefined,
		reserve: Reserve,
	): Promise<SavedBytes> {
		const from = readyRef(source);
		await requireSnapshotHostReachable(from);
		const kept = await backend.keepSnapshot(from, { reserve });
		const same = {
			// Its source's own time: unknown for one saved before this was kept.
			takenAt: source.takenAt ?? (source.kind === "automatic" ? source.createdAt : undefined),
			machine: recordsMachine(source)
				? recordedMachine(source)
				: source.sandboxType === current.type
					? recordedMachine(current)
					: {},
		};
		if (kept === undefined) {
			// Sharing its source's bytes, it names them as its source does, and counts as it does.
			const { ref = from, hostId, sizeBytes, fullSizeBytes, base } = source;
			const memory = await holdsMemory(source);
			return { ...same, ref, hostId, sizeBytes, fullSizeBytes, base, memory, made: madeOnOf(source) };
		}
		return {
			...same,
			ref: kept.ref,
			hostId: kept.hostId,
			// Its new bytes are recorded (`admitSave`) whatever happens here: a size not worked out is its whole size.
			sizeBytes: await keptSize(kept, replacing).catch(() => kept.sizeBytes),
			// All its files take, shared ones included: what the host's limit counts it at.
			fullSizeBytes: kept.sizeBytes,
			base: kept.base ?? source.base,
			memory: kept.memory ?? (await holdsMemory(source)),
			made: madeOnOf(kept.runtime === undefined ? source : kept),
		};
	}

	/** A save's bytes from the sandbox as it is now: refused, `conflict`, where it has none to save. */
	async function takeForSave(
		current: StoredSandbox,
		withMemory: boolean,
		replacing: StoredSnapshot | undefined,
		reserve: Reserve,
	): Promise<SavedBytes> {
		// Stopped with no snapshot of that (it couldn't be saved): its host has its disk, to save now.
		const onDisk = current.hostId !== undefined && (current.state === "stopped" || current.state === "paused");
		if (current.state !== "running" && !onDisk) {
			throw new KantelError("conflict", "The sandbox has no state to save yet");
		}
		// Its host went while the save waited.
		await requireHostReachable(current);
		// At the host's limit already: nothing is taken.
		const full = await savedBytesOver(current.accountId, current.hostId, replacing);
		if (full !== undefined) throw full;
		const taken = await backend.takeSnapshot(current.id, { memory: withMemory, reserve });
		return {
			ref: taken.ref,
			hostId: taken.hostId,
			sizeBytes: await keptSize(taken, replacing).catch(() => taken.sizeBytes),
			fullSizeBytes: taken.sizeBytes,
			base: taken.base,
			memory: taken.memory === true,
			made: madeOnOf(taken),
			machine: recordedMachine(current),
		};
	}

	return { reservation, copyForSave, takeForSave };
}
