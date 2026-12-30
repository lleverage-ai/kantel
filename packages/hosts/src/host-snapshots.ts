/** Each connected host's snapshot list, read now and then for what the compute plane keeps of it: bases and sizes. */
import type { Clock } from "@kantel/contracts";
import type { LinkedCompute } from "./compute-link.ts";
import type { ReliableHub } from "./host-calls.ts";
import { HOST_FEATURES, HostMethods } from "./protocol.ts";
import { snapshotRef } from "./snapshot-refs.ts";

/** How often a connected host's snapshot list is read again for their sizes (`HOST_FEATURES.snapshotSizes`). */
export const SNAPSHOT_SIZES_REFRESH_MS = 10 * 60 * 1000;

/** The most groups of shared files a host's snapshot list may name (`HostSharedBytes`). */
export const MAX_SHARED_GROUPS = 10_000;

export interface HostSnapshotsOptions {
	readonly hub: Pick<ReliableHub, "call">;
	readonly compute: LinkedCompute;
	readonly clock: Clock;
	readonly report: (work: Promise<unknown>) => void;
}

export interface HostSnapshots {
	/** Has its list read on its first heartbeat, for what its `features` say it can tell. */
	onHello(hostId: string, features: readonly string[] | undefined): void;
	readSnapshots(hostId: string): void;
	onDisconnected(hostId: string): void;
}

export function createHostSnapshots(options: HostSnapshotsOptions): HostSnapshots {
	const { hub, compute, clock, report } = options;

	/** Hosts whose snapshot bases haven't been read on their connection yet (image patching hosts only). */
	const snapshotBasesDue = new Set<string>();
	/**
	 * When each connected host that measures its snapshots (`HOST_FEATURES.snapshotSizes`) last had its snapshot list
	 * read for their sizes: absent until its first heartbeat, when it is read.
	 */
	const snapshotSizesReadAt = new Map<string, number>();
	/** Hosts that measure their snapshots, from their hello. */
	const measuresSnapshots = new Set<string>();
	/**
	 * Reads a host's snapshots, once a connection and then every `SNAPSHOT_SIZES_REFRESH_MS`, and passes on what they
	 * report: their bases, once a connection (snapshots saved before the host versioned its images have none recorded,
	 * and the host pins them when image patching starts), and their sizes on the disk now, from a host that measures them.
	 */
	const readSnapshots = (hostId: string) => {
		const link = compute.link;
		const bases = snapshotBasesDue.delete(hostId) && link?.recordBases !== undefined;
		const at = clock.now();
		const sizes =
			link?.recordSnapshotSizes !== undefined &&
			measuresSnapshots.has(hostId) &&
			at - (snapshotSizesReadAt.get(hostId) ?? Number.NEGATIVE_INFINITY) >= SNAPSHOT_SIZES_REFRESH_MS;
		if (!bases && !sizes) return;
		if (sizes) snapshotSizesReadAt.set(hostId, at);
		report(
			(async () => {
				const listed = await hub.call<{
					snapshots?: readonly { id?: unknown; base?: unknown; sizeBytes?: unknown; uniqueBytes?: unknown }[] | null;
					shared?: readonly { snapshots?: unknown; bytes?: unknown }[] | null;
				}>(hostId, HostMethods.snapshotList, { sandboxId: "" });
				const bytes = (value: unknown): value is number =>
					typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
				const baseReports: { ref: string; base: string }[] = [];
				const sizeReports: { ref: string; sizeBytes: number; uniqueBytes?: number }[] = [];
				for (const snap of listed.snapshots ?? []) {
					if (typeof snap.id !== "string") continue;
					const ref = snapshotRef(hostId, snap.id);
					if (typeof snap.base === "string" && snap.base !== "") baseReports.push({ ref, base: snap.base });
					if (bytes(snap.sizeBytes)) {
						sizeReports.push({
							ref,
							sizeBytes: snap.sizeBytes,
							...(bytes(snap.uniqueBytes) ? { uniqueBytes: snap.uniqueBytes } : {}),
						});
					}
				}
				// The files several snapshots share, by their holders: at most one group per set of holders, so as many as
				// the snapshots at most in practice; a list longer than that is a host's mistake, and is left out.
				const shared: { refs: string[]; bytes: number }[] = [];
				const groups = Array.isArray(listed.shared) ? listed.shared : [];
				if (groups.length <= MAX_SHARED_GROUPS) {
					for (const group of groups) {
						const ids = group.snapshots;
						if (!bytes(group.bytes) || !Array.isArray(ids) || ids.length < 2) continue;
						if (!ids.every((id): id is string => typeof id === "string")) continue;
						shared.push({ refs: ids.map((id) => snapshotRef(hostId, id)), bytes: group.bytes });
					}
				}
				if (bases && baseReports.length > 0) await link?.recordBases?.(hostId, { snapshots: baseReports });
				if (sizes && sizeReports.length > 0) await link?.recordSnapshotSizes?.(hostId, sizeReports, shared);
			})(),
		);
	};

	return {
		onHello(hostId, features) {
			// Its snapshots' bases, once it is welcomed (the hello doesn't carry them): on its first heartbeat.
			if (features?.includes(HOST_FEATURES.imagePatching) === true) snapshotBasesDue.add(hostId);
			else snapshotBasesDue.delete(hostId);
			// Its snapshots' sizes, read on its first heartbeat and then every so often, where it measures them.
			snapshotSizesReadAt.delete(hostId);
			if (features?.includes(HOST_FEATURES.snapshotSizes) === true) measuresSnapshots.add(hostId);
			else measuresSnapshots.delete(hostId);
		},
		readSnapshots,
		onDisconnected(hostId) {
			snapshotBasesDue.delete(hostId);
			snapshotSizesReadAt.delete(hostId);
			measuresSnapshots.delete(hostId);
		},
	};
}
