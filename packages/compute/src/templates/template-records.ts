/**
 * What templates' records say on their own: the IDs of their versions, base channels and snapshots, a snapshot's cache
 * key, the custom image a spec names, and the image a sandbox boots. Pure: it needs nothing.
 */
import type { computeSchema } from "@kantel/api";
import type { BackendTemplateImage, SandboxTemplateBoot } from "../backend.ts";
import type { StoredTemplate, StoredTemplateSnapshot } from "../store.ts";
import { sha256Hex } from "../util.ts";

export type TemplateSpec = computeSchema.TemplateSpec;
type CacheKey = computeSchema.TemplateCacheKey;

/** The base a template follows when its spec names none. */
export const DEFAULT_TEMPLATE_BASE = { image: "kantel/sandbox", channel: "stable" } as const;
/** A template's image when its spec names none. */
export const DEFAULT_TEMPLATE_IMAGE: computeSchema.TemplateImage = { kind: "kantel-base" };
/** A template's resources when its spec names none: the `default` size's. */
export const DEFAULT_TEMPLATE_RESOURCES = { vcpus: 2, memoryMb: 4096 } as const;
/**
 * A build `queued` or `building` this long without this gateway working on it is taken to have died with its gateway,
 * and another may claim it again. It outlasts the longest a build may take, a custom image's (the hosts service's
 * `TEMPLATE_IMAGE_BUILD_TIMEOUT_MS`, 100 minutes), with a margin, so no gateway reclaims or deletes a build still
 * within its time.
 */
export const TEMPLATE_BUILD_LEASE_MS = 120 * 60_000;

/** A cache key and the SHA-256 hex of its canonical JSON. */
export interface TemplateCacheKeyHash {
	readonly key: CacheKey;
	readonly keyHash: string;
}

/**
 * A template snapshot's cache key and its hash: the SHA-256 hex of the JSON of its parts in a fixed order
 * (`templateVersion`, `baseDigest`, a custom image's `source` and `imageDigest` when it has them, `kernel`,
 * `firecracker`, `vcpus`, `memoryMb`, and its `poolId` when it has one), so each part changes the hash and the same
 * parts always hash the same. A `kantel-base` template's key has no `source` or `imageDigest`, so it hashes as it
 * always has.
 */
export async function templateCacheKey(parts: CacheKey): Promise<TemplateCacheKeyHash> {
	const key: CacheKey = {
		templateVersion: parts.templateVersion,
		baseDigest: parts.baseDigest,
		...(parts.source === undefined ? {} : { source: parts.source }),
		...(parts.imageDigest === undefined ? {} : { imageDigest: parts.imageDigest }),
		kernel: parts.kernel,
		firecracker: parts.firecracker,
		vcpus: parts.vcpus,
		memoryMb: parts.memoryMb,
		...(parts.poolId === undefined ? {} : { poolId: parts.poolId }),
	};
	return { key, keyHash: await sha256Hex(JSON.stringify(key)) };
}

/** A base channel's ID: `<image>:<channel>`. */
export const templateBaseId = (image: string, channel: string): string => `${image}:${channel}`;

/** A template version's ID: `<templateId>@<version>`, which is also its cache key's `templateVersion`. */
export const templateVersionId = (templateId: string, version: number): string => `${templateId}@${version}`;

/**
 * A template snapshot's ID: from its key, the template's rebuild count and the key's attempt in that rebuild, so two
 * gateways reconciling at once claim the same entry (one `insert` wins), a rebuild's entries are new ones, and so is a
 * build made again after one its gateway died with (`claim`), never meeting its bytes.
 */
export const templateSnapshotId = (keyHash: string, cacheEpoch: number, attempt = 0): string =>
	`tsn_${keyHash.slice(0, 24)}${cacheEpoch === 0 ? "" : `_${cacheEpoch}`}${attempt === 0 ? "" : `_a${attempt}`}`;

/** The rebuild count a template snapshot's ID was made with (`templateSnapshotId`). */
export const cacheEpochOf = (snapshotId: string): number =>
	Number(/^tsn_[0-9a-f]{24}(?:_(\d+))?(?:_a\d+)?$/.exec(snapshotId)?.[1] ?? 0);

