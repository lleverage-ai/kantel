// What the deployment offers beyond the core.

import { KantelApiError } from "@kantel/api/sdk";
import type { Context } from "./shared.ts";

/**
 * Whether the deployment has a feature on, by a read of it: it answers `not_supported` when it hasn't. Any other answer
 * (a key that can't read it, an index the gateway can't) leaves the feature on, and its page says so.
 */
async function answers(
	read: () => Promise<unknown>,
	/** The feature is newer than the gateways without `features`: one from before it answers 404. */
	{ or404 = false }: { readonly or404?: boolean } = {},
): Promise<boolean> {
	try {
		await read();
		return true;
	} catch (caught) {
		if (!(caught instanceof KantelApiError)) return true;
		return caught.code !== "not_supported" && !(or404 && caught.status === 404);
	}
}

/**
 * Read from `/v1/whoami` (`caller.features`) when present, with parallel probes kept as fallback for older gateways that
 * predate `features`.
 */
export async function readFeatures({ api, caller }: Context) {
	const features = caller.features;
	const [ownHosts, mounts, stickyDisks, templates, images] = await Promise.all([
		// Whether the deployment lets accounts add hosts of their own; a super-admin manages its own instead.
		caller.superAdmin ? false : (features?.accountHosts ?? answers(() => api.listAccountHosts({}))),
		features?.mounts ?? answers(() => api.listBundles({}), { or404: true }),
		features?.stickyDisks ?? answers(() => api.listStickyDisks({}), { or404: true }),
		features?.templates ?? answers(() => api.listTemplates({})),
		// Image patching (KANTEL_IMAGE_PATCHING), so Admin > Images has something to show.
		caller.superAdmin ? (features?.images ?? answers(() => api.listBaseImages())) : false,
	]);
	return { ownHosts, mounts, stickyDisks, templates, images };
}
