// Read-only mounts (experimental): bundles and bucket sources. Both are made with the API; the console lists and
// deletes them. A digest names a bundle only within its account, so a bundle's delete names the account too.

import type { BucketSource as ApiBucketSource, Bundle as ApiBundle } from "@kantel/api/sdk";
import type { ComputeSource } from "@kantel/ui";
import type { Context } from "./shared.ts";

type UiMounts = NonNullable<ComputeSource["mounts"]>;
type UiBundle = Awaited<ReturnType<UiMounts["bundles"]>>[number];
type UiBucketSource = Awaited<ReturnType<UiMounts["bucketSources"]>>[number];

const bundleOf = (bundle: ApiBundle): UiBundle => ({
	digest: bundle.digest,
	accountId: bundle.accountId,
	sizeBytes: bundle.sizeBytes,
	mountedBy: bundle.mountedBy,
	createdAt: bundle.createdAt,
});

const bucketSourceOf = (source: ApiBucketSource): UiBucketSource => ({
	id: source.id,
	accountId: source.accountId,
	name: source.name,
	provider: source.provider,
	bucket: source.bucket,
	...(source.endpoint === undefined ? {} : { endpoint: source.endpoint }),
	...(source.region === undefined ? {} : { region: source.region }),
	// Whether it has credentials, never what they are: the API never answers them.
	hasCredentials: source.hasCredentials,
	mountedBy: source.mountedBy,
	createdAt: source.createdAt,
});

export function mountsSource(context: Context): UiMounts {
	const { api } = context;
	return {
		bundles: async (accountId) => (await api.listBundles({ account: accountId })).items.map(bundleOf),
		removeBundle: (accountId, digest) => api.deleteBundle(digest, { account: accountId }),
		bucketSources: async (accountId) =>
			(await api.listBucketSources({ account: accountId })).items.map((source) => {
				context.bucketSources.set(source.id, { name: source.name, bucket: source.bucket });
				return bucketSourceOf(source);
			}),
		removeBucketSource: async (id) => {
			await api.deleteBucketSource(id);
			context.bucketSources.delete(id);
		},
	};
}
