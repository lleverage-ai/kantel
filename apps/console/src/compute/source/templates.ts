// Templates (experimental).

import type {
	Template as ApiTemplate,
	TemplateSnapshot as ApiTemplateSnapshot,
	TemplateSpec as ApiTemplateSpec,
} from "@kantel/api/sdk";
import type {
	TemplatesSource,
	Template as UiTemplate,
	TemplateSnapshot as UiTemplateSnapshot,
	TemplateSpec as UiTemplateSpec,
} from "@kantel/ui";
import { grantInput, uiMethods } from "./environments.ts";
import { actorName, type Context } from "./shared.ts";

/** The API answers a spec with every default filled in; these stand in should one be missing. */
const DEFAULT_BASE = { image: "kantel/sandbox", channel: "stable" } as const;

const KANTEL_BASE = { kind: "kantel-base" } as const;

const templateSpecOf = (spec: ApiTemplateSpec): UiTemplateSpec => {
	const base = spec.base ?? DEFAULT_BASE;
	return {
		image: spec.image ?? KANTEL_BASE,
		base: "digest" in base ? { image: base.image, digest: base.digest } : { image: base.image, channel: base.channel },
		vcpus: spec.resources?.vcpus ?? 2,
		memoryMb: spec.resources?.memoryMb ?? 4096,
		env: spec.env ?? {},
		...(spec.setup === undefined || spec.setup === "" ? {} : { setup: spec.setup }),
		// A template's grants are inputs: one without an ID gets one of the page's making, which grantInput drops again.
		grants: (spec.network?.grants ?? []).map((grant, at) => ({
			id: grant.id ?? `grt_new_tpl_${at}`,
			action: grant.action,
			host: grant.host,
			methods: uiMethods(grant.methods),
			paths: grant.paths ?? [],
		})),
	};
};

const apiTemplateSpec = (spec: UiTemplateSpec): ApiTemplateSpec => ({
	image: spec.image,
	base:
		spec.base.digest !== undefined
			? { image: spec.base.image, digest: spec.base.digest }
			: { image: spec.base.image, channel: spec.base.channel },
	resources: { vcpus: spec.vcpus, memoryMb: spec.memoryMb },
	env: { ...spec.env },
	...(spec.setup === undefined ? {} : { setup: spec.setup }),
	network: { grants: spec.grants.map(grantInput) },
});

const templateSnapshotOf = (entry: ApiTemplateSnapshot): UiTemplateSnapshot => ({
	id: entry.id,
	version: entry.version,
	state: entry.state,
	key: entry.key,
	keyHash: entry.keyHash,
	...(entry.hostId === undefined ? {} : { hostId: entry.hostId }),
	builtFrom: {
		baseImage: entry.builtFrom.baseImage,
		...(entry.builtFrom.channel === undefined ? {} : { channel: entry.builtFrom.channel }),
		baseDigest: entry.builtFrom.baseDigest,
		pinned: entry.builtFrom.pinned,
		...(entry.builtFrom.imageDigest === undefined ? {} : { imageDigest: entry.builtFrom.imageDigest }),
		...(entry.builtFrom.source === undefined ? {} : { source: entry.builtFrom.source }),
		...(entry.builtFrom.dockerfileDigest === undefined ? {} : { dockerfileDigest: entry.builtFrom.dockerfileDigest }),
		...(entry.builtFrom.imageRef === undefined ? {} : { imageRef: entry.builtFrom.imageRef }),
	},
	startedAt: entry.startedAt,
	...(entry.readyAt === undefined ? {} : { readyAt: entry.readyAt }),
	...(entry.error === undefined ? {} : { error: entry.error }),
	...(entry.sizeBytes === undefined ? {} : { sizeBytes: entry.sizeBytes }),
});

export const templateOf = (template: ApiTemplate): UiTemplate => ({
	id: template.id,
	accountId: template.accountId,
	name: template.name,
	...(template.description === undefined || template.description === "" ? {} : { description: template.description }),
	version: template.version,
	spec: templateSpecOf(template.spec),
	build: {
		state: template.build.state,
		...(template.build.ready === undefined ? {} : { ready: templateSnapshotOf(template.build.ready) }),
		...(template.build.building === undefined ? {} : { building: templateSnapshotOf(template.build.building) }),
		...(template.build.error === undefined ? {} : { error: template.build.error }),
		...(template.build.behind === undefined ? {} : { behind: template.build.behind }),
	},
	sandboxCount: template.sandboxCount,
	createdAt: template.createdAt,
	updatedAt: template.updatedAt,
});

export function templatesSource({ api }: Context): TemplatesSource {
	return {
		list: async (accountId) => (await api.listTemplates({ account: accountId })).items.map(templateOf),
		get: async (id) => templateOf(await api.getTemplate(id)),
		create: async (input) =>
			templateOf(
				await api.createTemplate({
					account: input.accountId,
					name: input.name,
					...(input.description === undefined || input.description === "" ? {} : { description: input.description }),
					spec: apiTemplateSpec(input.spec),
				}),
			),
		// An empty description clears it, as the API's does; a spec that differs makes the next version.
		update: async (id, change) =>
			templateOf(
				await api.updateTemplate(id, {
					...(change.name === undefined ? {} : { name: change.name }),
					...(change.description === undefined ? {} : { description: change.description }),
					...(change.spec === undefined ? {} : { spec: apiTemplateSpec(change.spec) }),
				}),
			),
		remove: async (id) => {
			await api.deleteTemplate(id);
		},
		versions: async (id) =>
			(await api.listTemplateVersions(id)).items.map((entry) => ({
				version: entry.version,
				spec: templateSpecOf(entry.spec),
				createdAt: entry.createdAt,
				by: actorName(entry.createdBy),
			})),
		snapshots: async (id) => (await api.listTemplateSnapshots(id)).items.map(templateSnapshotOf),
		bases: async () =>
			(await api.listTemplateBases()).items.map((entry) => ({
				image: entry.image,
				channel: entry.channel,
				digest: entry.digest,
				publishedAt: entry.publishedAt,
				history: entry.history.map((release) => ({ digest: release.digest, publishedAt: release.publishedAt })),
			})),
		rebuild: async (id) => templateOf(await api.rebuildTemplate(id)),
	};
}
