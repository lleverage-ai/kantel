/**
 * Read-only mounts, and the bundles and bucket sources they are made from (experimental, behind the deployment's
 * KANTEL_MOUNTS switch).
 */
import { BUNDLE_DIGEST_PATTERN } from "@kantel/contracts/mounts";
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { accountQuery, id } from "./common.ts";

export const BundleMountSource = Type.Object(
	{
		kind: Type.Literal("bundle"),
		digest: Type.String({
			pattern: BUNDLE_DIGEST_PATTERN,
			description: "A bundle uploaded to the sandbox's account, by its digest: `sha256:` and 64 hex digits.",
		}),
	},
	{
		title: "BundleMountSource",
		description:
			"A bundle's files: the tar the account uploaded (`POST /bundles`), unpacked read-only at the mount's path.",
	},
);

export const BucketMountSource = Type.Object(
	{
		kind: Type.Literal("bucket"),
		bucketSourceId: Type.String({ description: "A bucket source of the sandbox's account, such as `bks_4kq9x2mt`." }),
		prefix: Type.String({
			maxLength: 1024,
			description: "The objects under this key prefix, such as `org/42/skills/`; empty for the whole bucket.",
		}),
		refreshTtlSeconds: Type.Optional(
			Type.Integer({
				minimum: 0,
				maximum: 86400,
				description:
					"How long the host trusts its listing of the prefix before it looks again, so objects added later appear: " +
					"it looks when the sandbox next uses the mount after that, and that use still sees the old listing. 0: never " +
					"look again. Default: the host's (60). To have the sandbox see a change before it next uses the mount, call " +
					"`refreshSandboxMounts`.",
			}),
		),
	},
	{
		title: "BucketMountSource",
		description:
			"An object-store prefix, through a bucket source the account holds. The host reads objects as they are opened; " +
			"the bucket source's credentials stay on the host, never in the sandbox.",
	},
);

export const ManifestMountSource = Type.Object(
	{
		kind: Type.Literal("manifest"),
		bucketSourceId: Type.String({
			description: "A bucket source of the sandbox's account: it holds the manifest and every file's bytes.",
		}),
		manifestKey: Type.String({
			minLength: 1,
			maxLength: 1024,
			description: "The object holding the manifest, such as `manifests/session-42.json`.",
		}),
		manifestDigest: Type.String({
			pattern: BUNDLE_DIGEST_PATTERN,
			description:
				"The manifest object's SHA-256, `sha256:` and 64 hex digits: a manifest that doesn't match isn't mounted.",
		}),
	},
	{
		title: "ManifestMountSource",
		description:
			"Exactly the files a manifest lists, from objects anywhere in a bucket source: for a set of files chosen per " +
			"sandbox, which a prefix can't express. The manifest is a JSON object the account writes to the bucket, " +
			'`{"version":1,"entries":[...]}`, one entry per file: `path` (relative to the mount), `key` (the object with its ' +
			"bytes), `size`, and the object's `generation` (Cloud Storage) or `etag`, or both, so a file never reads another " +
			"version's bytes; optionally `mtimeMs`. An entry `{path, dir: true}` makes an empty directory. At most 200,000 " +
			"files and 64 MiB. An entry that can't be shown as written fails the mount, naming it. A file whose object " +
			"changed since reads as a stale file handle. The host reads bytes only as they are read, and the manifest never " +
			"changes: mount another one for other files. The host must offer manifest mounts; on one that doesn't, the mount " +
			"is `failed`.",
	},
);

export const MountSource = Type.Union([BundleMountSource, BucketMountSource, ManifestMountSource], {
	title: "MountSource",
});

export const Mount = Type.Object(
	{
		path: Type.String({
			minLength: 2,
			maxLength: 1024,
			description:
				"Where it appears in the sandbox: absolute and normalised, not `/`, not at or under a system directory " +
				"(`/proc`, `/sys`, `/dev`, `/etc`, `/usr`, `/bin`, `/lib` and the like), and not overlapping another mount.",
		}),
		source: MountSource,
	},
	{
		title: "Mount",
		description: "Files from outside the sandbox, read-only inside it: nothing in the sandbox can change them.",
	},
);

