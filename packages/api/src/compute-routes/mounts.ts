/**
 * Bundles and bucket sources, what mounts are made from, and a sandbox's mounts (experimental, behind the deployment's
 * KANTEL_MOUNTS switch).
 */
import {
	AccountScopedQuery,
	BucketSource,
	BucketSourceList,
	BucketSourcePath,
	Bundle,
	BundleList,
	BundlePath,
	CreateBucketSourceBody,
	RefreshedMountList,
	RefreshMountsBody,
	SandboxPath,
	SetBucketSourceCredentialsBody,
	UploadBundleQuery,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, MOUNTS, readErrors, scope } from "./common.ts";

export const uploadBundle = defineRoute({
	operationId: "uploadBundle",
	method: "POST",
	path: "/bundles",
	tag: "mounts",
	summary: "Upload a bundle",
	description: describe(
		"Stores a tar of files once in the account (the caller's personal account unless `account` names an",
		"organisation), named by its SHA-256, for sandboxes to mount read-only (`mounts` on create). Uploading a tar the",
		"account has already is answered with that bundle (200), and stores nothing again. With `digest`, bytes that",
		"don't match are refused.",
		scope("sandboxes:write"),
		MOUNTS,
	),
	query: UploadBundleQuery,
	rawBody: { media: ["application/x-tar"], description: "The tar, as it is: not gzipped." },
	answer: { status: 201, description: "The bundle, stored.", schema: Bundle },
	otherAnswers: [{ status: 200, description: "The account had it already.", schema: Bundle }],
	errors: ["invalid", "forbidden", "not_supported"],
});

export const listBundles = defineRoute({
	operationId: "listBundles",
	method: "GET",
	path: "/bundles",
	tag: "mounts",
	summary: "List bundles",
	description: describe("The account's bundles, newest first.", scope("sandboxes:read"), MOUNTS),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The bundles.", schema: BundleList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const getBundle = defineRoute({
	operationId: "getBundle",
	method: "GET",
	path: "/bundles/{digest}",
	tag: "mounts",
	summary: "Get a bundle",
	description: describe(scope("sandboxes:read"), MOUNTS),
	params: BundlePath,
	query: AccountScopedQuery,
	answer: { status: 200, description: "The bundle.", schema: Bundle },
	errors: [...readErrors, "not_supported"],
});

export const deleteBundle = defineRoute({
	operationId: "deleteBundle",
	method: "DELETE",
	path: "/bundles/{digest}",
	tag: "mounts",
	summary: "Delete a bundle",
	description: describe(
		"Removes it from the account. Refused (`conflict`) while a sandbox of the account that still exists mounts it,",
		"stopped ones included, since they mount it again when they start: delete those sandboxes first.",
		scope("sandboxes:write"),
		MOUNTS,
	),
	params: BundlePath,
	query: AccountScopedQuery,
	answer: { status: 204, description: "Deleted." },
	errors: [...changeErrors, "not_supported"],
});

