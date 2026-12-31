// Hosts and their pools: the deployment's, for a super-admin, and an account's own.

import type { Host, HostEvacuation, Pool, PublicUrl } from "@kantel/api/sdk";
import type { HostsSource } from "@kantel/ui";
import { type Context, isCode, unlessRefused } from "./shared.ts";

type UiHost = Awaited<ReturnType<HostsSource["list"]>>[number];
type UiHostState = UiHost["state"];
type UiHostEvacuation = Awaited<ReturnType<NonNullable<HostsSource["evacuate"]>>>;
type UiHostEvacuationProgress = NonNullable<UiHost["evacuation"]>;
type UiPublicUrl = Awaited<ReturnType<NonNullable<HostsSource["publicUrl"]>["get"]>>;
export type UiPool = Awaited<ReturnType<NonNullable<HostsSource["pools"]>["list"]>>[number];

export const UI_HOST_STATES: Readonly<Record<Host["state"], UiHostState>> = {
	online: "online",
	draining: "draining",
	// The UI has no unreachable or revoked: neither takes sandboxes, so both show as offline.
	unreachable: "offline",
	revoked: "offline",
};

function hostOf(host: Host): UiHost {
	return {
		id: host.id,
		name: host.name,
		state: UI_HOST_STATES[host.state],
		// A host that hasn't reported its platform yet: the commonest stands in.
		arch: host.arch ?? "x86_64",
		os: host.os ?? "",
		version: host.version ?? "",
		// The control plane says which hosts are behind: a host on a newer build than the latest release isn't.
		...(host.updateAvailable === true && host.latestVersion !== undefined
			? { updateAvailable: host.latestVersion }
			: {}),
		...(host.updating === undefined
			? {}
			: { updating: { version: host.updating.version, since: host.updating.requestedAt } }),
		...(host.updateFailed === undefined ? {} : { updateFailed: host.updateFailed }),
		vcpus: host.capacity.vcpus,
		memoryGb: host.capacity.memoryMb / 1024,
		diskGb: host.capacity.diskGb,
		used: {
			vcpus: host.allocated.vcpus,
			memoryGb: host.allocated.memoryMb / 1024,
			diskGb: host.allocated.diskGb,
		},
		sandboxes: host.allocated.sandboxes,
		kvm: host.kvm,
		nestedVirtualisation: host.nestedVirtualisation,
		...(host.vmsConfined === undefined ? {} : { vmsConfined: host.vmsConfined }),
		...(host.refusesNewMicrovms === true ? { refusesNewMicrovms: true } : {}),
		labels: host.labels,
		// A host not seen since it joined.
		lastSeenAt: host.lastSeenAt ?? host.joinedAt,
		joinedAt: host.joinedAt,
		...(host.joinTokenId === undefined ? {} : { joinTokenId: host.joinTokenId }),
		...(host.diskUsage === undefined
			? {}
			: {
					disk: {
						totalBytes: host.diskUsage.totalBytes,
						usedBytes: host.diskUsage.usedBytes,
						savedSnapshots: host.diskUsage.savedSnapshotsBytes,
						automaticSnapshots: host.diskUsage.automaticSnapshotsBytes,
						sandboxes: host.diskUsage.sandboxesBytes,
						images: host.diskUsage.imagesBytes,
						templates: host.diskUsage.templatesBytes,
						bundles: host.diskUsage.bundlesBytes,
						other: host.diskUsage.otherBytes,
						measuredAt: host.diskUsage.measuredAt,
					},
				}),
		...(host.memory === undefined
			? {}
			: {
					memory: {
						mode: host.memory.mode,
						state: host.memory.state,
						totalMiB: host.memory.totalMiB,
						reserveMiB: host.memory.reserveMiB,
						capacityMiB: host.memory.capacityMiB,
						reservedMiB: host.memory.reservedMiB,
						committedMiB: host.memory.committedMiB,
						guestUsedMiB: host.memory.guestUsedMiB,
						residentMiB: host.memory.residentMiB,
						availableMiB: host.memory.availableMiB,
						swapUsedMiB: host.memory.swapUsedMiB,
						pressureSome: host.memory.pressureSome,
						pressureFull: host.memory.pressureFull,
						maxRatio: host.memory.maxRatio,
					},
				}),
		...(host.savedSnapshotBytesLimit === undefined ? {} : { savedSnapshotLimitBytes: host.savedSnapshotBytesLimit }),
		...(host.poolId === undefined ? {} : { poolId: host.poolId }),
		...(host.accountId === undefined ? {} : { accountId: host.accountId }),
		...(host.evacuation === undefined ? {} : { evacuation: evacuationProgressOf(host.evacuation) }),
		...(host.mesh === undefined
			? {}
			: {
					mesh: {
						address: host.mesh.address,
						peers: host.mesh.peers.map((peer) => ({
							hostId: peer.hostId,
							path: peer.path,
							...(peer.endpoint === undefined ? {} : { endpoint: peer.endpoint }),
							...(peer.lastHandshake === undefined ? {} : { lastHandshake: peer.lastHandshake }),
							...(peer.rttMs === undefined ? {} : { rttMs: peer.rttMs }),
						})),
					},
				}),
	};
}

