/**
 * Templates (experimental): how a platform defines a microVM, versioned, and the snapshots built from each version.
 */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { accountQuery, id } from "./common.ts";
import { EgressGrantInput } from "./egress.ts";
import { ENVIRONMENT_NAME_PATTERN } from "./environments.ts";
import { CreatedBy } from "./sandboxes.ts";

/** An image's digest: `sha256:` and 64 lower-case hex digits. */
export const IMAGE_DIGEST_PATTERN = "^sha256:[0-9a-f]{64}$";

/** A base image's channel, such as `stable`. */
export const TEMPLATE_CHANNEL_PATTERN = "^[a-z0-9][a-z0-9._-]{0,62}$";

/**
 * A Kantel base image's name: a repository path such as `kantel/sandbox`, with no registry, tag or digest. Hosts pull it
 * from their operator's registry (`templateRegistry`), by digest; an account never names where an image comes from.
 */
export const TEMPLATE_BASE_IMAGE_PATTERN = "^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$";

/**
 * An OCI image reference a template names (`{ kind: "image" }`): `[registry[:port]/]repository[:tag][@sha256:digest]`,
 * such as `python:3.13-slim`, `ghcr.io/acme/ci:1.8` or one pinned by digest. Only an isolated build microVM ever pulls
 * it, through the sandbox egress proxy: a registry on a host, private or metadata address is refused there, however it
 * is named.
 */
export const TEMPLATE_IMAGE_REF_PATTERN =
	"^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*(?::[0-9]{1,5})?/)?" +
	"[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*" +
	"(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$";

const imageName = (description: string) =>
	Type.String({ minLength: 1, maxLength: 255, pattern: TEMPLATE_BASE_IMAGE_PATTERN, description });

const imageDigest = (description: string) => Type.String({ pattern: IMAGE_DIGEST_PATTERN, description });

const channelName = Type.String({ pattern: TEMPLATE_CHANNEL_PATTERN, description: "A channel, such as `stable`." });

export const TemplateImage = Type.Union(
	[
		Type.Object(
			{ kind: Type.Literal("kantel-base") },
			{
				title: "TemplateKantelBaseImage",
				description: "The template's `base` itself, as its deployment publishes it; the setup script adds the rest.",
			},
		),
		Type.Object(
			{
				kind: Type.Literal("dockerfile"),
				dockerfile: Type.String({
					minLength: 1,
					maxLength: 65_536,
					description:
						"A Dockerfile, built with no build context. `ARG KANTEL_BASE` then `FROM $KANTEL_BASE` starts from the " +
						"template's `base`; any other `FROM` image is pulled.",
				}),
			},
			{
				title: "TemplateDockerfileImage",
				description:
					"Built in an isolated build microVM whose only way out is the sandbox egress proxy: its pulls, `RUN` steps " +
					"and remote `ADD`s reach the template's egress grants and the registries the host's operator allows, and " +
					"never a host, private or metadata address.",
			},
		),
		Type.Object(
			{
				kind: Type.Literal("image"),
				ref: Type.String({
					minLength: 1,
					maxLength: 512,
					pattern: TEMPLATE_IMAGE_REF_PATTERN,
					description:
						"An image reference, such as `python:3.13-slim` or `ghcr.io/acme/ci@sha256:…`. A tag is resolved when the " +
						"template is built, and again on a rebuild.",
				}),
			},
			{
				title: "TemplateImageRef",
				description:
					"Pulled in an isolated build microVM, as a Dockerfile's images are. The template's `base` isn't used. An " +
					"image that isn't one of Kantel's boots through the guest agent the host injects.",
			},
		),
	],
	{
		title: "TemplateImage",
		description:
			"What a template's machines boot: `kantel-base`, Kantel's base image customised by the setup script; a " +
			"`dockerfile`; or an `image` reference. Custom images are built only on hosts that build them in a build " +
			"microVM. Default: `kantel-base`.",
	},
);

