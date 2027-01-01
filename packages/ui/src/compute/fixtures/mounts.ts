// What sandboxes mount read-only: Lleverage's bundles and bucket sources.

import { DAY, HOUR } from "../../primitives/format.ts";
import type { BucketSource, Bundle } from "../compute-model.ts";
import { LLEVERAGE } from "./accounts.ts";
import { FIXTURE_NOW } from "./time.ts";

/** The sample bundles' digests: the tars' SHA-256s. */
export const SKILLS_DIGEST = "sha256:3f2a7c1e9b4d8a6f0e5c2b7a9d1f4e8c6b3a0d7f2e9c5b1a8d4f6e0c3b7a9c01";
export const ATTACHMENTS_DIGEST = "sha256:a41c9e075d2b8f36e1a7c4d90b6f3e28c75a1d94f2e08b6c3d9a7e15b4c62f8e";
export const MODELS_DIGEST = "sha256:7e09b3d52c8f1a649b5e0d7ca3f6248e1d7c9b05e8a2f63d4c0b7e91d5a3c8f2";

/** The sample bucket sources' IDs. */
export const ORG_FILES_ID = "bks_4kq9x2mt";
export const DATASETS_ID = "bks_7hp3w8rn";

/**
 * Lleverage's bundles, newest first: skills its agents read, the attachments a host couldn't mount, and model weights no
 * sandbox mounts any more, which can go. `mountedBy` is what the sample sandboxes mount; the source counts it again as
 * they come and go.
 */
export const BUNDLES: readonly Bundle[] = [
	{
		digest: SKILLS_DIGEST,
		accountId: LLEVERAGE.id,
		sizeBytes: 4.2 * 1024 ** 2,
		mountedBy: 2,
		createdAt: FIXTURE_NOW - 3 * HOUR,
	},
	{
		digest: ATTACHMENTS_DIGEST,
		accountId: LLEVERAGE.id,
		sizeBytes: 118 * 1024 ** 2,
		mountedBy: 1,
		createdAt: FIXTURE_NOW - 2 * DAY,
	},
	{
		digest: MODELS_DIGEST,
		accountId: LLEVERAGE.id,
		sizeBytes: 1.3 * 1024 ** 3,
		mountedBy: 0,
		createdAt: FIXTURE_NOW - 9 * DAY,
	},
];

/** Lleverage's bucket sources, oldest first: its own files in R2, with credentials, and a public GCS bucket. */
export const BUCKET_SOURCES: readonly BucketSource[] = [
	{
		id: ORG_FILES_ID,
		accountId: LLEVERAGE.id,
		name: "org files",
		provider: "s3",
		bucket: "lleverage-org-files",
		endpoint: "https://acct.r2.cloudflarestorage.com",
		region: "auto",
		hasCredentials: true,
		mountedBy: 2,
		createdAt: FIXTURE_NOW - 20 * DAY,
	},
	{
		id: DATASETS_ID,
		accountId: LLEVERAGE.id,
		name: "public datasets",
		provider: "gcs",
		bucket: "kantel-public-datasets",
		hasCredentials: false,
		mountedBy: 0,
		createdAt: FIXTURE_NOW - 6 * DAY,
	},
];
