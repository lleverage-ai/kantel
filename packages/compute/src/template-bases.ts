/**
 * The base images templates follow or pin: what a spec's base resolves to now, whether it may be named, and how far
 * behind its channel a pinned one is. It needs the published channels' records, and keeps nothing.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { ComputeStore, StoredTemplateBase } from "./store.ts";
import { DEFAULT_TEMPLATE_BASE, type TemplateSpec, templateBaseId } from "./template-records.ts";

/** A base resolved for a build or a boot. */
export interface ResolvedBase {
	/** The image's name, as the spec names it: what the backend is given as `baseImage`. */
	readonly image: string;
	readonly channel?: string;
	/** Empty while the default channel has no published digest: each host's own sandbox image. */
	readonly digest: string;
	readonly pinned: boolean;
}

export const baseChannelView = (base: StoredTemplateBase): computeSchema.TemplateBaseChannel => ({
	image: base.image,
	channel: base.channel,
	digest: base.digest,
	publishedAt: base.publishedAt,
	history: base.history.map((release) => ({ ...release })),
});

export interface TemplateBases {
	/** What a spec's base is now. */
	resolveBase(spec: TemplateSpec): Promise<ResolvedBase>;
	/** Refuses (`invalid`) a base the deployment hasn't published. */
	checkBase(base: computeSchema.TemplateBase): Promise<void>;
	/** How far a pinned base is behind its channel. */
	behindOf(spec: TemplateSpec): Promise<computeSchema.TemplateBehind | undefined>;
}

export function createTemplateBases({ store }: { readonly store: Pick<ComputeStore, "templateBases"> }): TemplateBases {
	async function resolveBase(spec: TemplateSpec): Promise<ResolvedBase> {
		const base = spec.base ?? DEFAULT_TEMPLATE_BASE;
		if ("digest" in base) return { image: base.image, digest: base.digest, pinned: true };
		const channel = await store.templateBases.get(templateBaseId(base.image, base.channel));
		return { image: base.image, channel: base.channel, digest: channel?.digest ?? "", pinned: false };
	}

	/**
	 * Refuses (`invalid`) a base the deployment hasn't published: a channel must be published, unless it is the default
	 * one (each host's own sandbox image until it publishes a digest); a pinned digest must be in the history of one of
	 * its image's published channels.
	 */
	async function checkBase(base: computeSchema.TemplateBase): Promise<void> {
		if ("channel" in base) {
			const isDefault = base.image === DEFAULT_TEMPLATE_BASE.image && base.channel === DEFAULT_TEMPLATE_BASE.channel;
			if (isDefault || (await store.templateBases.get(templateBaseId(base.image, base.channel))) !== undefined) return;
			throw new KantelError(
				"invalid",
				`This deployment publishes no channel ${base.channel} of the base image ${base.image}`,
			);
		}
		const channels = await store.templateBases.list({ image: base.image });
		if (channels.some((channel) => channel.history.some((release) => release.digest === base.digest))) return;
		throw new KantelError(
			"invalid",
			`No channel of the base image ${base.image} on this deployment has published ${base.digest}`,
		);
	}

	/** How far a pinned base is behind its channel: the first channel of its image (`stable` first) that published it. */
	async function behindOf(spec: TemplateSpec): Promise<computeSchema.TemplateBehind | undefined> {
		const base = spec.base;
		if (base === undefined || !("digest" in base)) return undefined;
		const channels = (await store.templateBases.list({ image: base.image })).sort(
			(a, b) =>
				Number(b.channel === DEFAULT_TEMPLATE_BASE.channel) - Number(a.channel === DEFAULT_TEMPLATE_BASE.channel),
		);
		for (const channel of channels) {
			const index = channel.history.findIndex((release) => release.digest === base.digest);
			if (index < 0) continue;
			const next = channel.history[index - 1];
			if (next === undefined) return undefined;
			return { releases: index, since: next.publishedAt, latestDigest: channel.digest };
		}
		return undefined;
	}

	return { resolveBase, checkBase, behindOf };
}