export const TemplateBase = Type.Union(
	[
		Type.Object(
			{ image: imageName("The base image, such as `kantel/sandbox`."), channel: channelName },
			{ title: "TemplateBaseChannelRef", description: "Follow a channel: rebuilt when it publishes a new digest." },
		),
		Type.Object(
			{ image: imageName("The base image, such as `kantel/sandbox`."), digest: imageDigest("The digest pinned.") },
			{
				title: "TemplateBasePinned",
				description: "Pin an exact digest, one its channels published: never rebuilt for a new release.",
			},
		),
	],
	{
		title: "TemplateBase",
		description:
			"The Kantel base image it boots: a channel the deployment publishes (`/v1/template-bases`), or a digest one " +
			"published. Default: `kantel/sandbox`'s `stable` channel; until that channel publishes a digest, each host's own " +
			"sandbox image.",
	},
);

export const TemplateResources = Type.Object(
	{
		vcpus: Type.Integer({ minimum: 1, maximum: 64 }),
		memoryMb: Type.Integer({ minimum: 128, maximum: 262_144 }),
	},
	{
		title: "TemplateResources",
		description:
			"Its sandboxes' and its builds' vCPUs and memory, exactly, unless a create names a size; a deployment must offer " +
			"a size with at least them. Default 2 vCPUs and 4096 MB.",
	},
);

export const TemplateNetwork = Type.Object(
	{ grants: Type.Array(EgressGrantInput, { maxItems: 200 }) },
	{ title: "TemplateNetwork", description: "Egress grants for its sandboxes and for its build's boot." },
);

export const TemplateSpec = Type.Object(
	{
		image: Type.Optional(TemplateImage),
		base: Type.Optional(TemplateBase),
		resources: Type.Optional(TemplateResources),
		env: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description: "Plain variables, not secrets: under the environment's and the create's own.",
			}),
		),
		setup: Type.Optional(
			Type.String({
				maxLength: 65_536,
				description: "A shell script run once, as root, when the snapshot is built (or at a fresh boot).",
			}),
		),
		network: Type.Optional(TemplateNetwork),
	},
	{
		title: "TemplateSpec",
		description: "A template version's definition, never changed once made. Answered with every default filled in.",
	},
);

export const TemplateBuiltFrom = Type.Object(
	{
		baseImage: Type.String(),
		channel: Type.Optional(Type.String({ description: "The channel it followed; absent when pinned." })),
		baseDigest: Type.String({ description: "Empty while the channel has no published digest." }),
		pinned: Type.Boolean(),
		imageDigest: Type.Optional(
			Type.String({
				description:
					"The digest of the image its host booted, as the host reported it: for an `image`, the digest the reference " +
					"resolved to; for a `dockerfile`, the built image's ID.",
			}),
		),
		source: Type.Optional(
			Type.Union([Type.Literal("kantel-base"), Type.Literal("dockerfile"), Type.Literal("image")], {
				description: "The template image's kind it was built from. Absent: `kantel-base`.",
			}),
		),
		dockerfileDigest: Type.Optional(
			Type.String({ description: "For a `dockerfile`, the SHA-256 of the Dockerfile built, `sha256:…`." }),
		),
		imageRef: Type.Optional(Type.String({ description: "For an `image`, the reference pulled." })),
		kernel: Type.String(),
		firecracker: Type.String(),
	},
	{ title: "TemplateBuiltFrom", description: "What a template snapshot was built from." },
);

export const TemplateCacheKey = Type.Object(
	{
		templateVersion: Type.String({ description: "`<templateId>@<version>`." }),
		baseDigest: Type.String(),
		source: Type.Optional(
			Type.String({
				description:
					"A custom image's source: `dockerfile:sha256:…` (the Dockerfile's digest) or `image:<ref>`. Absent for " +
					"`kantel-base`.",
			}),
		),
		imageDigest: Type.Optional(
			Type.String({
				description:
					"A custom image's digest: the one an `image` pins from the start, else the one its build made or resolved, " +
					"recorded once the build answers. Absent for `kantel-base`.",
			}),
		),
		kernel: Type.String(),
		firecracker: Type.String(),
		vcpus: Type.Integer(),
		memoryMb: Type.Integer({
			description:
				"With `vcpus`, the machine it was built as: the template's resources, which a fresh boot from it gets too.",
		}),
		poolId: Type.Optional(
			Type.String({
				description:
					"The pool it was built in (`Pool`), whose hosts share it: a template is built once in each pool it is used " +
					"in. Absent for one built before pools.",
			}),
		),
	},
	{
		title: "TemplateCacheKey",
		description:
			"What a template snapshot is for: a change to any part builds another. A create starts from it only when it gets " +
			"the same vCPUs and memory.",
	},
);

