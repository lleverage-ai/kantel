/** Hosts as the operator sees them, and the kantel-host version each should run: which it is, and moving one to it. */
import { KantelError } from "@kantel/contracts";
import { cpuFingerprintText, storedCapacity, storedFacts, withoutAdmission } from "./facts.ts";
import type { ReliableHub } from "./host-calls.ts";
import { kantelErrorFromHost, unanswered } from "./host-errors.ts";
import { runsMesh } from "./mesh.ts";
import { LIVE, type PlacementRecords } from "./placement-records.ts";
import {
	type HostDiskLimits,
	type HostDiskUsage,
	type HostIsolateRuntime,
	type HostMemoryReport,
	type HostMeshHealth,
	HostMethods,
	type HostSize,
	type HostUpdateFailure,
	type SandboxTier,
} from "./protocol.ts";
import {
	DEFAULT_HOST_UPDATE_URL,
	type HostReleases,
	needsUpdate,
	plainVersion,
	type ReleaseCheck,
} from "./releases.ts";
import type { HostRecord, HostStore, PlacementRecord } from "./store.ts";

/** A host as the operator sees it (the API contract's `Host`). */
export interface HostView {
	readonly id: string;
	readonly name: string;
	readonly state: "online" | "unreachable" | "draining" | "revoked";
	readonly version?: string;
	/** The version hosts should run: the operator's (`desiredVersion`), else Kantel's latest release, once read. */
	readonly latestVersion?: string;
	/** It runs an older version than `latestVersion` (any other, when the operator set it), so it can be updated. */
	readonly updateAvailable?: boolean;
	/** How its last update failed (`HostUpdateFailure`), as it last said. */
	readonly updateFailed?: HostUpdateFailure;
	readonly os?: string;
	readonly arch?: "x86_64" | "aarch64";
	readonly tiers: readonly SandboxTier[];
	/** The microVM sizes it offers. */
	readonly sizes: readonly HostSize[];
	/** The disk it gives a microVM off its sizes, where it says. */
	readonly disk?: HostDiskLimits;
	readonly kvm: boolean;
	readonly nestedVirtualisation: boolean;
	/** What it does beyond protocol 1 as first released (`HOST_FEATURES`). */
	readonly features: readonly string[];
	/** What its isolate runtime can do, as it last said (its hello's facts); absent until it has said. */
	readonly isolate?: HostIsolateRuntime;
	/** Its CPU fingerprint as text (`cpuFingerprintText`), from its facts; absent until it has said. */
	readonly cpuFingerprint?: string;
	/** Its microVM runtime fingerprints (`HostRuntime.runtime`), from its facts; absent until it has said. */
	readonly runtimeFingerprints?: readonly string[];
	/** Whether the VMs it starts are confined (`HostFacts.vmsConfined`), as it last said. */
	readonly vmsConfined?: boolean;
	readonly capacity: { readonly vcpus: number; readonly memoryMb: number; readonly diskGb: number };
	/**
	 * The disk it had free when it last reported (its hello or a heartbeat), what placement admits a create against;
	 * `capacity.diskGb` is the same, else what it had free when it started. Absent until it has reported.
	 */
	readonly freeDiskGb?: number;
	/** What takes the space on its disk, from its latest heartbeat that measured it (`HostDiskUsage`). */
	readonly diskUsage?: HostDiskUsage;
	/** Its memory, from its latest report. */
	readonly memory?: Omit<HostMemoryReport, "admission">;
	/**
	 * How it reaches its mesh peers, from its latest report, while it is connected: a report from before it dropped
	 * says nothing about now. Absent from a host without a mesh (its pool's sync off, or an older host agent).
	 */
	readonly mesh?: HostMeshHealth;
	readonly allocated: {
		readonly sandboxes: number;
		readonly vcpus: number;
		readonly memoryMb: number;
		readonly diskGb: number;
	};
	readonly labels: { readonly [key: string]: string };
	/** The account whose own host it is, which alone may use it; absent for a shared host. */
	readonly accountId?: string;
	/** The pool it is in (`HostRecord.poolId`); absent until the compute plane has said. */
	readonly poolId?: string;
	/**
	 * Its address in its pool's mesh (`HostRecord.mesh`): only for a host that runs the mesh, given in the pool it is in
	 * now. Whether the pool has sync on, so the address is up, is the compute plane's to say.
	 */
	readonly meshAddress?: string;
	readonly joinedAt: number;
	readonly lastSeenAt?: number;
	readonly drainedAt?: number;
}

/** How long a host has to fetch and check a new kantel-host before an update is given up on: 5 minutes. */
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;

