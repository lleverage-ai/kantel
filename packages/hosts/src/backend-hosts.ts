/**
 * The hosts themselves, as the compute API sees them: what each is and can do, whether it is there, and the changes the
 * API tells the hosts service of. It needs that service, and keeps nothing.
 */
import type {
	BackendCapabilities,
	BackendDiskSync,
	BackendDiskUsage,
	BackendHost,
	BackendScheduler,
	BackendSize,
	SandboxBackend,
} from "@kantel/compute";
import { isKantelError } from "@kantel/contracts";
import { withoutAdmission } from "./facts.ts";
import type { HostDiskUsage, SandboxTier } from "./protocol.ts";
import type { HostsService } from "./service.ts";
import { snapshotRef } from "./snapshot-refs.ts";

const SIZE_NAMES = new Set(["small", "default", "large", "xlarge"]);

/** A host's disk measure as the compute service takes it (`BackendDiskUsage`): its split by snapshot named by ref. */
function diskByRef(hostId: string, usage: HostDiskUsage): BackendDiskUsage {
	const { snapshotOwnBytes, snapshotShared, ...rest } = usage;
	if (snapshotOwnBytes === undefined) return { ...rest };
	return {
		...rest,
		snapshotOwnBytes: Object.fromEntries(
			Object.entries(snapshotOwnBytes).map(([id, bytes]) => [snapshotRef(hostId, id), bytes]),
		),
		snapshotShared: (snapshotShared ?? []).map((group) => ({
			refs: group.snapshots.map((id) => snapshotRef(hostId, id)),
			bytes: group.bytes,
		})),
	};
}

/** A change to a host, which is done where the registry no longer has the host. */
const unlessGone = (change: Promise<unknown>): Promise<void> =>
	change.then(
		() => undefined,
		(error: unknown) => {
			if (!isKantelError(error, "not_found")) throw error;
		},
	);

export interface BackendHosts
	extends Pick<Required<SandboxBackend>, "capabilities" | "hostConnected" | "hostReached" | "joinedHosts"> {
	/** The scheduler's, but where a sandbox is placed (`createBackendMoves`, whose moves change it). */
	readonly scheduler: Omit<BackendScheduler, "placedOn">;
	readonly diskSync: Omit<BackendDiskSync, "fetch">;
}

