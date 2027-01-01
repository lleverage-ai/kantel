/**
 * A sandbox's read-only mounts.
 */
import type { computeSchema } from "@kantel/api";

/**
 * A mount as the backend is given it. A bundle's bytes are fetched by digest (`ComputeService.bundleForHost`, or over
 * HTTP at `GET /v1/hosts/bundles/{digest}?sandboxId=` with the host's credential); a bucket source's settings and
 * opened credentials by ID (`ComputeService.bucketSourceForHost`, `bucket.fetch` over the host's link). Neither is
 * sent with the spec, so no credential rides a create.
 */
export interface BackendMount {
	readonly path: string;
	readonly source: computeSchema.MountSource;
}

/** A mount's status as the backend reports it, by path. */
export interface BackendMountStatus {
	readonly path: string;
	readonly status: computeSchema.MountStatus;
	readonly error?: string;
	/**
	 * The backend answered this one itself: its host can't do that kind of mount, so was never sent it and will never
	 * report it. Kept however the host's own statuses are ordered (`mountsAfter`).
	 */
	readonly unsent?: true;
}

/** A mount's status after `refreshMounts`, by path. */
export interface BackendMountRefresh {
	readonly path: string;
	readonly status: computeSchema.MountStatus;
	readonly error?: string;
	/** A bucket mount's: how many objects the listing it shows holds. */
	readonly objects?: number;
	/** A bucket mount's: when the listing it shows began (ms since the epoch). */
	readonly listedAt?: number;
}
