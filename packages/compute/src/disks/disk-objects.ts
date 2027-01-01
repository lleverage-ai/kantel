/**
 * The disk store's objects as hosts name them: the shape of each kind's IDs, its versions, and a map digest's. Constants
 * and checks only.
 */

/** The one version of a template's root filesystem. */
export const ROOTFS_VERSION = "1";

/** A root filesystem's key: 64 hex digits, as a host names `images/templates/<key>.ext4`. */
export const ROOTFS_KEY = /^[0-9a-f]{64}$/;

/** The one version of a template snapshot. */
export const TEMPLATE_VERSION = "1";

/** A template snapshot's ID (`templateSnapshotId`). */
export const TEMPLATE_SNAPSHOT_ID = /^tsn_[0-9a-f]{24}(?:_\d+)?(?:_a\d+)?$/;

/** A saved snapshot's versions (the host's `SnapshotDiskVersion` and `SnapshotMemoryVersion`): its disk, and its memory. */
export const SNAPSHOT_VERSIONS: readonly string[] = ["disk", "memory"];

/**
 * A saved snapshot's drive versions (the host's `SnapshotBundleVersion` and `SnapshotStickyVersion`): the bundle image
 * on bundle drive `i` of its machine (`bundle<i>`), and its clone of the sticky disk on sticky drive `k` (`sticky<k>`).
 */
const SNAPSHOT_DRIVE_VERSION = /^(?:bundle|sticky)(?:0|[1-9][0-9]?)$/;

/** Whether `version` names one of a saved snapshot's versions: its disk, its memory, or the file on one of its drives. */
export function snapshotVersion(version: string): boolean {
	return SNAPSHOT_VERSIONS.includes(version) || SNAPSHOT_DRIVE_VERSION.test(version);
}

/** A snapshot's ID on its host, as a ref names it (`snap_` and 16 hex digits, and any the host's own `validID` takes). */
export const SNAPSHOT_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** A map digest: `sha256:` and 64 hex digits. */
export const MAP_DIGEST = /^sha256:[0-9a-f]{64}$/;

/** A version of an object, as one key. */
export const versionKey = (objectId: string, version: string) => `${objectId}/${version}`;