export function createBackendHosts({ hosts }: { readonly hosts: HostsService }): BackendHosts {
	return {
		async capabilities(): Promise<BackendCapabilities> {
			// What the hosts are, not what they hold: no placements are read.
			const all = await hosts.list({ allocations: false });
			const views = all.filter((host) => host.state !== "revoked");
			const revokedHosts = all.filter((host) => host.state === "revoked").map((host) => host.id);
			const types = new Set<SandboxTier>();
			const sizes = new Map<string, BackendSize>();
			const backendHosts: BackendHost[] = [];
			for (const host of views) {
				for (const tier of host.tiers) types.add(tier);
				const own: BackendSize[] = [];
				for (const size of host.sizes ?? []) {
					if (!SIZE_NAMES.has(size.name)) continue;
					const named = {
						name: size.name as BackendSize["name"],
						vcpus: size.vcpus,
						memoryMb: size.memoryMiB,
						diskGb: size.diskGiB,
					};
					own.push(named);
					if (!sizes.has(size.name)) sizes.set(size.name, named);
				}
				backendHosts.push({
					id: host.id,
					name: host.name,
					...(host.version === undefined ? {} : { version: host.version }),
					...(host.latestVersion === undefined ? {} : { latestVersion: host.latestVersion }),
					...(host.updateAvailable === true ? { updateAvailable: true } : {}),
					...(host.updateFailed === undefined ? {} : { updateFailed: { ...host.updateFailed } }),
					...(host.os === undefined ? {} : { os: host.os }),
					...(host.arch === undefined ? {} : { arch: host.arch }),
					tiers: [...host.tiers],
					kvm: host.kvm,
					nestedVirtualisation: host.nestedVirtualisation,
					features: [...host.features],
					...(host.isolate === undefined
						? {}
						: {
								isolate: {
									javascript: host.isolate.javascript,
									python: host.isolate.python,
									memoryEnforced: host.isolate.memoryEnforced,
								},
							}),
					...(host.cpuFingerprint === undefined ? {} : { cpuFingerprint: host.cpuFingerprint }),
					...(host.runtimeFingerprints === undefined ? {} : { runtimeFingerprints: [...host.runtimeFingerprints] }),
					...(host.vmsConfined === undefined ? {} : { vmsConfined: host.vmsConfined }),
					capacity: { ...host.capacity },
					...(host.freeDiskGb === undefined ? {} : { freeDiskGb: host.freeDiskGb }),
					...(host.diskUsage === undefined ? {} : { diskUsage: diskByRef(host.id, host.diskUsage) }),
					// What it admits against is the scheduler's (`freeMemoryOn`), not the API's.
					...(host.memory === undefined ? {} : { memory: withoutAdmission(host.memory) }),
					...(host.mesh === undefined
						? {}
						: { mesh: { address: host.mesh.address, peers: host.mesh.peers.map((peer) => ({ ...peer })) } }),
					sizes: own,
					...(host.disk === undefined ? {} : { disk: { minGb: host.disk.minGiB, maxGb: host.disk.maxGiB } }),
					labels: { ...host.labels },
					connected: host.state === "online" || host.state === "draining",
					...(host.lastSeenAt === undefined ? {} : { lastSeenAt: host.lastSeenAt }),
					...(host.drainedAt === undefined ? {} : { drainedAt: host.drainedAt }),
					...(host.accountId === undefined ? {} : { accountId: host.accountId }),
					...(host.poolId === undefined ? {} : { poolId: host.poolId }),
					...(host.meshAddress === undefined ? {} : { meshAddress: host.meshAddress }),
				});
			}
			return { types: [...types], sizes: [...sizes.values()], hosts: backendHosts, revokedHosts };
		},
		scheduler: {
			fence: (hostId, sandboxIds, seenAt) => hosts.sandboxes.fence(hostId, sandboxIds, seenAt),
			sandboxesOn: (hostId) => hosts.sandboxes.placedOnHost(hostId),
			async fencedOn(sandboxId) {
				const placement = await hosts.sandboxes.placement(sandboxId);
				// A late copy of a deleted sandbox, fenced only to be deleted (`orphan`), is no loss's fence.
				if (placement?.fenced === undefined || placement.orphan === true) return undefined;
				return {
					sandboxId,
					hostId: placement.hostId,
					...(placement.attempt === undefined ? {} : { attempt: placement.attempt }),
				};
			},
			holds: async (hostId) => hosts.holds(hostId),
			placedIdsOn: (hostId) => hosts.sandboxes.placedIdsOn(hostId),
		},
		async hostConnected(hostId) {
			if (hosts.hub.connected(hostId)) return true;
			// Not connected, or not one of these hosts at all (a routed backend's other side): only a host there is to read
			// says which.
			return (await hosts.get(hostId, { allocations: false }).then(
				() => true,
				() => false,
			))
				? false
				: undefined;
		},
		hostReached: (hostId) => hosts.hub.reached(hostId),
		joinedHosts: {
			update: (hostId, change) => unlessGone(hosts.update(hostId, change)),
			revoke: (hostId) => unlessGone(hosts.revoke(hostId)),
			updateAgent: async (hostId) => hosts.updateAgent(hostId),
			checkUpdates: async () => hosts.checkForUpdates(),
		},
		diskSync: {
			async poolChanged(poolId) {
				await hosts.poolChanged(poolId);
			},
			async grantKeysChanged() {
				await hosts.grantKeysChanged();
			},
		},
	};
}
