/**
 * Kantel's base images and how far behind each is (image patching, experimental): the deployment's super-admins only.
 */
import { BaseImageList } from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { describe, IMAGE_PATCHING, SUPER_ADMIN } from "./common.ts";

export const listBaseImages = defineRoute({
	operationId: "listBaseImages",
	method: "GET",
	path: "/admin/hosts/images",
	tag: "hosts",
	summary: "List base images",
	description: describe(
		"Kantel's base images as the index its build publishes them: each image's latest version on the `stable` channel,",
		"its newest versions and what their CVE scans found, and the templates built on them. An index that can't be read",
		"is answered as `error`, with no images.",
		SUPER_ADMIN,
		IMAGE_PATCHING,
	),
	answer: { status: 200, description: "The base images.", schema: BaseImageList },
	errors: ["forbidden", "not_supported"],
});

export const baseImageRoutes = { listBaseImages } as const;
