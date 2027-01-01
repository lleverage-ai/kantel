/**
 * The longest request body each of the API's routes takes. The API reads no more, and a gateway asks here too, to refuse
 * a longer one before it reaches the API.
 */
import { computeRoutes, pathPattern } from "@kantel/api";
import { MAX_WEBHOOK_BYTES } from "./runners/runner-webhooks.ts";

/** The longest body a compute route reads: a 1 MiB file in base64, with room for the rest. */
export const COMPUTE_BODY_LIMIT = 2 * 1024 * 1024;
/** The path of a signed file URL, under the API's base path: `/v1/file-urls/{token}`. */
export const FILE_URL_PATH = "/file-urls";
/** A signed file URL's path under the base path: its token is one path segment. */
export const FILE_URL = new RegExp(`^${FILE_URL_PATH}/([A-Za-z0-9_-]+)$`);
/** A GitHub App's webhook for a runner integration: no sign-in, its signature is the check (`githubWebhook`). */
export const GITHUB_WEBHOOK = /^\/github-runners\/(ghr_[a-z0-9]+)\/webhook$/;

/** The routes whose bodies are files: a bundle's tar, an archive, a part of a file. */
const FILE_ROUTES = Object.values(computeRoutes)
	.filter((route) => "rawBody" in route)
	.map((route) => ({ method: route.method as string, pattern: pathPattern(route.path) }));

/**
 * The longest body `method` may send to `path` (under the API's base path). `Infinity` where the body is a file: its
 * route reads it as a stream, holds none of it, and stops at a limit of its own.
 */
export function bodyLimit(method: string, path: string): number {
	if (method === "PUT" && FILE_URL.test(path)) return Number.POSITIVE_INFINITY;
	if (FILE_ROUTES.some((route) => route.method === method && route.pattern.test(path))) return Number.POSITIVE_INFINITY;
	return GITHUB_WEBHOOK.test(path) ? MAX_WEBHOOK_BYTES : COMPUTE_BODY_LIMIT;
}
