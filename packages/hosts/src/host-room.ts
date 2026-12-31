/**
 * The room this replica has given out on each host that the host's reports don't count yet: what was placed there since
 * the last one, and the template builds none has named.
 */
import type { Clock } from "@kantel/contracts";
import type { HeldMemory } from "./scheduler.ts";
import type { HostRecord } from "./store.ts";

export interface HostRoomOptions {
	readonly clock: Clock;
}

export interface HostRoom {
	/** What is given out on `host` beyond its last report. */
	reservedOn(host: HostRecord): {
		readonly memoryMiB: number;
		readonly diskGiB: number;
		readonly memory: readonly HeldMemory[];
	};
	/**
	 * Holds a sandbox's memory and disk on a host until its next report, or until what this answers is called: its host
	 * made nothing.
	 */
	reserve(hostId: string, memoryMiB: number, diskGiB: number): () => void;
	/** Holds a template build's memory and disk on a host until a report names it, or what this answers is called. */
	holdBuild(
		hostId: string,
		snapshotId: string,
		hold: { readonly memoryMiB: number; readonly diskGiB: number },
	): () => void;
	/** A host's report came in here: it counts all that was placed there before it. */
	reported(hostId: string): void;
}

export function createHostRoom(options: HostRoomOptions): HostRoom {
	const { clock } = options;

	/**
	 * What this replica placed on each host, each stamped with when, until the host's next report. A report clears it here
	 * when it comes in on this replica's connection; for a host whose connection another replica holds, a placement
	 * counts only while it is newer than the host's `lastSeenAt` in the shared registry, which that replica writes on
	 * every hello and heartbeat. So no replica goes on seeing a host as full after the host has reported again.
	 */
	const reserved = new Map<string, { at: number; memoryMiB: number; diskGiB: number }[]>();
	/**
	 * The template builds this replica started on each host and no report of the host has named yet, by snapshot ID:
	 * each holds its machine's memory and disk from before its call until a report names it (`HostCapacity.builds`, whose
	 * free memory and disk leave it out from then on) or the call ends, so it is counted once, and neither another build
	 * nor a create this replica places takes its room meanwhile. A fast check only: the host admits each build and create
	 * itself against everything it runs, every replica's included (`capacity` when it hasn't room), and counts a build in
	 * its reports until its machine has gone, however long after the call that is.
	 */
	const building = new Map<string, Map<string, { readonly memoryMiB: number; readonly diskGiB: number }>>();
	/**
	 * What this replica placed on `host` since its last report, and what its builds there hold that no report has named.
	 * A build a report names is let go here for good: the host counts it from then on, and a later report without it
	 * means it has ended.
	 */
	const reservedOn = (host: HostRecord) => {
		const since = host.lastSeenAt ?? Number.NEGATIVE_INFINITY;
		const live = (reserved.get(host.id) ?? []).filter((entry) => entry.at > since);
		if (live.length === 0) reserved.delete(host.id);
		else reserved.set(host.id, live);
		const builds = building.get(host.id);
		for (const snapshotId of host.capacity?.builds ?? []) builds?.delete(snapshotId);
		if (builds?.size === 0) building.delete(host.id);
		const held = [...live, ...(builds?.values() ?? [])];
		return {
			memoryMiB: held.reduce((sum, entry) => sum + entry.memoryMiB, 0),
			diskGiB: held.reduce((sum, entry) => sum + entry.diskGiB, 0),
			// As the host counts them (`freeMemoryOn`): a build in full.
			memory: [
				...live.map((entry) => ({ memoryMiB: entry.memoryMiB })),
				...[...(builds?.values() ?? [])].map((entry) => ({ memoryMiB: entry.memoryMiB, build: true })),
			] satisfies HeldMemory[],
		};
	};

	const reserve = (hostId: string, memoryMiB: number, diskGiB: number) => {
		const entry = { at: clock.now(), memoryMiB, diskGiB };
		reserved.set(hostId, [...(reserved.get(hostId) ?? []), entry]);
		return () => {
			const others = reserved.get(hostId)?.filter((each) => each !== entry) ?? [];
			if (others.length === 0) reserved.delete(hostId);
			else reserved.set(hostId, others);
		};
	};

	return {
		reservedOn,
		reserve,
		holdBuild(hostId, snapshotId, hold) {
			const holds = building.get(hostId) ?? new Map();
			holds.set(snapshotId, hold);
			building.set(hostId, holds);
			return () => {
				const current = building.get(hostId);
				if (current?.get(snapshotId) === hold) current.delete(snapshotId);
				if (current?.size === 0) building.delete(hostId);
			};
		},
		reported(hostId) {
			reserved.delete(hostId);
		},
	};
}
