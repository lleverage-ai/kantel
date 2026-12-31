// Sticky disks (experimental).

import type { Pool } from "./hosts.ts";

/** A sticky disk's name as the API takes it: lower-case letters, digits and hyphens, starting with a letter or digit. */
export const STICKY_DISK_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The largest size a sticky disk may have, in GB, as the API takes it. */
export const STICKY_DISK_MAX_GB = 2048;

/** A committed version of a sticky disk, on the host it was committed on. */
export interface StickyDiskVersion {
	readonly id: string;
	/** The host it was committed on. Other hosts in its pool may have fetched a copy since; the API doesn't list them. */
	readonly hostId: string;
	/** The host's name; absent where the viewer may not see the host (a shared one, for anyone but a super-admin). */
	readonly hostName?: string;
	readonly sizeBytes: number;
	/** What it took on the host it was committed on, the blocks it shares with other versions there included. */
	readonly allocatedBytes: number;
	readonly createdAt: number;
}

/**
 * A named, versioned disk that microVMs get a copy-on-write copy of, kept warm between them: a cache such as a pnpm
 * store or Docker's images. A commit makes a sandbox's copy its next version.
 */
export interface StickyDisk {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly description?: string;
	/** Each copy's size: what a sandbox can fill. */
	readonly sizeGb: number;
	/** The newest committed version's ID; absent until one is. */
	readonly head?: string;
	/** The newest 20, newest first. */
	readonly versions: readonly StickyDiskVersion[];
	/** The pool it belongs to; absent until it is made in one or first attached. */
	readonly poolId?: string;
	readonly createdAt: number;
}

/** A pool a sticky disk may be in: the account's own, or, for a super-admin, one of the deployment's shared pools. */
export interface StickyDiskPool extends Pool {
	readonly shared?: boolean;
}

export interface StickyDisksSource {
	/** The account's sticky disks, each with its versions. */
	list(accountId: string): Promise<readonly StickyDisk[]>;
	/** The pools a disk may be made in. None: a new disk joins the pool of the first sandbox it's attached to. */
	pools(accountId: string): Promise<readonly StickyDiskPool[]>;
	/** Refused (`conflict`) when the account has a disk of that name. */
	create(input: {
		readonly accountId: string;
		readonly name: string;
		readonly sizeGb: number;
		readonly description?: string;
		/** The pool's ID. Absent: the pool of the first sandbox it's attached to. */
		readonly poolId?: string;
	}): Promise<StickyDisk>;
	/** Deletes it and its versions on every host. Sandboxes with a copy keep it until they're deleted. */
	remove(id: string): Promise<void>;
}
