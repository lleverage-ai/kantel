/** What a deployment is set to, and an account's telemetry export and proxy. */
import type { computeSchema } from "@kantel/api";
import type { SealedValue } from "../secrets.ts";

/** An account's telemetry export; its ID is the account's. */
export type StoredTelemetry = computeSchema.TelemetryExport & {
	readonly id: string;
	/** In the clear, or empty when they are sealed. Read and written through `StoredSecrets.telemetry`; never answered. */
	readonly headers: { readonly [name: string]: string };
	/** The headers' JSON, sealed at `sealedAt("telemetry", id, "headers")`; their names are in `headerNames`. */
	readonly sealedHeaders?: SealedValue;
};

/** An account's proxy settings; its ID is the account's. */
export type StoredProxy = computeSchema.ProxySettings & {
	readonly id: string;
	/** The upstream's headers, as `StoredTelemetry.headers`. Through `StoredSecrets.upstream`; never answered. */
	readonly upstreamHeaders?: { readonly [name: string]: string };
	/** The same, sealed at `sealedAt("proxies", id, "upstreamHeaders")`; their names are in `upstream.headerNames`. */
	readonly sealedUpstreamHeaders?: SealedValue;
};

/**
 * A deployment-wide setting, by name: `publicUrl`, where hosts reach the control plane, ahead of the deployment's own,
 * as a super-admin changed it in the console; `bundleStore`, the mark the first gateway to keep a bundle left in its
 * bundle store, which any gateway's must hold for it to keep, serve or remove bundles' bytes (`BundleBlobStore.mark`);
 * `sealKeys`, the IDs of the secrets keys that may have sealed a stored value (`resealing.ts`); `snapshotCopies`, when a
 * gateway last began a pass over every saved snapshot's copies (`updatedAt`; `snapshot-copy-keeping.ts`);
 * `snapshotExpiry`, when one last began to expire automatic snapshots, and the `seq` it got to; `snapshotCleanup`, when
 * one last went over those left part way, before it may expire any (`snapshot-expiry.ts`); `egressPrune`, the `seq` the
 * pass over deleted sandboxes' egress got to, and when, or 0 and when the last one ended (`egress-reports.ts`).
 */
export interface StoredSetting {
	/**
	 * `grantKey`: the control plane's Ed25519 key for fetch grants (`grants.ts`), made by the first gateway that needs it
	 * and claimed (`insert`), so every gateway over one database signs with the same key. `value` is its public key, and
	 * `sealed` its private key, sealed with the deployment's secrets key. A rotation writes `next` in one conditional
	 * write (`update`); once `next.from` has passed it is the key that signs and the one before it is retired, whether or
	 * not a later write has moved them into `value` and `retired` yet (`../disk-holders.ts`).
	 */
	readonly id:
		| "publicUrl"
		| "bundleStore"
		| "grantKey"
		| "sealKeys"
		| "snapshotCopies"
		| "snapshotExpiry"
		| "snapshotCleanup"
		| "egressPrune";
	readonly value: string;
	/** A value kept sealed beside `value`: the grant key's private key. */
	readonly sealed?: SealedValue;
	/** When the grant key in `value` began signing (absent: `updatedAt`). Only `grantKey` has it. */
	readonly since?: number;
	/**
	 * The grant key a rotation published, which signs from `from` (milliseconds since the epoch): its public key and its
	 * private key, sealed as `sealed` is. Only `grantKey` has it.
	 */
	readonly next?: { readonly publicKey: string; readonly sealed: SealedValue; readonly from: number };
	/**
	 * The grant keys rotated out, by their public keys, each still accepted until `until` (milliseconds since the epoch)
	 * so grants signed with it just before stay good for their lifetime. Only `grantKey` has them.
	 */
	readonly retired?: readonly { readonly publicKey: string; readonly until: number }[];
	readonly updatedAt: number;
	readonly updatedBy: string;
}