/** An evacuation's counts and state, as a host's summary and the evacuation itself both have them. */
function evacuationProgressOf(evacuation: Omit<HostEvacuation, "hostId" | "sandboxes">): UiHostEvacuationProgress {
	return {
		state: evacuation.state,
		...(evacuation.reason === undefined ? {} : { reason: evacuation.reason }),
		startedAt: evacuation.startedAt,
		...(evacuation.endedAt === undefined ? {} : { endedAt: evacuation.endedAt }),
		moved: evacuation.moved,
		remaining: evacuation.remaining,
		skipped: evacuation.skipped,
		failed: evacuation.failed,
	};
}

function evacuationOf(evacuation: HostEvacuation): UiHostEvacuation {
	return {
		...evacuationProgressOf(evacuation),
		sandboxes: evacuation.sandboxes.map((item) => ({
			id: item.sandboxId,
			...(item.name === undefined ? {} : { name: item.name }),
			kind: item.type,
			state: item.state,
			...(item.phase === undefined ? {} : { phase: item.phase }),
			...(item.hostId === undefined ? {} : { hostId: item.hostId }),
			...(item.keptMemory === undefined ? {} : { keptMemory: item.keptMemory }),
			...(item.reason === undefined ? {} : { reason: item.reason }),
		})),
	};
}

/** A host's last evacuation, read with `read`: undefined when it has had none. */
async function lastEvacuation(read: () => Promise<HostEvacuation>): Promise<UiHostEvacuation | undefined> {
	try {
		return evacuationOf(await read());
	} catch (error) {
		if (isCode(error, "not_found")) return undefined;
		throw error;
	}
}

export function poolOf(pool: Pool): UiPool {
	return { id: pool.id, name: pool.name, default: pool.default, hosts: pool.hosts, createdAt: pool.createdAt };
}

/**
 * A read of an account's own hosts or pools: `[]`, without asking, where the gateway says it has account hosts off, and
 * where it refuses the read, as one from before it said does with them off.
 */
const ofAccountHosts = async <T>({ caller }: Context, read: () => Promise<readonly T[]>): Promise<readonly T[]> =>
	caller.features?.accountHosts === false ? [] : unlessRefused(read, []);

/**
 * The hosts the caller may see, for an account's sandboxes: a super-admin every host, anyone else the account's own,
 * and none where the deployment has no account hosts or they may not see them.
 */
export const visibleHosts = (context: Context, accountId: string): Promise<readonly Host[]> => {
	const { api, caller } = context;
	return caller.superAdmin
		? unlessRefused(async () => (await api.listHosts()).items, [])
		: ofAccountHosts(context, async () => (await api.listAccountHosts({ account: accountId })).items);
};

/**
 * The account's pools, for a pool picker: none where the deployment has account hosts off (`not_supported`)
 * or the caller may not read them (`forbidden`), so there is no picker, as with one pool.
 */
export const accountPools = (context: Context, accountId: string): Promise<readonly UiPool[]> =>
	ofAccountHosts(context, async () => (await context.api.listAccountPools({ account: accountId })).items.map(poolOf));