/** The digest an image reference pins (`…@sha256:<hex>`), if it pins one. */
const pinnedDigest = (ref: string): string | undefined => /@(sha256:[0-9a-f]{64})$/.exec(ref)?.[1];

/** A template's custom image as its cache key and `builtFrom` name it; undefined for `kantel-base`. */
export interface CustomSource {
	readonly image: Exclude<computeSchema.TemplateImage, { kind: "kantel-base" }>;
	/** The key's `source`: `dockerfile:sha256:<hex>` or `image:<ref>`. */
	readonly source: string;
	/** The digest known before the build: a reference's pinned one. */
	readonly pinned?: string;
	readonly builtFrom: Pick<computeSchema.TemplateBuiltFrom, "source" | "dockerfileDigest" | "imageRef">;
}

export async function customSource(image: computeSchema.TemplateImage | undefined): Promise<CustomSource | undefined> {
	if (image === undefined || image.kind === "kantel-base") return undefined;
	if (image.kind === "dockerfile") {
		const digest = `sha256:${await sha256Hex(image.dockerfile)}`;
		return { image, source: `dockerfile:${digest}`, builtFrom: { source: "dockerfile", dockerfileDigest: digest } };
	}
	const pinned = pinnedDigest(image.ref);
	return {
		image,
		source: `image:${image.ref}`,
		...(pinned === undefined ? {} : { pinned }),
		builtFrom: { source: "image", imageRef: image.ref },
	};
}

/** A custom image as a backend builds or boots it, in the scope of the template's version and rebuild. */
export const backendImage = (
	image: CustomSource["image"],
	templateId: string,
	version: number,
	cacheEpoch: number,
): BackendTemplateImage => {
	const scope = `${templateVersionId(templateId, version)}#${cacheEpoch}`;
	return image.kind === "dockerfile"
		? { kind: "dockerfile", dockerfile: image.dockerfile, scope }
		: { kind: "image", ref: image.ref, scope };
};

/** The hash a reconcile wants an entry by: the one it was claimed under. */
export const claimHashOf = (entry: StoredTemplateSnapshot): string => entry.claimHash ?? entry.keyHash;

/**
 * A sandbox's `image` for a template: for a base, `<image>@<digest>`, or the image's name alone with no digest
 * published; for a custom image, its reference (or `dockerfile`) at the digest its build made.
 */
export const templateBootImage = ({
	baseImage,
	baseDigest,
	image,
	imageDigest,
}: Pick<SandboxTemplateBoot, "baseImage" | "baseDigest" | "image" | "imageDigest">): string => {
	if (image !== undefined) {
		const name = image.kind === "dockerfile" ? "dockerfile" : image.ref.replace(/@sha256:[0-9a-f]{64}$/, "");
		return imageDigest === undefined ? name : `${name}@${imageDigest}`;
	}
	return baseDigest === "" ? baseImage : `${baseImage}@${baseDigest}`;
};

/** Whether an entry has been thrown away: `discarded`, or `deleting` its bytes. */
export const thrownAway = (entry: StoredTemplateSnapshot) => entry.state === "discarded" || entry.state === "deleting";

/** The states of an entry that hasn't been (`thrownAway`): the rest stay as long as their template does, and grow with its rebuilds. */
export const KEPT_ENTRY_STATES = ["queued", "building", "ready", "stale", "failed"] as const satisfies readonly Exclude<
	StoredTemplateSnapshot["state"],
	"discarded" | "deleting"
>[];

/** A template that is there to callers: not retired (`retiredAt`), its retirement finished or not. */
export const live = (template: StoredTemplate | undefined): StoredTemplate | undefined =>
	template?.retiredAt === undefined ? template : undefined;

/** Newest first by `at`, of items in the order they were recorded: of two of one millisecond, the later. */
export const newestFirst = <T>(items: readonly T[], at: (item: T) => number): T[] =>
	[...items].reverse().sort((a, b) => at(b) - at(a));
