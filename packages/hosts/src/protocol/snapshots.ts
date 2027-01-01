/**
 * A host's snapshots, and the bytes they share.
 */
import type { HostCpuFingerprint, SandboxTier } from "./hosts.ts";

export interface HostSnapshot {
	readonly id: string;
	readonly sandboxId: string;
	readonly kind: "auto" | "saved";
	readonly name?: string;
	readonly createdAt: number;
	readonly sizeBytes: number;
	readonly memory: boolean;
	readonly tier: SandboxTier;
	/** The host images version its root file system is; absent when unknown (images not versioned). */
	readonly base?: string;
	/** What of `sizeBytes` is in files no other snapshot has (`HOST_FEATURES.snapshotSizes`). */
	readonly uniqueBytes?: number;
	/** On `snapshot.keep`'s answer: the groups of files it shares with other snapshots (`HostSharedBytes`). */
	readonly shared?: readonly HostSharedBytes[] | null;
	/**
	 * A microVM snapshot's host's CPU and its runtime fingerprint (`HostRuntime.runtime`; empty when it couldn't be told)
	 * when it was made: its memory restores only onto a host with both. Absent from an isolate's, or from a host from
	 * before they were kept.
	 */
	readonly cpu?: HostCpuFingerprint;
	readonly runtime?: string;
}

/**
 * The bytes of the files a set of a host's snapshots (`snapshots`, their IDs) all hold and no other does: files linked
 * into several (a kept copy and its source, say). On `snapshot.list`'s answer beside the snapshots
 * (`HOST_FEATURES.snapshotSizes`), one entry per set of holders. Kantel counts each once, for one holder.
 */
export interface HostSharedBytes {
	readonly snapshots: readonly string[];
	readonly bytes: number;
}

/**
 * `snapshot.keep`'s params (`HOST_FEATURES.snapshotKeep`): `snapshotId` made a saved snapshot of what `from` holds, which
 * stays as it was. Its memory comes along while `from` still has it; the answer's `memory` says.
 */
export interface HostSnapshotKeep {
	readonly snapshotId: string;
	readonly from: string;
	readonly name?: string;
}

/**
 * A saved snapshot's versions as a disk store object (`HOST_FEATURES.snapshotSync`): its disk, and its memory. The files
 * on its machine's drives are versions too, `sticky<k>` and `bundle<i>` (the host's `SnapshotStickyVersion` and
 * `SnapshotBundleVersion`), which hosts fetch from each other by themselves.
 */
export const SNAPSHOT_VERSIONS = { disk: "disk", memory: "memory" } as const;

/** `snapshot.read`'s params: the file's bytes are wanted only up to `maxBytes`, which a host from before it ignores. */
export interface HostSnapshotReadParams {
	readonly snapshotId: string;
	readonly path: string;
	readonly maxBytes: number;
}

/** `snapshot.read`'s answer: the file in base64, empty where `size` is past `maxBytes`. */
export interface HostSnapshotRead {
	readonly data: string;
	readonly size: number;
}