export const TemplateSnapshotState = Type.Union(
	[
		Type.Literal("queued"),
		Type.Literal("building"),
		Type.Literal("ready"),
		Type.Literal("stale"),
		Type.Literal("failed"),
		Type.Literal("discarded"),
	],
	{
		title: "TemplateSnapshotState",
		description:
			"`stale`: built for a key no longer wanted, and used while its replacement builds only if it is of the template's " +
			"current version. `failed`: not tried again until its key changes or the template is rebuilt. `discarded`: " +
			"thrown away.",
	},
);

export const TemplateSnapshot = Type.Object(
	{
		id: id("The template snapshot's ID, `tsn_…`."),
		templateId: Type.String(),
		version: Type.Integer(),
		key: TemplateCacheKey,
		keyHash: Type.String({ description: "The SHA-256 hex of the key's canonical JSON." }),
		state: TemplateSnapshotState,
		hostId: Type.Optional(Type.String({ description: "The host it was built on, which holds it." })),
		builtFrom: TemplateBuiltFrom,
		startedAt: Timestamp,
		readyAt: Type.Optional(Timestamp),
		error: Type.Optional(Type.String({ description: "Why the build failed." })),
		sizeBytes: Type.Optional(Type.Integer()),
	},
	{
		title: "TemplateSnapshot",
		description:
			"A built template: its image booted once, its setup run, then snapshotted. A cache entry Kantel throws away and " +
			"rebuilds at will, never one of the account's snapshots.",
	},
);

export const TemplateBehind = Type.Object(
	{
		releases: Type.Integer({ description: "How many digests the base's channel has published since the pinned one." }),
		since: Timestamp,
		latestDigest: Type.String(),
	},
	{ title: "TemplateBehind", description: "How far a pinned base is behind its channel." },
);

export const TemplateBuildStatus = Type.Object(
	{
		state: Type.Union(
			[
				Type.Literal("none"),
				Type.Literal("building"),
				Type.Literal("ready"),
				Type.Literal("stale"),
				Type.Literal("failed"),
			],
			{
				description:
					"`none`: nothing built yet; sandboxes boot fresh. `stale`: what is built is for an older key, and used until " +
					"its replacement is ready if it is of the template's current version. A `ready` snapshot of an older version " +
					"starts no sandbox: they boot fresh until the current version's is ready. A template with a Dockerfile or " +
					"image reference doesn't boot fresh before its current version's image is built: its sandboxes wait for that " +
					"build (`unavailable` until then).",
			},
		),
		ready: Type.Optional(TemplateSnapshot),
		building: Type.Optional(TemplateSnapshot),
		error: Type.Optional(Type.String()),
		behind: Type.Optional(TemplateBehind),
	},
	{ title: "TemplateBuildStatus" },
);

export const Template = Type.Object(
	{
		id: id("The template's ID, such as `tpl_4kq9x2mt`."),
		accountId: Type.String(),
		name: Type.String(),
		description: Type.Optional(Type.String()),
		version: Type.Integer({ description: "Its current version; a new spec makes the next." }),
		spec: TemplateSpec,
		build: TemplateBuildStatus,
		sandboxCount: Type.Integer({ description: "How many sandboxes were made from it and still exist." }),
		createdAt: Timestamp,
		updatedAt: Timestamp,
		createdBy: CreatedBy,
	},
	{
		title: "Template",
		description: "A microVM profile: image, base, resources, variables, setup and egress, versioned.",
	},
);

