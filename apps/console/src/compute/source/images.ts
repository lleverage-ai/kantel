// The deployment's base images, their scans and its templates' bases, and the base a sandbox or snapshot was made on.

import type {
	BaseImage as ApiBaseImage,
	BaseImageTemplate as ApiBaseImageTemplate,
	BaseImageVersion as ApiBaseImageVersion,
	SandboxBase as ApiSandboxBase,
} from "@kantel/api/sdk";
import type { BaseImagesSource } from "@kantel/ui";
import type { Context, UiSandbox } from "./shared.ts";

type UiSandboxBase = NonNullable<UiSandbox["base"]>;
type UiImagesOverview = Awaited<ReturnType<BaseImagesSource["overview"]>>;
type UiBaseImage = UiImagesOverview["images"][number];
type UiBaseImageVersion = UiBaseImage["versions"][number];
type UiTemplateBase = UiImagesOverview["templates"][number];

/** An ISO time as epoch milliseconds; `fallback` (default 0) for one that doesn't parse. */
const msOf = (iso: string, fallback = 0): number => {
	const ms = Date.parse(iso);
	return Number.isNaN(ms) ? fallback : ms;
};

function baseOf(base: ApiSandboxBase): UiSandboxBase {
	return {
		image: base.image,
		...(base.version === undefined ? {} : { version: base.version }),
		outdated: base.outdated,
		...(base.latest === undefined
			? {}
			: { latest: { version: base.latest.version, builtAt: msOf(base.latest.builtAt) } }),
		...(base.behind === undefined ? {} : { behind: { days: base.behind.days, versions: base.behind.versions } }),
		...(base.security === undefined ? {} : { security: base.security }),
	};
}

/** A sandbox's or a snapshot's `base`, where the deployment patches images and knows it. */
export const baseFieldOf = ({ base }: { readonly base?: ApiSandboxBase }): { readonly base?: UiSandboxBase } =>
	base === undefined ? {} : { base: baseOf(base) };

function imageVersionOf(version: ApiBaseImageVersion): UiBaseImageVersion {
	const builtAt = msOf(version.builtAt);
	return {
		version: version.version,
		digest: version.digest,
		builtAt,
		signed: version.signed,
		...(version.reason === undefined ? {} : { reason: version.reason }),
		...(version.scan === undefined
			? {}
			: {
					scan: {
						scanner: version.scan.scanner,
						// A scan whose time doesn't parse shows as when the version was built.
						scannedAt: msOf(version.scan.scannedAt, builtAt),
						counts: version.scan.counts,
						fixable: version.scan.fixable,
						findings: version.scan.findings,
					},
				}),
	};
}

function baseImageOf(image: ApiBaseImage): UiBaseImage {
	return {
		name: image.name,
		repository: image.repository,
		channel: image.channel,
		...(image.latest === undefined ? {} : { latest: imageVersionOf(image.latest) }),
		versions: image.versions.map(imageVersionOf),
	};
}

function templateBaseOf(template: ApiBaseImageTemplate): UiTemplateBase {
	return {
		id: template.id,
		name: template.name,
		image: template.image,
		...(template.channel === undefined ? {} : { channel: template.channel }),
		...(template.pinned === undefined ? {} : { pinned: template.pinned }),
		base: baseOf(template.base),
		rebuilding: template.rebuilding,
	};
}

/** The deployment's base images and templates (`/v1/admin/hosts/images`, super-admin, experimental). */
export function imagesSource({ api }: Context): BaseImagesSource {
	return {
		overview: async () => {
			const overview = await api.listBaseImages();
			return {
				images: overview.images.map(baseImageOf),
				templates: overview.templates.map(templateBaseOf),
				indexUrl: overview.indexUrl,
				...(overview.generatedAt === undefined ? {} : { generatedAt: msOf(overview.generatedAt) }),
				...(overview.error === undefined ? {} : { error: overview.error }),
			};
		},
	};
}
