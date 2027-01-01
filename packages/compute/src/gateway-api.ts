/**
 * The compute API as a gateway serves it. Both gateways (`apps/selfhosted`, `apps/cloudflare`) make it here: what their
 * deployment's settings say goes on alike, and each says what of the rest it gives, so an option the API gains can't be
 * missing from one of them unnoticed.
 */

import { type ComputeApi, type ComputeApiOptions, createComputeApi } from "./http.ts";
import { type BaseImages, baseImageIndexReader } from "./templates/base-status.ts";
import { createRequestTimingLogger } from "./timing.ts";

/** What a deployment's own settings say of the compute API. */
export interface DeploymentSettings
	extends Pick<
		ComputeApiOptions,
		| "templates"
		| "stickyDisks"
		| "snapshotExpiry"
		| "requireConfinedVms"
		| "hostLostAfterMs"
		| "secretsKey"
		| "otherSecretsKeys"
		| "sealStoredSecrets"
	> {
	/** GitHub Actions runners (KANTEL_GITHUB_RUNNERS=experimental). Default off. */
	readonly githubRunners?: boolean;
	/** Image patching (KANTEL_IMAGE_PATCHING=experimental): where the base image index is read. Absent, off. */
	readonly imagePatching?: { readonly indexUrl: string };
}

/** What a gateway passes on as it was given it. */
export interface GatewaySettings
	extends DeploymentSettings,
		Pick<ComputeApiOptions, "sessionLive" | "deletePerson" | "invites" | "onRequest" | "now" | "fetch"> {}

/** Options no gateway gives: each has the one default everywhere. */
type Defaulted =
	| "basePath"
	| "deviceLoginUrl"
	| "limits"
	| "rates"
	| "snapshotExpiryDelayMs"
	| "startHoldMs"
	| "startPollMs";

/** Every other option, optional or not: `undefined` says one is left out. */
type EveryOption = { readonly [K in Exclude<keyof ComputeApiOptions, Defaulted>]: ComputeApiOptions[K] };

/** What differs between gateways, which each writes out in full. */
export type GatewayOwn = Omit<EveryOption, keyof GatewaySettings | "baseImages">;

/** The API, and the deployment's one cached read of the base image index (with image patching), for its hosts' welcome. */
export function createGatewayApi(
	settings: GatewaySettings,
	own: GatewayOwn,
): { readonly api: ComputeApi; readonly baseImages: BaseImages | undefined } {
	const { imagePatching, fetch, now } = settings;
	const baseImages =
		imagePatching === undefined ? undefined : baseImageIndexReader({ url: imagePatching.indexUrl, fetch, now });
	// Named one by one: a gateway's `settings` hold its own things too, and none of those is the API's.
	const given: EveryOption = {
		...own,
		baseImages,
		now,
		fetch,
		templates: settings.templates,
		githubRunners: settings.githubRunners ? { log: (message: string) => console.log(`kantel: ${message}`) } : undefined,
		stickyDisks: settings.stickyDisks,
		snapshotExpiry: settings.snapshotExpiry,
		requireConfinedVms: settings.requireConfinedVms,
		hostLostAfterMs: settings.hostLostAfterMs,
		secretsKey: settings.secretsKey,
		otherSecretsKeys: settings.otherSecretsKeys,
		sealStoredSecrets: settings.sealStoredSecrets,
		sessionLive: settings.sessionLive,
		deletePerson: settings.deletePerson,
		invites: settings.invites,
		onRequest: settings.onRequest ?? createRequestTimingLogger(),
	};
	return { api: createComputeApi(given), baseImages };
}