export const TemplateVersion = Type.Object(
	{ version: Type.Integer(), spec: TemplateSpec, createdAt: Timestamp, createdBy: CreatedBy },
	{ title: "TemplateVersion" },
);

export const TemplateList = Type.Object({ items: Type.Array(Template) }, { title: "TemplateList" });

export const TemplateVersionList = Type.Object(
	{ items: Type.Array(TemplateVersion, { description: "Newest first." }) },
	{ title: "TemplateVersionList" },
);

export const TemplateSnapshotList = Type.Object(
	{ items: Type.Array(TemplateSnapshot, { description: "Newest first." }) },
	{ title: "TemplateSnapshotList" },
);

export const TemplateBaseChannel = Type.Object(
	{
		image: Type.String(),
		channel: Type.String(),
		digest: Type.String({ description: "The digest it publishes now." }),
		publishedAt: Timestamp,
		history: Type.Array(
			Type.Object({ digest: Type.String(), publishedAt: Timestamp }, { title: "TemplateBaseRelease" }),
			{ description: "Every digest it has published, newest first." },
		),
	},
	{ title: "TemplateBaseChannel", description: "A base image's channel and the digests it has published." },
);

export const TemplateBaseList = Type.Object({ items: Type.Array(TemplateBaseChannel) }, { title: "TemplateBaseList" });

export const CreateTemplateBody = Type.Object(
	{
		account: accountQuery,
		name: Type.String({
			pattern: ENVIRONMENT_NAME_PATTERN,
			description: "Unique in the account: lower-case letters, digits and dashes, at most 63.",
		}),
		description: Type.Optional(Type.String({ maxLength: 500 })),
		spec: TemplateSpec,
	},
	{ title: "CreateTemplateBody" },
);

export const UpdateTemplateBody = Type.Object(
	{
		name: Type.Optional(Type.String({ pattern: ENVIRONMENT_NAME_PATTERN })),
		description: Type.Optional(Type.String({ maxLength: 500, description: "Empty clears it." })),
		spec: Type.Optional(TemplateSpec),
	},
	{ title: "UpdateTemplateBody", description: "A `spec` that differs from the current one makes a new version." },
);

export const PublishTemplateBaseBody = Type.Object(
	{
		image: imageName("The base image, such as `kantel/sandbox`."),
		channel: channelName,
		digest: imageDigest("The digest the channel publishes from now."),
	},
	{ title: "PublishTemplateBaseBody" },
);

export const ListTemplatesQuery = Type.Object(
	{
		account: accountQuery,
		baseDigest: Type.Optional(
			Type.String({ description: "Only those with a snapshot built from this base digest, or pinned to it." }),
		),
	},
	{ title: "ListTemplatesQuery" },
);

export const TemplatePath = Type.Object({ templateId: id("The template's ID.") }, { title: "TemplatePath" });

export type TemplateImage = Static<typeof TemplateImage>;
export type TemplateBase = Static<typeof TemplateBase>;
export type TemplateResources = Static<typeof TemplateResources>;
export type TemplateNetwork = Static<typeof TemplateNetwork>;
export type TemplateSpec = Static<typeof TemplateSpec>;
export type TemplateBuiltFrom = Static<typeof TemplateBuiltFrom>;
export type TemplateCacheKey = Static<typeof TemplateCacheKey>;
export type TemplateSnapshotState = Static<typeof TemplateSnapshotState>;
export type TemplateSnapshot = Static<typeof TemplateSnapshot>;
export type TemplateBehind = Static<typeof TemplateBehind>;
export type TemplateBuildStatus = Static<typeof TemplateBuildStatus>;
export type Template = Static<typeof Template>;
export type TemplateVersion = Static<typeof TemplateVersion>;
export type TemplateBaseChannel = Static<typeof TemplateBaseChannel>;
export type CreateTemplateBody = Static<typeof CreateTemplateBody>;
export type UpdateTemplateBody = Static<typeof UpdateTemplateBody>;
export type PublishTemplateBaseBody = Static<typeof PublishTemplateBaseBody>;