export const createBucketSource = defineRoute({
	operationId: "createBucketSource",
	method: "POST",
	path: "/bucket-sources",
	tag: "mounts",
	summary: "Create a bucket source",
	description: describe(
		"A bucket the account's sandboxes may mount prefixes or manifests of (`mounts` on create), with the credentials",
		"that read it.",
		"The credentials are kept encrypted and never shown again; only the host of a sandbox that mounts the bucket is",
		"given them, and never the sandbox. Credentials need the deployment's secrets key (`not_supported` without one).",
		scope("account:admin"),
		MOUNTS,
	),
	body: CreateBucketSourceBody,
	idempotent: true,
	answer: { status: 201, description: "The bucket source.", schema: BucketSource },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const listBucketSources = defineRoute({
	operationId: "listBucketSources",
	method: "GET",
	path: "/bucket-sources",
	tag: "mounts",
	summary: "List bucket sources",
	description: describe("The account's bucket sources, oldest first.", scope("account:read"), MOUNTS),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The bucket sources.", schema: BucketSourceList },
	errors: ["invalid", "forbidden", "not_supported"],
});

export const getBucketSource = defineRoute({
	operationId: "getBucketSource",
	method: "GET",
	path: "/bucket-sources/{bucketSourceId}",
	tag: "mounts",
	summary: "Get a bucket source",
	description: describe("Never its credentials.", scope("account:read"), MOUNTS),
	params: BucketSourcePath,
	answer: { status: 200, description: "The bucket source.", schema: BucketSource },
	errors: [...readErrors, "not_supported"],
});

export const setBucketSourceCredentials = defineRoute({
	operationId: "setBucketSourceCredentials",
	method: "PUT",
	path: "/bucket-sources/{bucketSourceId}/credentials",
	tag: "mounts",
	summary: "Replace a bucket source's credentials",
	description: describe(
		"Replaces the credentials that read the bucket, such as a short-lived token before it expires: hosts take the",
		"new ones the next time they ask for the source, which is within ten minutes, and from a minute before the old",
		"ones' `expiresAt`. Files already read stay in the host's cache. Credentials already past their `expiresAt` are",
		"`invalid`, and an access token is for a `gcs` source only. Needs the deployment's secrets key (`not_supported`",
		"without one).",
		scope("account:admin"),
		MOUNTS,
	),
	params: BucketSourcePath,
	body: SetBucketSourceCredentialsBody,
	answer: { status: 200, description: "The bucket source.", schema: BucketSource },
	errors: [...changeErrors, "not_supported"],
});

export const deleteBucketSource = defineRoute({
	operationId: "deleteBucketSource",
	method: "DELETE",
	path: "/bucket-sources/{bucketSourceId}",
	tag: "mounts",
	summary: "Delete a bucket source",
	description: describe(
		"Removes it and its credentials. Refused (`conflict`) while a sandbox of the account that still exists mounts it,",
		"stopped ones included: delete those sandboxes first.",
		scope("account:admin"),
		MOUNTS,
	),
	params: BucketSourcePath,
	answer: { status: 204, description: "Deleted." },
	errors: [...changeErrors, "not_supported"],
});

export const refreshSandboxMounts = defineRoute({
	operationId: "refreshSandboxMounts",
	method: "POST",
	path: "/sandboxes/{sandboxId}/mounts/refresh",
	tag: "mounts",
	summary: "Bring a sandbox's bucket mounts up to date",
	description: describe(
		"Lists each bucket mount's prefix again (just the one at `path` with it) and answers once the sandbox shows that",
		"listing: anything in the bucket before the call is there for the next file the sandbox opens, and anything",
		"deleted is gone. Call it after changing a bucket a sandbox mounts, such as publishing a new version of a skill,",
		"before the sandbox uses it. A file already open keeps reading the version it opened. Each `listedAt` is when the",
		"listing began. A listing that fails, or a sandbox that doesn't take it, is `unavailable`, naming the mount: the",
		"mount carries on with what it showed before. A bundle or manifest mount at `path` is `invalid` (it never changes:",
		"mount another digest or manifest), and a `path` with no mount `not_found`. A sandbox that is starting is waited for; one that is stopped",
		"or paused is `conflict`: resume it first. A sandbox with no bucket mounts answers no items.",
		scope("sandboxes:write"),
		MOUNTS,
	),
	params: SandboxPath,
	body: RefreshMountsBody,
	answer: { status: 200, description: "Each bucket mount, as the sandbox shows it now.", schema: RefreshedMountList },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported", "unavailable"],
});

export const mountRoutes = {
	refreshSandboxMounts,
	uploadBundle,
	listBundles,
	getBundle,
	deleteBundle,
	createBucketSource,
	listBucketSources,
	getBucketSource,
	setBucketSourceCredentials,
	deleteBucketSource,
} as const;
