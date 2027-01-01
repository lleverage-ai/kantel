/**
 * What hosts hold of the disk store's objects: kept in the compute plane's catalogue from their reports, answered from
 * the last one, and fetched or deleted on a host.
 */
import type { Clock } from "@kantel/contracts";
import type { OnHost } from "./checked-calls.ts";
import type { HostHoldingsReport, LinkedCompute } from "./compute-link.ts";
import { storedCapacity } from "./facts.ts";
import type { HostCallOptions, ReliableHub } from "./host-calls.ts";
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
 * from before it said). `gone`: the host is revoked, or there is none such, so nothing comes of its fetch.
 */
export interface HostObjectFetch {
	readonly at?: number;
	readonly held: boolean;
	readonly gone?: true;
	readonly fetch?: HostFetchProgress;
}

/**
 * How old a report may be for a host connected here to be answered for by it, without a read of the store: two of its
 * heartbeats, so one whose link has gone quiet, or who is at another gateway by now, is read.
 */
const SAID_HERE_MS = 30_000;
/** How long what was read of a host is answered to every other create that asks: just under their poll. */
const READ_SHARED_MS = 900;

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
	diskFetch(hostId: string, params: HostDiskFetchParams, call?: Pick<HostCallOptions, "timeoutMs">): Promise<number>;
	/**
	 * What a host's last capacity report says of a version of a disk store object (`HostObjectFetch`): whether
	 * it holds it (`HostCapacity.holdings`), as a fetch it was told of has arrived once it does, and how its fetch goes
	 * (`HostCapacity.fetches`). Of a host connected here it asks nothing of the store; of any other, one read a second at
	 * most, however many creates wait on it.
	 */
	objectFetch(hostId: string, kind: HostObjectKind, objectId: string, version: string): Promise<HostObjectFetch>;
	/** What a hello says it holds, for the heartbeats after it that leave out what hasn't changed. */
	onHello(hostId: string, capacity: HostCapacity, at: number): void;
	withCarriedHoldings(hostId: string, capacity: HostCapacity, at: number): HostCapacity;
	recordHoldings(hostId: string, at: number, capacity: HostCapacity): void;
	onDisconnected(hostId: string): void;
}

type SaidHoldings = Pick<HostCapacity, "stickyDisks" | "holdings" | "fetches">;

/** What a host said it holds, and when Kantel received that: absent for one that hasn't said. */
type SaidAt = SaidHoldings & { readonly at?: number };

/** What a report says a host holds, and for what it leaves out as unchanged, what the one `before` it said. */
export function holdingsOf(capacity: HostCapacity, before?: SaidHoldings): SaidHoldings {
	const stickyDisks = capacity.stickyDisks ?? before?.stickyDisks;
	const holdings = capacity.holdings ?? before?.holdings;
	const fetches = capacity.fetches ?? before?.fetches;
	return {
		...(stickyDisks === undefined ? {} : { stickyDisks }),
		...(holdings === undefined ? {} : { holdings }),
		...(fetches === undefined ? {} : { fetches }),
	};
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
	const lastHoldings = new Map<string, SaidHoldings & { readonly at: number }>();
	const withCarriedHoldings = (hostId: string, capacity: HostCapacity, at: number): HostCapacity => {
		const carried = { ...capacity, ...holdingsOf(capacity, lastHoldings.get(hostId)) };
		lastHoldings.set(hostId, { ...holdingsOf(carried), at });
		return carried;
	};

	/** What the store has of hosts not connected here, each read shared for `READ_SHARED_MS`. */
	const reads = new Map<string, Promise<SaidAt | "gone">>();
	const readHoldings = (hostId: string): Promise<SaidAt | "gone"> => {
		const shared = reads.get(hostId);
		if (shared !== undefined) return shared;
		const reading = store.getHost(hostId).then((host) => {
			if (host === undefined || host.revoked) return "gone";
			const capacity = storedCapacity(host.capacity);
			if (capacity === undefined) return {};
			return { ...holdingsOf(capacity), ...(host.capacityAt === undefined ? {} : { at: host.capacityAt }) };
		});
		reads.set(hostId, reading);
		setTimeout(() => reads.delete(hostId), READ_SHARED_MS);
		return reading;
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
		onHello(hostId, capacity, at) {
			lastHoldings.set(hostId, { ...holdingsOf(capacity), at });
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
			const here = lastHoldings.get(hostId);
			const said = here !== undefined && clock.now() - here.at < SAID_HERE_MS ? here : await readHoldings(hostId);
			if (said === "gone") return { held: false, gone: true };
			const held =
				said.holdings?.[kind]?.some(
					(each) => each.objectId === objectId && each.versions.some((stored) => stored.version === version),
				) === true;
			const fetch = said.fetches?.find(
				(each) => each.kind === kind && each.objectId === objectId && each.version === version,
			);
			return {
				...(said.at === undefined ? {} : { at: said.at }),
				held,
				...(fetch === undefined ? {} : { fetch }),
			};
		},
		async diskFetch(hostId, params, call) {
			// Routed as any call to a host: on this replica's connection or another's.
			await onHost(hostId, HostMethods.diskFetch, params, call);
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
