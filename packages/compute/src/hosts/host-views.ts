/**
 * Hosts as the API answers them: each record with what is placed on it, its evacuation, its disk's split by whose the
 * snapshots are, and what it last reported. It only reads.
 */
import type { computeSchema } from "@kantel/api";
import type { BackendDiskUsage } from "../backend.ts";
import type { ComputeStore, StoredHost } from "../store.ts";
import type { Usage } from "../usage/usage.ts";
import { evacuationProgress } from "./evacuation-outcomes.ts";
import { isUpdating } from "./host-records.ts";
import type { HostRegistry } from "./host-registry.ts";

export interface HostViewsOptions {
	readonly store: Pick<ComputeStore, "evacuations" | "listHostAllocatedSandboxes" | "savedRefs">;
	readonly now: () => number;
	readonly hosts: Pick<HostRegistry, "hostMemoryOf" | "hostMeshOf" | "refusesNewVms">;
	readonly usage: Pick<Usage, "catchUpUsage" | "hostSparklines">;
}

export interface HostViews {
	hostViews(hosts: readonly StoredHost[], scope: "all" | "subset"): Promise<computeSchema.Host[]>;
	hostView(host: StoredHost): Promise<computeSchema.Host>;
	changedView(host: StoredHost, written: StoredHost): Promise<computeSchema.Host>;
}

export function createHostViews(options: HostViewsOptions): HostViews {
	const { store, now } = options;
	const { hostMemoryOf, hostMeshOf, refusesNewVms } = options.hosts;
	const { catchUpUsage, hostSparklines } = options.usage;

	/**
	 * A host's disk as the API answers it (`Host.diskUsage`): the snapshots the host measured, split by this plane's
	 * records, as the host can't tell (`BackendDiskUsage`). Saved: what the refs on it that are `saved` hold, copies of
	 * those another host took included, of the files the host counted as snapshots, by its split by snapshot in this very
	 * measure (each saved ref's own files, and each group a saved one holds, once), so files it counted elsewhere first (a
	 * stop's memory, a bundle drive, another filesystem's) are in neither; automatic: the rest. A ref its split doesn't name
	 * (an isolate's, whose snapshots are its sandbox's files) counts nothing. For display only: the limit counts by full
	 * sizes (`savedBytesOver`).
	 */
	function diskView(measure: BackendDiskUsage, saved: ReadonlySet<string>): computeSchema.HostDiskUsage {
		const { snapshotsBytes, snapshotOwnBytes = {}, snapshotShared = [], ...rest } = measure;
		let bytes = 0;
		for (const [ref, own] of Object.entries(snapshotOwnBytes)) if (saved.has(ref)) bytes += own;
		for (const group of snapshotShared) if (group.refs.some((ref) => saved.has(ref))) bytes += group.bytes;
		const savedSnapshotsBytes = Math.min(bytes, snapshotsBytes);
		return { ...rest, savedSnapshotsBytes, automaticSnapshotsBytes: snapshotsBytes - savedSnapshotsBytes };
	}

	/** Builds views for `hosts` together in a constant number of reads, regardless of how many hosts there are. */
	async function hostViews(hosts: readonly StoredHost[], scope: "all" | "subset"): Promise<computeSchema.Host[]> {
		if (hosts.length === 0) return [];
		await catchUpUsage();
		const hostIds = hosts.map((host) => host.id);
		const refs = hosts.flatMap((host) => Object.keys(host.diskUsage?.snapshotOwnBytes ?? {}));
		const [placed, evacuations, saved] = await Promise.all([
			scope === "all" ? store.listHostAllocatedSandboxes() : store.listHostAllocatedSandboxes(hostIds),
			hosts.length === 1
				? store.evacuations.get(hosts[0]!.id).then((evac) => (evac === undefined ? [] : [evac]))
				: hosts.length <= 80
					? store.evacuations.list(undefined, { id: hostIds })
					: store.evacuations.list(),
			// Every host's automatic snapshots outnumber the saved ones, so all of those are read; of some hosts, what is there.
			refs.length === 0 ? new Set<string>() : store.savedRefs(scope === "all" ? undefined : refs),
		]);
		const allocatedByHost = new Map<string, { sandboxes: number; vcpus: number; memoryMb: number; diskGb: number }>();
		for (const sandbox of placed) {
			if (sandbox.hostId === undefined) continue;
			if (sandbox.state === "error" && !sandbox.hasDeleteOwed) continue;
			let totals = allocatedByHost.get(sandbox.hostId);
			if (totals === undefined) {
				totals = { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 };
				allocatedByHost.set(sandbox.hostId, totals);
			}
			// Isolates share their owner's VM, so what one asked for isn't a share of the host: they count as sandboxes only.
			totals.sandboxes += 1;
			if (sandbox.type !== "isolate") {
				totals.vcpus += sandbox.resources?.vcpus ?? 0;
				totals.memoryMb += sandbox.resources?.memoryMb ?? 0;
				totals.diskGb += sandbox.resources?.diskGb ?? 0;
			}
		}
		const evacuationsByHost = new Map(evacuations.map((evacuation) => [evacuation.id, evacuation]));
		const at = now();
		return hosts.map((host) => {
			// An update that hasn't happened in its window isn't under way, whether or not the record was refreshed since.
			const {
				updating,
				updateFailed,
				diskUsage,
				drainEpoch: _drain,
				poolSince: _since,
				evacuation: _evacuation,
				overdueAt: _overdue,
				lostMarkedAt: _lost,
				strandOwed: _strand,
				drainedAt,
				...rest
			} = host;
			const pending = isUpdating(host, at);
			const evacuation = evacuationsByHost.get(host.id);
			const allocated = allocatedByHost.get(host.id) ?? { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 };
			return {
				...rest,
				...(host.state === "draining" && drainedAt !== undefined ? { drainedAt } : {}),
				...(evacuation === undefined ? {} : { evacuation: evacuationProgress(evacuation) }),
				...(diskUsage === undefined ? {} : { diskUsage: diskView(diskUsage, saved) }),
				// One under way again says nothing of the last.
				...(pending ? { updating } : updateFailed === undefined ? {} : { updateFailed }),
				usage: hostSparklines(host.id),
				...(refusesNewVms(host) ? { refusesNewMicrovms: true } : {}),
				...hostMemoryOf(host.id),
				// A revoked or dropped host's last report says nothing about now (a revoke answers before the next read).
				...(host.state === "revoked" || host.state === "unreachable" ? {} : hostMeshOf(host.id)),
				allocated,
			};
		});
	}

	async function hostView(host: StoredHost): Promise<computeSchema.Host> {
		const [view] = await hostViews([host], "subset");
		return view!;
	}

	/** `written`, `host`'s record after a change to it, with the room `host` was read with: the record's is a while old. */
	const changedView = ({ capacity, diskUsage }: StoredHost, written: StoredHost) =>
		hostView({ ...written, capacity, ...(diskUsage === undefined ? {} : { diskUsage }) });

	return { hostViews, hostView, changedView };
}
