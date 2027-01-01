/**
 * A snapshot's files read from a host that has them: the one it was taken on, else another that holds a copy. Refused at
 * once while none is there.
 */
import { isKantelError } from "@kantel/contracts";
import { hostNotConnected, isSnapshotNotHeld, type SandboxBackend } from "../backend.ts";
import type { DiskHolders } from "../disks/disk-holders.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import type { ComputeStore, StoredSnapshot } from "../store.ts";
import { readyRef, refHost, refId } from "./snapshot-refs.ts";

export interface SnapshotReadingOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly hosts: Pick<HostRegistry, "hostBack">;
	readonly diskHolders: Pick<DiskHolders, "holdersOf">;
}

export interface SnapshotReading {
	/** Refuses a call to a snapshot's host while that host is away. */
	requireSnapshotHostReachable(ref: string): Promise<void>;
	/** Reads a snapshot's files with `read`, given its ref on each host that has them until one answers. */
	readingFiles<T>(snapshot: StoredSnapshot, read: (ref: string) => Promise<T>): Promise<T>;
}

export function createSnapshotReading(options: SnapshotReadingOptions): SnapshotReading {
	const { store, backend, diskHolders } = options;
	const { hostBack } = options.hosts;

	/**
	 * `requireHostReachable` for what's on a snapshot's host (its files, a copy of its bytes): refused at once, without
	 * naming the host, rather than failing in the host call. A ref no host backend names (the stub's) always passes.
	 */
	async function requireSnapshotHostReachable(ref: string): Promise<void> {
		const hostId = refHost(ref);
		if (hostId === undefined) return;
		if ((await backend.hostConnected(hostId).catch(() => undefined)) !== false) return;
		if (!(await hostBack(hostId))) throw hostNotConnected();
	}

	/**
	 * Reads a snapshot's files with `read`, given its ref on the host it was taken on, else, with that away or gone, or
	 * failing for want of the host or of the snapshot, on each other in its pool that holds its disk, until one answers. A
	 * host's word on the path is the answer: every copy has the same files. Refused as `requireSnapshotHostReachable`
	 * refuses where none is there, and as the first failed where all did.
	 */
	async function readingFiles<T>(snapshot: StoredSnapshot, read: (ref: string) => Promise<T>): Promise<T> {
		const failures: unknown[] = [];
		for await (const ref of refsToRead(snapshot)) {
			try {
				return await read(ref);
			} catch (error) {
				if (!isSnapshotNotHeld(error) && !isKantelError(error, "unavailable")) throw error;
				failures.push(error);
			}
		}
		if (failures.length > 0) throw failures[0];
		const ref = readyRef(snapshot);
		await requireSnapshotHostReachable(ref);
		return read(ref);
	}

	/** The refs `readingFiles` tries, each found once the one before has failed. */
	async function* refsToRead(snapshot: StoredSnapshot): AsyncGenerator<string> {
		const ref = readyRef(snapshot);
		const taken = refHost(ref);
		if (taken === undefined || (await backend.hostConnected(taken).catch(() => undefined)) === true) yield ref;
		if (taken !== undefined) yield* copiesToRead(snapshot, taken);
	}

	/** A snapshot's refs on the connected hosts of its pool, but `taken`, that hold its disk as a copy of its very ref. */
	async function* copiesToRead({ ref, poolId }: StoredSnapshot, taken: string): AsyncGenerator<string> {
		if (ref === undefined) return;
		const disks = (await diskHolders.holdersOf("snapshot", refId(ref))).get("disk") ?? [];
		const held = disks.filter((disk) => disk.ref === ref && disk.state === "held" && disk.hostId !== taken);
		if (held.length === 0) return;
		const hosts = await store.hosts.list({}, { id: [taken, ...held.map(({ hostId }) => hostId)] });
		const pool = poolId ?? hosts.find(({ id }) => id === taken)?.poolId;
		for (const { id, state, poolId: inPool } of hosts) {
			if (id === taken || pool === undefined || inPool !== pool) continue;
			if (state !== "online" && state !== "draining") continue;
			if ((await backend.hostConnected(id).catch(() => undefined)) === true) yield `${id}/${refId(ref)}`;
		}
	}

	return { requireSnapshotHostReachable, readingFiles };
}
