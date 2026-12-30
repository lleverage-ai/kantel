/**
 * Each connected host's newest report, kept here and written to the store only now and then, or at once where another
 * replica would place by it.
 */
import type { Clock } from "@kantel/contracts";
import type { HostCapacity } from "./protocol.ts";
import type { HostRecord, HostStore } from "./store.ts";

/**
 * How often a connected host's heartbeats are written to the store: half of `SEEN_BEFORE_START_MS` (120 s), so a process
 * that starts again still expects back the hosts connected before. In between, this process answers from the newest one
 * it had (`liveHeartbeats`). Other replicas have only the store to go by, so with any, one that says something else of
 * what they place by is written at once.
 */
export const HOST_HEARTBEAT_PERSIST_MS = 60 * 1000;

/**
 * How far free memory or committable memory must move before another replica needs an early store write rather than
 * waiting for the 60 s checkpoint (`HOST_HEARTBEAT_PERSIST_MS`); crossing `LOW_MEMORY_MIB` always writes early.
 */
const PLACEMENT_MEMORY_DELTA_MIB = 512;
const LOW_MEMORY_MIB = 2048;
/**
 * How far free disk must move before another replica needs an early store write; crossing `LOW_DISK_GIB` always
 * writes early.
 */
const PLACEMENT_DISK_DELTA_GIB = 10;
const LOW_DISK_GIB = 20;

/** What other replicas place by, of a host's report, apart from free memory/disk which are compared with thresholds. */
function placedBy({
	load1: _load1,
	disk: _disk,
	freeMemoryMiB: _freeMemoryMiB,
	freeDiskGiB: _freeDiskGiB,
	memory,
	mesh,
	...capacity
}: HostCapacity): string {
	return JSON.stringify({
		...capacity,
		...(memory === undefined
			? {}
			: {
					memory: [
						memory.mode,
						memory.state,
						memory.capacityMiB,
						memory.reservedMiB,
						memory.admission === undefined
							? undefined
							: [
									memory.admission.reservableMiB,
									memory.admission.startMiB,
									memory.admission.headroomMiB,
									memory.admission.headroomPercent,
								],
					],
				}),
		...(mesh === undefined
			? {}
			: { mesh: [mesh.address, mesh.peers.map((peer) => [peer.hostId, peer.path, peer.fetchBytesPerSecond])] }),
	});
}

/** Whether a numeric capacity gauge moved enough (or crossed its low-water mark) to matter to placement on another replica. */
function gaugeMoved(previous: number | undefined, current: number | undefined, delta: number, low: number): boolean {
	if (previous === current) return false;
	if (previous === undefined || current === undefined) return true;
	if (Math.abs(current - previous) >= delta) return true;
	return previous < low !== current < low;
}

/** Whether `current` differs from `previous` in a way that matters to placement on another gateway replica. */
function placementChanged(
	previous: { readonly key: string; readonly capacity: HostCapacity },
	key: string,
	current: HostCapacity,
): boolean {
	if (previous.key !== key) return true;
	if (gaugeMoved(previous.capacity.freeMemoryMiB, current.freeMemoryMiB, PLACEMENT_MEMORY_DELTA_MIB, LOW_MEMORY_MIB)) {
		return true;
	}
	if (gaugeMoved(previous.capacity.freeDiskGiB, current.freeDiskGiB, PLACEMENT_DISK_DELTA_GIB, LOW_DISK_GIB)) {
		return true;
	}
	return gaugeMoved(
		previous.capacity.memory?.admission?.committableMiB,
		current.memory?.admission?.committableMiB,
		PLACEMENT_MEMORY_DELTA_MIB,
		LOW_MEMORY_MIB,
	);
}

export interface HeartbeatsOptions {
	readonly store: HostStore;
	/** Whether other replicas place by what this one stores. */
	readonly clustered: boolean;
	readonly clock: Clock;
	readonly report: (work: Promise<unknown>) => void;
}

export interface Heartbeats {
	/** The store, its hosts read with their newest reports. */
	readonly store: HostStore;
	/** A hello's report, stored already at `at`. */
	onHello(hostId: string, capacity: HostCapacity, at: number): void;
	onHeartbeat(hostId: string, capacity: HostCapacity, receivedAt: number): void;
	/** Has the host's next heartbeat stored, whatever it says. */
	persistNext(hostId: string): void;
	onDisconnected(hostId: string): void;
}

export function createHeartbeats(options: HeartbeatsOptions): Heartbeats {
	const { clustered, clock, report } = options;
	/** The newest report of each host connected here that isn't stored yet, which every read of a host through `store` has over what is. */
	const liveHeartbeats = new Map<
		string,
		{ readonly capacity: HostCapacity; readonly capacityAt: number; readonly lastSeenAt: number }
	>();
	const newest = (host: HostRecord): HostRecord => {
		const live = liveHeartbeats.get(host.id);
		return live === undefined ? host : { ...host, ...live };
	};
	// Over the store itself, not a copy: what a caller changes on it later still holds.
	const store: HostStore = Object.assign(Object.create(options.store) as HostStore, {
		getHost: async (hostId: string) => {
			const host = await options.store.getHost(hostId);
			return host === undefined ? undefined : newest(host);
		},
		listHosts: async () => (await options.store.listHosts()).map(newest),
	});
	/** What was last stored of each of them, and when (`HOST_HEARTBEAT_PERSIST_MS`). */
	const persistedHeartbeats = new Map<
		string,
		{ readonly key: string; readonly capacity: HostCapacity; readonly lastSeenAt: number }
	>();

	return {
		store,
		onHello(hostId, capacity, at) {
			liveHeartbeats.delete(hostId);
			persistedHeartbeats.set(hostId, { key: placedBy(capacity), capacity, lastSeenAt: at });
		},
		onHeartbeat(hostId, capacity, receivedAt) {
			const key = placedBy(capacity);
			const live = { capacity, capacityAt: receivedAt, lastSeenAt: receivedAt };
			liveHeartbeats.set(hostId, live);
			const persisted = persistedHeartbeats.get(hostId);
			if (
				persisted === undefined ||
				(clustered && placementChanged(persisted, key, capacity)) ||
				receivedAt - persisted.lastSeenAt >= HOST_HEARTBEAT_PERSIST_MS
			) {
				report(
					(async () => {
						await store.updateHost(hostId, (host) => ({ ...host, ...live, lastSeenAt: clock.now() }));
						// Unless it went, or said more, as this was written.
						if (liveHeartbeats.get(hostId) !== live) return;
						liveHeartbeats.delete(hostId);
						persistedHeartbeats.set(hostId, { key, capacity, lastSeenAt: receivedAt });
					})(),
				);
			}
		},
		persistNext(hostId) {
			persistedHeartbeats.delete(hostId);
		},
		onDisconnected(hostId) {
			liveHeartbeats.delete(hostId);
			persistedHeartbeats.delete(hostId);
		},
	};
}
