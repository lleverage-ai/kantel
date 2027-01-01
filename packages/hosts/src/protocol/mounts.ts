/**
 * A sandbox's read-only mounts: bundles, buckets and manifests.
 */

/**
 * A read-only mount, as a create (and every boot after it) carries it in `mounts`. Never a credential: a bucket's
 * settings and credentials are fetched with `bucket.fetch`, and a bundle's tar over HTTP, by the host that needs them.
 */
export type HostMount =
	| { readonly path: string; readonly kind: "bundle"; readonly digest: string }
	| {
			readonly path: string;
			readonly kind: "bucket";
			readonly bucketSourceId: string;
			readonly prefix: string;
			readonly refreshTtlSeconds?: number;
	  }
	| {
			readonly path: string;
			readonly kind: "manifest";
			readonly bucketSourceId: string;
			readonly manifestKey: string;
			readonly digest: string;
	  };

/** A mount's status as the host reports it, by path. */
export interface HostMountStatus {
	readonly path: string;
	readonly status: "pending" | "ready" | "failed";
	readonly error?: string;
	/** A bucket mount's: how many objects its listing holds. */
	readonly objects?: number;
	/** A bucket mount's: when the listing it shows began (ms). It has every object the bucket held then. */
	readonly listedAt?: number;
}

/** An event a host sends when a sandbox's mounts change status after its create answered: `HostSandbox.mounts`. */
export const HOST_EVENT_MOUNTS = "sandbox.mounts";

/**
 * `sandbox.mounts.refresh`'s params with `sync` (`HOST_FEATURES.mountsSync`): the host answers, with the sandbox's
 * `HostMountStatus`es, only once each bucket mount `path` names (every one without it) shows the sandbox a listing that
 * began after the call arrived; a listing that fails, or a guest that doesn't take it, is `unavailable`. A bundle at
 * `path` is `invalid`, a path with no mount `not_found`, and a sandbox that isn't running `conflict`.
 */
export interface HostMountsRefresh {
	readonly sandboxId: string;
	readonly path?: string;
	readonly sync: true;
}

/** The answer to a host's `bucket.fetch` `{ sandboxId, bucketSourceId }`: what reads the bucket, in host memory only. */
export interface HostBucketSource {
	readonly id: string;
	readonly provider: "s3" | "gcs";
	readonly bucket: string;
	readonly endpoint?: string;
	readonly region?: string;
	readonly credentials?:
		| {
				readonly accessKeyId: string;
				readonly secretAccessKey: string;
				readonly sessionToken?: string;
				readonly expiresAt?: number;
		  }
		| { readonly serviceAccountKey: string }
		| { readonly accessToken: string; readonly expiresAt: number };
}