export function hostsSource({ api }: Context): HostsSource {
	return {
		// Removing a host revokes it; the API still lists revoked hosts, the UI doesn't.
		list: async () => (await api.listHosts()).items.filter((host) => host.state !== "revoked").map(hostOf),
		join: async (input) => {
			const made = await api.createHostJoinToken({
				...(input.name === undefined || input.name === "" ? {} : { name: input.name }),
				...(input.labels === undefined ? {} : { labels: input.labels }),
				...(input.pool === undefined ? {} : { pool: input.pool }),
			});
			return { id: made.id, token: made.token, expiresAt: made.expiresAt, command: made.command };
		},
		drain: async (id) => hostOf(await api.updateHost(id, { draining: true })),
		undrain: async (id) => hostOf(await api.updateHost(id, { draining: false })),
		remove: async (id) => {
			await api.revokeHost(id);
		},
		update: async (id) => hostOf(await api.updateHostAgent(id)),
		setSnapshotLimit: async (id, bytes) => hostOf(await api.updateHost(id, { savedSnapshotBytesLimit: bytes })),
		checkForUpdates: () => api.checkHostUpdates(),
		// The deployment's pools, which its shared hosts are in.
		pools: {
			list: async () => (await api.listPools()).items.map(poolOf),
			create: async (name) => poolOf(await api.createPool({ name })),
			rename: async (id, name) => poolOf(await api.updatePool(id, { name })),
			makeDefault: async (id) => poolOf(await api.updatePool(id, { default: true })),
			remove: (id) => api.deletePool(id),
		},
		move: async (id, poolId) => hostOf(await api.updateHost(id, { pool: poolId })),
		evacuate: async (id) => evacuationOf(await api.startHostEvacuation(id)),
		evacuation: (id) => lastEvacuation(() => api.getHostEvacuation(id)),
		publicUrl: {
			get: async () => publicUrlOf(await api.getPublicUrl()),
			set: async (url) => publicUrlOf(await api.setPublicUrl({ publicUrl: url })),
		},
	};
}

function publicUrlOf(made: PublicUrl): UiPublicUrl {
	return {
		publicUrl: made.publicUrl,
		setHere: made.source === "console",
		deploymentUrl: made.deploymentUrl,
		loopback: made.loopback,
	};
}

/** An account's own hosts (`/v1/hosts`, experimental): the same page, scoped to the account. */
export function ownHostsSource({ api }: Context, accountId: string): HostsSource {
	return {
		list: async () =>
			(await api.listAccountHosts({ account: accountId })).items.filter((host) => host.state !== "revoked").map(hostOf),
		join: async (input) => {
			const made = await api.createAccountJoinToken({
				account: accountId,
				...(input.name === undefined || input.name === "" ? {} : { name: input.name }),
				...(input.labels === undefined ? {} : { labels: input.labels }),
				...(input.pool === undefined ? {} : { pool: input.pool }),
			});
			return { id: made.id, token: made.token, expiresAt: made.expiresAt, command: made.command };
		},
		drain: async (id) => hostOf(await api.updateAccountHost(id, { draining: true })),
		undrain: async (id) => hostOf(await api.updateAccountHost(id, { draining: false })),
		remove: async (id) => {
			await api.removeAccountHost(id);
		},
		update: async (id) => hostOf(await api.updateAccountHostAgent(id)),
		setSnapshotLimit: async (id, bytes) => hostOf(await api.updateAccountHost(id, { savedSnapshotBytesLimit: bytes })),
		// The account's pools, which its own hosts are in. A pool is changed by its ID, which names it in any account.
		pools: {
			list: async () => (await api.listAccountPools({ account: accountId })).items.map(poolOf),
			create: async (name) => poolOf(await api.createAccountPool({ account: accountId, name })),
			rename: async (id, name) => poolOf(await api.updateAccountPool(id, { name })),
			makeDefault: async (id) => poolOf(await api.updateAccountPool(id, { default: true })),
			remove: (id) => api.deleteAccountPool(id),
		},
		move: async (id, poolId) => hostOf(await api.updateAccountHost(id, { pool: poolId })),
		evacuate: async (id) => evacuationOf(await api.startAccountHostEvacuation(id)),
		evacuation: (id) => lastEvacuation(() => api.getAccountHostEvacuation(id)),
	};
}
