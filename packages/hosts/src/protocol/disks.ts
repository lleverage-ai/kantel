/**
 * Sticky disks, and the disk store's objects: what a host holds of them, and fetches from its peers.
 */
import type { HostCpuFingerprint } from "./hosts.ts";

/** A sticky disk to attach at a create: a copy of `version`, else of the host's newest, else a new disk of `sizeGiB`. */
export interface HostStickyDisk {
	readonly diskId: string;
	readonly path: string;
	readonly sizeGiB: number;
	readonly version?: string;
}

/** A sandbox's sticky disk, as its host answers it. */
export interface HostStickyDiskStatus {
	readonly diskId: string;
	readonly path: string;
	/** The version its copy came from; absent for a new disk. */
	readonly version?: string;
	readonly state: "mounted" | "failed";
	readonly reason?: string;
}

/** `sticky.commit`: makes the sandbox's copy of the disk `version`, on its host. */
export interface HostStickyCommitParams {
	readonly sandboxId: string;
	readonly diskId: string;
	readonly version: string;
}

export interface HostStickyCommitResult {
	readonly version: string;
	readonly sizeBytes: number;
	readonly allocatedBytes: number;
	/**
	 * The digest (`sha256:` and hex) of the version's block map (docs/design/disk-store.md, 2b): absent from a host from
	 * before maps, or when the map took too long to wait for (a capacity report gives it later).
	 */
	readonly mapDigest?: string;
}

/** The versions of one sticky disk a host holds. */
export interface HostStickyHolding {
	readonly diskId: string;
	readonly versions: readonly HostStickyVersionHolding[];
}

/** A version a host holds: the bytes it takes, when it was made there, and its block map's digest once it has one. */
export interface HostStickyVersionHolding {
	readonly version: string;
	readonly allocatedBytes: number;
	readonly at: number;
	readonly mapDigest?: string;
}

/**
 * The kinds of disk store object hosts report in `HostCapacity.holdings`: templates' root filesystems, template
 * snapshots, and saved snapshots.
 */
export const HOST_OBJECT_KINDS = ["rootfs", "template", "snapshot"] as const;
export type HostObjectKind = (typeof HOST_OBJECT_KINDS)[number];

/** The versions of one disk store object a host holds (`HostCapacity.holdings`). */
export interface HostObjectHolding {
	readonly objectId: string;
	readonly versions: readonly HostObjectVersionHolding[];
}

/**
 * One version a host holds: its block map's digest (it is listed only once it has one), the bytes it takes, and the pool
 * the host made it in (built it, or began fetching it), as `HostWelcome.poolId` said then: a copy made in one pool is
 * offered only there, wherever its host moves. `pool` is absent from a copy made before the host kept it, or while no
 * welcome had named a pool.
 */
export interface HostObjectVersionHolding {
	readonly version: string;
	readonly mapDigest: string;
	readonly allocatedBytes: number;
	readonly pool?: string;
	/**
	 * What a template snapshot's memory was made on (`HOST_FEATURES.templateSync`), as `HostTemplateBuildResult` says it:
	 * its CPU and its portable runtime. Only a host with the same CPU and that runtime among its own restores it.
	 */
	readonly cpu?: HostCpuFingerprint;
	readonly runtime?: string;
	/**
	 * A saved snapshot's version (`HOST_FEATURES.snapshotSync`) the host fetched from a peer, not one it saved: Kantel has
	 * it deleted at once when it knows no such snapshot, where a host's own waits out a save that may be under way.
	 */
	readonly copy?: boolean;
}

/**
 * One version a host is fetching (`HostCapacity.fetches`, `FetchProgress` in proto.go): waiting its turn behind the
 * host's other fetches, or being prepared for (a saved snapshot's disk, while its record is read and its root image got)
 * (`queued`), under way (`running`), or stopped by an error with its partial left to go on when it is asked for again
 * (`failed`); its blocks (every part's, for a kind with parts), 0 until its map has been read; how many of them are in
 * place; and the last error it met, while it is tried again or has failed.
 */
export interface HostFetchProgress {
	readonly kind: string;
	readonly objectId: string;
	readonly version: string;
	readonly state: "queued" | "running" | "failed";
	readonly blocks: number;
	readonly inPlace: number;
	/**
	 * The bytes of blocks it has read from its holders (`HOST_FEATURES.fetchBytes`), counted as they arrive, before their
	 * block is whole, and carried on by a fetch that goes on from a failed one. Absent from a host without the feature,
	 * and while it has read none.
	 */
	readonly bytes?: number;
	readonly error?: string;
}

/** Host to Kantel, `disk.locate`: a version of a disk store object the host wants (docs/design/disk-store.md, 2c). */
export interface HostDiskLocateParams {
	/**
	 * `sticky`, `rootfs` (`HOST_FEATURES.rootfsSync`), `template` (`HOST_FEATURES.templateSync`), for which only holders
	 * whose copy restores on the asking host's CPU and runtime are answered, `snapshot` (`HOST_FEATURES.snapshotSync`),
	 * or `sandbox` (`HOST_FEATURES.sandboxMove`), a move's export, for the move's target alone.
	 */
	readonly kind: string;
	readonly objectId: string;
	readonly version: string;
}

/**
 * The answer to `disk.locate`: the version's block map digest, once Kantel has it; the online hosts in the asker's pool
 * that hold it, at their mesh addresses (none, possibly); and, with any, a grant to fetch it from them.
 *
 * The grant is `<payload>.<signature>`: the payload is the JSON of `{ kind, objectId, version, accountId, from, to, exp, kid }`
 * (`from` the holders' host IDs, `to` the asker's, `exp` milliseconds since the epoch, 15 minutes on, `kid` the ID of
 * the key that signed it, one of `HostWelcome.grantKeys`) in base64url, and the signature Ed25519 over the payload's
 * ASCII text by that key (`HostWelcome.grantKey`, the one that signs now), in base64url.
 */
export interface HostDiskLocateResult {
	readonly mapDigest?: string;
	readonly holders: readonly { readonly hostId: string; readonly address: string }[];
	readonly grant?: string;
}

/**
 * Kantel to host, `disk.fetch` (`HOST_FEATURES.diskSync`): fetch a version from the hosts holding it, with what
 * `disk.locate` would answer the host (its grant naming the host as `to`). Answered `{}` once the fetch has started or
 * is queued; the host holds the version once a capacity report lists it. A fetch whose grant expires, or whose holders
 * refuse it, asks `disk.locate` again.
 */
export interface HostDiskFetchParams {
	readonly kind: string;
	readonly objectId: string;
	readonly version: string;
	readonly mapDigest?: string;
	readonly holders?: readonly { readonly hostId: string; readonly address: string }[];
	readonly grant?: string;
}
