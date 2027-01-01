/**
 * Sticky disks, and hosts of a pool fetching what each other's disks hold.
 */

/** A sticky disk to attach at a create: a copy of the newest version its host holds, or a new disk of `sizeGiB`. */
export interface BackendStickyDisk {
	readonly diskId: string;
	readonly path: string;
	readonly sizeGiB: number;
	/**
	 * The disk's head, where it has one: a host holding it is preferred, and attaches it; another attaches its newest
	 * version (or a new disk) and, where it syncs, fetches the head in the background for the next sandbox.
	 */
	readonly version?: string;
}

/** A sandbox's sticky disk, as the backend answers it. */
export interface BackendStickyDiskStatus {
	readonly diskId: string;
	readonly path: string;
	/** The version its copy came from; absent for a new disk. */
	readonly version?: string;
	readonly state: "mounted" | "failed";
	readonly reason?: string;
}

/** A committed sticky disk version, where it is. */
export interface CommittedStickyDisk {
	readonly hostId: string;
	readonly sizeBytes: number;
	readonly allocatedBytes: number;
	/** Its block map's digest, when its host made the map in time (a later holdings report may give it). */
	readonly mapDigest?: string;
}

/** What a connected host last reported holding of sticky disks (`SandboxBackend.stickyHoldings`). */
export interface BackendStickyHoldings {
	readonly hostId: string;
	/** When the report arrived: the host measured it a moment before, so a version committed since may be missing. */
	readonly reportedAt: number;
	/**
	 * The versions it holds of each disk; a disk it holds none of isn't listed. Absent: it doesn't say (a host without
	 * sticky disks, or from before them), which isn't holding none.
	 */
	readonly disks?: readonly {
		readonly diskId: string;
		readonly versions: readonly string[];
		/** The block map digests of the versions it has made maps of, by version. */
		readonly mapDigests?: Readonly<Record<string, string>>;
	}[];
}

/** A fetch of a disk store object's version (`BackendDiskSync.fetch`): what `disk.locate` would answer the host. */
export interface BackendDiskFetch {
	readonly kind: string;
	readonly objectId: string;
	readonly version: string;
	readonly mapDigest?: string;
	readonly holders: readonly { readonly hostId: string; readonly address: string }[];
	readonly grant?: string;
}

/** Hosts of a pool fetching what each other's disks hold. */
export interface BackendDiskSync {
	/**
	 * Has a host fetch a version of a disk store object from the hosts that hold it (`disk.fetch`), with where it is and a
	 * grant naming the host; resolves once the fetch has started. `not_supported` for a host that doesn't fetch from its
	 * peers.
	 */
	fetch(hostId: string, fetch: BackendDiskFetch): Promise<void>;
	/**
	 * A pool's sync was set, on or off (changed, or set again by a call that retries one whose telling failed). The hosts
	 * in it that run the pool's mesh are brought into it or taken out (`ComputeService.poolSync` says which pools have
	 * sync on).
	 */
	poolChanged(poolId: string, change: { readonly sync: boolean }): Promise<void>;
	/**
	 * The control plane's grant keys changed (`ComputeService.grantKeys`): a rotation, or a key that couldn't be opened
	 * replaced. Connected hosts are sent them.
	 */
	grantKeysChanged(): Promise<void>;
}
