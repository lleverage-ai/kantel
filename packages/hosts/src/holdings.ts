/**
 * What hosts hold of the disk store's objects: kept in the compute plane's catalogue from their reports, answered from
 * the last one, and fetched or deleted on a host.
 */
import type { Clock } from "@kantel/contracts";
import type { OnHost } from "./checked-calls.ts";
import type { HostHoldingsReport, LinkedCompute } from "./compute-link.ts";
import { storedCapacity } from "./facts.ts";
import type { ReliableHub } from "./host-calls.ts";
import {
	type HostCapacity,
	type HostDiskFetchParams,
	type HostFetchProgress,
	HostMethods,
	type HostObjectKind,
	type HostStickyHolding,
} from "./protocol.ts";
import type { HostStore } from "./store.ts";

/**
 * What a host's last capacity report says of a version of a disk store object: when Kantel received the report (absent
 * with none), whether the host holds the version, and its fetch there as listed, `queued`, `running` or `failed` with
 * its error. Without `fetch`, the report lists no fetch of it, or says nothing of fetches (a host that doesn't fetch, or
 * from before it said).
 */
export interface HostObjectFetch {
	readonly at?: number;
	readonly held: boolean;
	readonly fetch?: HostFetchProgress;
}

/** A connected host's last capacity report's sticky disk holdings (`HostCapacity.stickyDisks`). */
export interface HostStickyReport {
	readonly hostId: string;
	/** When Kantel received the report: the host measured it a moment before. */
	readonly at: number;
	/** The versions it holds. Absent: it doesn't say (a host without sticky disks, or from before them), not none. */
	readonly stickyDisks?: readonly HostStickyHolding[];
}

export interface HoldingsOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "connected">;
	readonly onHost: OnHost;
	readonly compute: LinkedCompute;
	readonly clock: Clock;
	readonly report: (work: Promise<unknown>) => void;
}

export interface Holdings {
	/** Deletes a sticky disk's version (or all its versions) from a host that runs sticky disks; `unavailable` if away. */
	stickyDelete(hostId: string, diskId: string, version?: string): Promise<void>;
	/** What each host connected here last reported holding of sticky disks, and when that report arrived. */
	stickyReports(): Promise<HostStickyReport[]>;
	/**
	 * Has a host fetch a disk version from its peers (`disk.fetch`, `HOST_FEATURES.diskSync`), resolving once the fetch
	 * has started, to when the host answered (the clock a capacity report's `HostObjectFetch.at` is on): a report received
	 * after says how this fetch goes. `unavailable` if away.
	 */
	diskFetch(hostId: string, params: HostDiskFetchParams): Promise<number>;
	/**
	 * What a host's last capacity report, as kept, says of a version of a disk store object (`HostObjectFetch`): whether
	 * it holds it (`HostCapacity.holdings`), as a fetch it was told of has arrived once it does, and how its fetch goes
	 * (`HostCapacity.fetches`).
	 */
	objectFetch(hostId: string, kind: HostObjectKind, objectId: string, version: string): Promise<HostObjectFetch>;
	/** What a hello says it holds, for the heartbeats after it that leave out what hasn't changed. */
	onHello(hostId: string, capacity: HostCapacity): void;
	withCarriedHoldings(hostId: string, capacity: HostCapacity): HostCapacity;
	recordHoldings(hostId: string, at: number, capacity: HostCapacity): void;
	onDisconnected(hostId: string): void;
}

