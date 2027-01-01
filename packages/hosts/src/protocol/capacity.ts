/**
 * What a host reports with each heartbeat: what it has free, holds and is fetching, and its memory and disk.
 */
import type { HostFetchProgress, HostObjectHolding, HostObjectKind, HostStickyHolding } from "./disks.ts";
import type { HostMeshHealth } from "./mesh.ts";

/** What is free on a host now. */
export interface HostCapacity {
	readonly freeMemoryMiB: number;
	readonly freeDiskGiB: number;
	readonly running: number;
	readonly stopped: number;
	readonly load1: number;
	/**
	 * The template builds (their snapshot IDs) the host has admitted and not yet ended, whose machines' memory and disk
	 * `freeMemoryMiB` and `freeDiskGiB` already leave out. Absent from a host from before it named them.
	 */
	readonly builds?: readonly string[];
	/** What takes the space on its disk, measured every few minutes. Absent until it first is, and from an older host. */
	readonly disk?: HostDiskUsage;
	/** Its memory: what sandboxes were given, use and may soon use, and what the machine has left. Absent from an older host. */
	readonly memory?: HostMemoryReport;
	/**
	 * The sticky disk versions it holds (`HOST_FEATURES.stickyDisks`), [] for none. Absent from a host without them, and
	 * from a report whose inventory the host couldn't read in full: no evidence, so nothing is forgotten on it.
	 */
	readonly stickyDisks?: readonly HostStickyHolding[];
	/**
	 * The disk store objects of other kinds it holds (`HOST_FEATURES.rootfsSync`, `templateSync`, `snapshotSync`), by
	 * kind: a kind's list is every object of that kind it holds, [] for none. A kind left out says nothing of it (a host
	 * without it, or one whose inventory couldn't be read in full), so nothing of that kind is forgotten on it.
	 */
	readonly holdings?: { readonly [kind in HostObjectKind]?: readonly HostObjectHolding[] };
	/**
	 * The disk store versions it is fetching from its peers (`HOST_FEATURES.diskSync`), of any kind: those under way or
	 * waiting their turn, and those that failed and are left to go on. [] for none. Absent from a host that doesn't fetch,
	 * and from one from before it said: nothing is let go on it. A version is listed here or as held, never both.
	 */
	readonly fetches?: readonly HostFetchProgress[];
	/**
	 * How it reaches its mesh peers (`HOST_FEATURES.mesh`), while its mesh device is up: the host's page shows it
	 * (`Host.mesh`). Absent from a host without the feature, or whose mesh is down (its pool's sync off).
	 */
	readonly mesh?: HostMeshHealth;
	/**
	 * How the last kantel-host update asked of it failed, until another begins: checking one can take longer than
	 * `host.update` is waited for. Absent when none has failed since kantel-host started, and from an older host.
	 */
	readonly updateFailed?: HostUpdateFailure;
}

/** A kantel-host update that didn't happen: the version asked for, why, and when (Unix ms, by the host's clock). */
export interface HostUpdateFailure {
	readonly version: string;
	readonly reason: string;
	readonly at: number;
}

/**
 * How a host admits sandboxes' memory: by what they were given (`reserved`, against `maxRatio` times its capacity), or,
 * with memory over-commit on (experimental), by what they use (`used`).
 */
export type HostMemoryMode = "reserved" | "used";

/** How short of memory a host is: `tight` reclaims page cache, `refusing` refuses creates, `critical` ends processes. */
export type HostMemoryState = "ok" | "tight" | "refusing" | "critical";

/**
 * A host's memory, in MiB (apps/host/internal/memplan). `committedMiB` counts each microVM as its recent peak plus
 * headroom, at most its size; `reservedMiB` as its size.
 */
export interface HostMemoryReport {
	readonly mode: HostMemoryMode;
	/** The machine's memory (or kantel-host's control group's limit), what is kept for the host, and the rest. */
	readonly totalMiB: number;
	readonly reserveMiB: number;
	readonly capacityMiB: number;
	readonly reservedMiB: number;
	readonly committedMiB: number;
	/** What the microVMs' guests use, and what their processes hold of the host's memory (page cache too). */
	readonly guestUsedMiB: number;
	readonly residentMiB: number;
	readonly availableMiB: number;
	readonly swapUsedMiB: number;
	/** Memory pressure (PSI avg10), in percent. */
	readonly pressureSome: number;
	readonly pressureFull: number;
	readonly maxRatio: number;
	readonly state: HostMemoryState;
	/** When the machine's figures were read (epoch milliseconds); absent before they first were. */
	readonly measuredAt?: number;
	/**
	 * With `mode` `used`: what it admits against. `freeMemoryMiB` is then the largest single microVM it would admit, which
	 * isn't additive, so what is placed on it before its next report is counted against this (`freeMemoryOn`). Absent
	 * from a host that predates it.
	 */
	readonly admission?: HostMemoryAdmission;
}

/**
 * What a host admitting by use has left, in its admission units (apps/host/internal/memplan): `reservableMiB` of sizes
 * before its cap, and `committableMiB` of committed memory. A new microVM of size S costs S of the first and
 * min(S, startMiB + headroom(S)) of the second, headroom(S) = min(S, max(headroomMiB, S × headroomPercent / 100)); a
 * template build costs S of both.
 */
export interface HostMemoryAdmission {
	readonly reservableMiB: number;
	readonly committableMiB: number;
	readonly startMiB: number;
	readonly headroomMiB: number;
	readonly headroomPercent: number;
}

/**
 * What takes the space on the filesystem holding a host's files, in bytes, counting only files on that filesystem. Each
 * file counts once, in the first of these it is in: bundle images, base images, templates, sandboxes, snapshots (memory
 * a stop's snapshot shares with its sandbox counts for the sandbox). Which snapshots are saved isn't the host's to say:
 * the compute plane splits `snapshotsBytes` by its own records. `otherBytes` is the rest of the used space: the
 * operating system, logs, other programs.
 */
export interface HostDiskUsage {
	readonly totalBytes: number;
	readonly usedBytes: number;
	readonly snapshotsBytes: number;
	/**
	 * `snapshotsBytes` by snapshot, the same files: each one's that no other holds, by its ID, and those several hold, by
	 * their holders (`HostSharedBytes`). The compute plane counts each group once.
	 */
	readonly snapshotOwnBytes?: { readonly [snapshotId: string]: number };
	readonly snapshotShared?: readonly { readonly snapshots: readonly string[]; readonly bytes: number }[];
	readonly sandboxesBytes: number;
	readonly imagesBytes: number;
	readonly templatesBytes: number;
	readonly bundlesBytes: number;
	readonly otherBytes: number;
	/** When it was measured (epoch milliseconds). */
	readonly measuredAt: number;
}