export const MountStatus = Type.Union([Type.Literal("pending"), Type.Literal("ready"), Type.Literal("failed")], {
	title: "MountStatus",
	description:
		"`pending`: its host is still putting it in place. `ready`: its files are there. `failed`: they aren't, and " +
		"`error` says why; the sandbox runs without it.",
});

export const SandboxMount = Type.Object(
	{
		path: Type.String(),
		source: MountSource,
		status: MountStatus,
		error: Type.Optional(Type.String({ description: "Why it is `failed`, in words." })),
	},
	{ title: "SandboxMount", description: "A mount of a sandbox's, and whether its files are in place." },
);

export const RefreshMountsBody = Type.Object(
	{
		path: Type.Optional(
			Type.String({
				minLength: 2,
				maxLength: 1024,
				description: "Just the bucket mount at this path. Default: every bucket mount of the sandbox's.",
			}),
		),
	},
	{ title: "RefreshMountsBody" },
);

export const RefreshedMount = Type.Object(
	{
		path: Type.String(),
		source: MountSource,
		status: MountStatus,
		error: Type.Optional(Type.String({ description: "Why it is `failed`, in words." })),
		objects: Type.Optional(Type.Integer({ minimum: 0, description: "How many objects the listing it shows holds." })),
		listedAt: Type.Optional(
			Type.Integer({
				description:
					"When the listing it shows began (ms since the epoch), after the call arrived: it has every object the " +
					"bucket held then.",
			}),
		),
	},
	{ title: "RefreshedMount", description: "A bucket mount as the sandbox shows it after a refresh." },
);

export const RefreshedMountList = Type.Object(
	{ items: Type.Array(RefreshedMount, { description: "Each bucket mount refreshed, in the sandbox's order." }) },
	{ title: "RefreshedMountList" },
);

export const Bundle = Type.Object(
	{
		digest: Type.String({ description: "`sha256:` and the hex SHA-256 of the tar: the bundle's name and its ID." }),
		accountId: Type.String(),
		sizeBytes: Type.Integer({ description: "The tar's size." }),
		mountedBy: Type.Integer({ description: "How many of the account's sandboxes that still exist mount it." }),
		createdAt: Timestamp,
	},
	{
		title: "Bundle",
		description:
			"A tar of files uploaded to an account once, named by its digest, which sandboxes mount read-only. It never " +
			"changes: other files are another bundle.",
	},
);

export const BundleList = Type.Object({ items: Type.Array(Bundle) }, { title: "BundleList" });

export const BundlePath = Type.Object(
	{ digest: Type.String({ pattern: BUNDLE_DIGEST_PATTERN, description: "The bundle's digest, `sha256:<hex>`." }) },
	{ title: "BundlePath" },
);

export const UploadBundleQuery = Type.Object(
	{
		account: accountQuery,
		digest: Type.Optional(
			Type.String({
				pattern: BUNDLE_DIGEST_PATTERN,
				description: "The digest the tar should have: an upload whose bytes don't match is refused (`invalid`).",
			}),
		),
	},
	{ title: "UploadBundleQuery" },
);

export const BucketProvider = Type.Union([Type.Literal("s3"), Type.Literal("gcs")], {
	title: "BucketProvider",
	description: "`s3`: Amazon S3 or an S3-compatible store (with `endpoint`). `gcs`: Google Cloud Storage.",
});

const EXPIRES_AT =
	"When they stop working (ms since the epoch). Hosts use them no later, and from a minute before ask for the " +
	"source again, so replace them ahead of time (`setBucketSourceCredentials`). Once they have expired, a read of " +
	"a file not already in the host's cache fails (EIO) until they are replaced.";