export function createHoldings(options: HoldingsOptions): Holdings {
	const { store, hub, onHost, compute, clock, report } = options;

	/**
	 * Keeps a report's holdings (sticky disks' versions, objects of other kinds, and fetches) in the catalogue, received
	 * at `at`, in its own time and one at a time per host. The catalogue takes only a host's newest report, on any gateway
	 * (`DiskHolderWrites`), so one held up here never undoes a newer. Nothing from a report that doesn't say what it
	 * holds: absent isn't none.
	 */
	const holdingsRecorded = new Map<string, Promise<void>>();
	/** Last reported holdings per connected host, carried forward on heartbeats that omit unchanged holdings. */
	const lastHoldings = new Map<string, Pick<HostCapacity, "stickyDisks" | "holdings" | "fetches">>();
	const withCarriedHoldings = (hostId: string, capacity: HostCapacity): HostCapacity => {
		const prev = lastHoldings.get(hostId);
		const stickyDisks = capacity.stickyDisks ?? prev?.stickyDisks;
		const holdings = capacity.holdings ?? prev?.holdings;
		const fetches = capacity.fetches ?? prev?.fetches;
		lastHoldings.set(hostId, {
			...(stickyDisks === undefined ? {} : { stickyDisks }),
			...(holdings === undefined ? {} : { holdings }),
			...(fetches === undefined ? {} : { fetches }),
		});
		return {
			...capacity,
			...(stickyDisks === undefined ? {} : { stickyDisks }),
			...(holdings === undefined ? {} : { holdings }),
			...(fetches === undefined ? {} : { fetches }),
		};
	};
	const recordHoldings = (hostId: string, at: number, capacity: HostCapacity) => {
		const link = compute.link;
		const { stickyDisks, holdings: objects, fetches } = capacity;
		if (
			link?.recordHoldings === undefined ||
			(stickyDisks === undefined && objects === undefined && fetches === undefined)
		)
			return;
		const held: HostHoldingsReport = {
			...(stickyDisks === undefined ? {} : { stickyDisks }),
			...(objects === undefined ? {} : { objects }),
			...(fetches === undefined ? {} : { fetches }),
		};
		const previous = holdingsRecorded.get(hostId) ?? Promise.resolve();
		const next = previous.then(() => link.recordHoldings?.(hostId, at, held));
		const settled = next.catch(() => undefined);
		holdingsRecorded.set(hostId, settled);
		void settled.then(() => {
			if (holdingsRecorded.get(hostId) === settled) holdingsRecorded.delete(hostId);
		});
		report(next);
	};

	return {
		onHello(hostId, capacity) {
			lastHoldings.set(hostId, {
				...(capacity.stickyDisks === undefined ? {} : { stickyDisks: capacity.stickyDisks }),
				...(capacity.holdings === undefined ? {} : { holdings: capacity.holdings }),
				...(capacity.fetches === undefined ? {} : { fetches: capacity.fetches }),
			});
		},
		withCarriedHoldings,
		recordHoldings,
		onDisconnected(hostId) {
			lastHoldings.delete(hostId);
		},
		async stickyDelete(hostId, diskId, version) {
			// Routed as any call to a host: on this replica's connection or another's.
			await onHost(hostId, HostMethods.stickyDelete, { diskId, ...(version === undefined ? {} : { version }) });
		},
		async objectFetch(hostId, kind, objectId, version) {
			const host = await store.getHost(hostId);
			const capacity = storedCapacity(host?.capacity);
			const held =
				capacity?.holdings?.[kind]?.some(
					(each) => each.objectId === objectId && each.versions.some((stored) => stored.version === version),
				) === true;
			const fetch = capacity?.fetches?.find(
				(each) => each.kind === kind && each.objectId === objectId && each.version === version,
			);
			return {
				...(capacity === undefined || host?.capacityAt === undefined ? {} : { at: host.capacityAt }),
				held,
				...(fetch === undefined ? {} : { fetch }),
			};
		},
		async diskFetch(hostId, params) {
			// Routed as any call to a host: on this replica's connection or another's.
			await onHost(hostId, HostMethods.diskFetch, params);
			return clock.now();
		},
		async stickyReports() {
			// Only hosts connected here: one away (or on another replica) is left to whoever holds it now.
			const reports: HostStickyReport[] = [];
			for (const host of await store.listHosts()) {
				if (host.revoked || host.capacityAt === undefined || !hub.connected(host.id)) continue;
				const capacity = storedCapacity(host.capacity);
				if (capacity === undefined) continue;
				reports.push({
					hostId: host.id,
					at: host.capacityAt,
					...(capacity.stickyDisks === undefined ? {} : { stickyDisks: capacity.stickyDisks }),
				});
			}
			return reports;
		},
	};
}