export interface HostViewsOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "call" | "connected" | "expected" | "reached">;
	readonly hostOf: PlacementRecords["hostOf"];
	readonly desiredVersion?: string;
	readonly updateUrl?: string;
	readonly releases?: HostReleases;
	readonly log: (message: string) => void;
}

export interface HostViews {
	/** A host as the operator sees it, without reading its placements when `allocations` is false. */
	view(host: HostRecord, allocations?: boolean): Promise<HostView>;
	/** Each of `hosts` as `view` has it, their placements read in one statement. */
	viewAll(hosts: readonly HostRecord[], allocations: boolean): Promise<HostView[]>;
	/**
	 * Asks a connected host to update its kantel-host to `latestVersion`: it fetches the binary, checks it against the
	 * release's SHA256SUMS and restarts into it, its sandboxes running on. Answers once the binary is in place, with the
	 * version it is moving to; the host connects again on it a few seconds later. `conflict` when it's revoked or already
	 * on that version (or a newer one), `unavailable` when it isn't connected or no version is known, and `not_supported`
	 * when the host refuses.
	 */
	updateAgent(hostId: string): Promise<{ readonly version: string }>;
	/**
	 * Reads Kantel's latest kantel-host release again now (`HostReleases.check`), rather than on its hourly schedule, so
	 * hosts behind a release just published show as out of date at once: on every replica sharing the store. Done at most
	 * every `CHECK_GAP_MS`; within it, `checked` is false and nothing is read. `not_supported` when this control plane
	 * reads no release (the operator set the version, or KANTEL_HOST_RELEASES is `off`), `unavailable` when it can't be
	 * read.
	 */
	checkForUpdates(): Promise<ReleaseCheck>;
}