export const BucketCredentials = Type.Union(
	[
		Type.Object(
			{
				accessKeyId: Type.String({ minLength: 1, maxLength: 256 }),
				secretAccessKey: Type.String({ minLength: 1, maxLength: 1024 }),
				sessionToken: Type.Optional(Type.String({ maxLength: 8192 })),
				expiresAt: Type.Optional(Type.Integer({ description: EXPIRES_AT })),
			},
			{
				title: "BucketAccessKey",
				description: "An S3 access key (temporary ones with `sessionToken` and `expiresAt`), or a GCS HMAC key.",
			},
		),
		Type.Object(
			{
				accessToken: Type.String({ minLength: 1, maxLength: 8192 }),
				expiresAt: Type.Integer({ description: EXPIRES_AT }),
			},
			{
				title: "BucketAccessToken",
				description:
					"A Cloud Storage OAuth access token, such as a down-scoped one for the objects the sandboxes may read " +
					"(`gcs` only). Short-lived: replace it before `expiresAt`. Experimental, as mounts are.",
			},
		),
		Type.Object(
			{
				serviceAccountKey: Type.String({
					minLength: 2,
					maxLength: 16384,
					description: "A GCS service account's JSON key, as Google gives it.",
				}),
			},
			{ title: "BucketServiceAccountKey" },
		),
	],
	{
		title: "BucketCredentials",
		description:
			"Write-only: kept encrypted, given only to the host of a sandbox that mounts the bucket, never answered.",
	},
);

const bucketFields = {
	name: Type.String({ minLength: 1, maxLength: 100, description: "A name for people, such as `org files`." }),
	provider: BucketProvider,
	bucket: Type.String({ minLength: 1, maxLength: 255, description: "The bucket's name." }),
	endpoint: Type.Optional(
		Type.String({
			minLength: 1,
			maxLength: 2048,
			description: "An S3-compatible store's HTTPS endpoint, such as `https://<account>.r2.cloudflarestorage.com`.",
		}),
	),
	region: Type.Optional(Type.String({ minLength: 1, maxLength: 64, description: "Such as `eu-west-1`." })),
};

export const BucketSource = Type.Object(
	{
		id: id("The bucket source's ID, such as `bks_4kq9x2mt`."),
		accountId: Type.String(),
		...bucketFields,
		hasCredentials: Type.Boolean({ description: "Whether it was given credentials; they are never answered." }),
		mountedBy: Type.Integer({ description: "How many of the account's sandboxes that still exist mount it." }),
		createdAt: Timestamp,
	},
	{
		title: "BucketSource",
		description:
			"A bucket an account's sandboxes may mount prefixes or manifests of, with the credentials that read it. The credentials " +
			"are write-only.",
	},
);

export const BucketSourceList = Type.Object({ items: Type.Array(BucketSource) }, { title: "BucketSourceList" });

export const BucketSourcePath = Type.Object(
	{ bucketSourceId: id("The bucket source's ID.") },
	{ title: "BucketSourcePath" },
);

export const SetBucketSourceCredentialsBody = Type.Object(
	{ credentials: BucketCredentials },
	{ title: "SetBucketSourceCredentialsBody" },
);

export const CreateBucketSourceBody = Type.Object(
	{
		account: accountQuery,
		...bucketFields,
		// What reads the bucket; absent for a public one. Needs the deployment's secrets key (`not_supported` without).
		credentials: Type.Optional(BucketCredentials),
	},
	{ title: "CreateBucketSourceBody" },
);

export type BundleMountSource = Static<typeof BundleMountSource>;
export type BucketMountSource = Static<typeof BucketMountSource>;
export type ManifestMountSource = Static<typeof ManifestMountSource>;
export type MountSource = Static<typeof MountSource>;
export type Mount = Static<typeof Mount>;
export type MountStatus = Static<typeof MountStatus>;
export type SandboxMount = Static<typeof SandboxMount>;
export type RefreshMountsBody = Static<typeof RefreshMountsBody>;
export type RefreshedMount = Static<typeof RefreshedMount>;
export type RefreshedMountList = Static<typeof RefreshedMountList>;
export type Bundle = Static<typeof Bundle>;
export type BucketProvider = Static<typeof BucketProvider>;
export type BucketCredentials = Static<typeof BucketCredentials>;
export type BucketSource = Static<typeof BucketSource>;
export type CreateBucketSourceBody = Static<typeof CreateBucketSourceBody>;
export type SetBucketSourceCredentialsBody = Static<typeof SetBucketSourceCredentialsBody>;