export function createHostViews(options: HostViewsOptions): HostViews {
	const { store, hub, hostOf, log } = options;

	// Read the latest release now, so the first list after a start has it rather than starting the read itself.
	options.releases?.known();

	/** The version hosts should run now, and whether the operator set it; undefined until a release is known. */
	const target = (latest: string | undefined): { readonly version: string; readonly pinned: boolean } | undefined =>
		options.desiredVersion !== undefined
			? { version: options.desiredVersion, pinned: true }
			: latest === undefined
				? undefined
				: { version: latest, pinned: false };

	const viewWith = (host: HostRecord, placements: readonly PlacementRecord[]): HostView => {
		const live = placements.filter((placement) => LIVE.has(placement.state));
		const facts = storedFacts(host.facts);
		const reported = storedCapacity(host.capacity);
		const arch =
			facts?.arch === "amd64" || facts?.arch === "x86_64"
				? "x86_64"
				: facts?.arch === "arm64" || facts?.arch === "aarch64"
					? "aarch64"
					: undefined;
		// One whose link dropped a moment ago is expected back, and calls wait for it: it isn't out of reach yet.
		const state = host.revoked
			? "revoked"
			: !hub.expected(host.id, host)
				? "unreachable"
				: host.draining
					? "draining"
					: "online";
		// What's kept: a list never waits on reading the release, which only starts here when it's stale.
		const versionView = (version: string | undefined) => {
			const wanted = target(options.releases?.known());
			if (wanted === undefined) return {};
			return {
				latestVersion: wanted.version,
				...(needsUpdate(version, wanted.version, wanted.pinned) ? { updateAvailable: true } : {}),
			};
		};
		return {
			id: host.id,
			name: host.name,
			state,
			...(facts === undefined ? {} : { version: facts.version, os: facts.os }),
			...versionView(facts?.version),
			...(arch === undefined ? {} : { arch }),
			tiers: facts?.tiers ?? [],
			sizes: facts?.sizes ?? [],
			...(facts?.disk === undefined ? {} : { disk: { ...facts.disk } }),
			kvm: facts?.kvm ?? false,
			nestedVirtualisation: facts?.nested ?? false,
			features: [...(facts?.features ?? [])],
			...(facts?.isolate === undefined ? {} : { isolate: { ...facts.isolate } }),
			...(facts?.cpu === undefined ? {} : { cpuFingerprint: cpuFingerprintText(facts.cpu) }),
			...(facts?.runtimes === undefined ? {} : { runtimeFingerprints: facts.runtimes.map((each) => each.runtime) }),
			...(facts?.vmsConfined === undefined ? {} : { vmsConfined: facts.vmsConfined }),
			// Disk is free space, which changes as the host runs: the latest heartbeat's, else the hello's.
			capacity: {
				vcpus: facts?.cpus ?? 0,
				memoryMb: facts?.memoryMiB ?? 0,
				diskGb: reported?.freeDiskGiB ?? facts?.diskGiB ?? 0,
			},
			...(reported === undefined ? {} : { freeDiskGb: reported.freeDiskGiB }),
			...(reported?.disk === undefined ? {} : { diskUsage: { ...reported.disk } }),
			...(reported?.updateFailed === undefined ? {} : { updateFailed: { ...reported.updateFailed } }),
			...(reported?.memory === undefined ? {} : { memory: withoutAdmission(reported.memory) }),
			...(reported?.mesh === undefined || !hub.connected(host.id) || state === "revoked"
				? {}
				: { mesh: { address: reported.mesh.address, peers: reported.mesh.peers.map((peer) => ({ ...peer })) } }),
			allocated: {
				sandboxes: placements.filter((placement) => placement.state !== "lost").length,
				vcpus: live.reduce((sum, placement) => sum + placement.vcpus, 0),
				memoryMb: live.reduce((sum, placement) => sum + placement.memoryMiB, 0),
				diskGb: placements.reduce((sum, placement) => sum + placement.diskGiB, 0),
			},
			labels: { ...facts?.labels, ...host.labels },
			...(host.accountId === undefined ? {} : { accountId: host.accountId }),
			...(host.poolId === undefined ? {} : { poolId: host.poolId }),
			...(runsMesh(host) && host.mesh !== undefined && host.mesh.poolId === host.poolId
				? { meshAddress: host.mesh.address }
				: {}),
			joinedAt: host.joinedAt,
			...(host.lastSeenAt === undefined ? {} : { lastSeenAt: host.lastSeenAt }),
			...(host.draining && host.drainedAt !== undefined ? { drainedAt: host.drainedAt } : {}),
		};
	};

	return {
		view: async (host, allocations = true) => viewWith(host, allocations ? await store.placementsOn(host.id) : []),
		async viewAll(hosts, allocations) {
			const placed = allocations ? await store.placementsOnHosts(hosts.map((host) => host.id)) : undefined;
			return hosts.map((host) => viewWith(host, placed?.get(host.id) ?? []));
		},
		async updateAgent(hostId) {
			const host = await hostOf(hostId);
			if (host.revoked) throw new KantelError("conflict", "The host is revoked");
			if (!(await hub.reached(hostId))) {
				throw new KantelError("unavailable", `${host.name} isn't connected: it can be updated once it's back`);
			}
			const wanted = target(await options.releases?.latest());
			if (wanted === undefined) {
				throw options.releases === undefined
					? new KantelError("not_supported", "This control plane names no kantel-host version for hosts to run")
					: new KantelError("unavailable", "Kantel couldn't read the latest kantel-host release. Try again later");
			}
			const version = storedFacts(host.facts)?.version;
			if (!needsUpdate(version, wanted.version, wanted.pinned)) {
				throw new KantelError("conflict", `${host.name} already runs kantel-host ${version ?? wanted.version}`);
			}
			const to = plainVersion(wanted.version);
			try {
				// The host answers once it has the binary in place: a download of tens of MB, so longer than a call's wait.
				await hub.call(
					hostId,
					HostMethods.hostUpdate,
					{ version: to, url: options.updateUrl ?? DEFAULT_HOST_UPDATE_URL },
					{ timeoutMs: UPDATE_TIMEOUT_MS },
				);
			} catch (error) {
				const converted = kantelErrorFromHost(error);
				// Sent and never answered (it timed out, or its link dropped): the host may still finish the download and
				// restart, so it's taken to be updating rather than refused, and the caller's record of it lapses if it doesn't.
				if (!unanswered(converted)) throw converted;
				log(`[hosts] ${host.name} (${hostId}) didn't answer its update to ${to}; it may still be updating`);
				return { version: to };
			}
			log(`[hosts] ${host.name} (${hostId}) is updating kantel-host from ${version ?? "unknown"} to ${to}`);
			return { version: to };
		},
		async checkForUpdates() {
			const check = options.releases?.check;
			// The operator's version is the one hosts run: the latest release isn't what they're compared with.
			if (check === undefined || options.desiredVersion !== undefined) {
				throw new KantelError("not_supported", "This control plane doesn't read Kantel's latest kantel-host release");
			}
			try {
				const found = await check.call(options.releases);
				if (found.checked) log(`[hosts] checked the latest kantel-host: ${found.latestVersion ?? "none"}`);
				return found;
			} catch (error) {
				throw new KantelError("unavailable", error instanceof Error ? error.message : String(error));
			}
		},
	};
}
