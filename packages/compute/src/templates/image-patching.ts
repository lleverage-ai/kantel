/**
 * Image patching (experimental, `KANTEL_IMAGE_PATCHING=experimental`) as the service does it: the base image index as
 * last read, how far behind it a recorded base is, the bases hosts report, and the admin's list. It needs the store and
 * the deployment's index (`base-status.ts`), and keeps the last index read, as the views answer synchronously.
 */
import {
	computeRoutes,
	type computeSchema,
	type RouteDefinition,
	type RouteHandlers,
	type SignedInComputeRoutes,
} from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import { type Principal, requireScope } from "../auth.ts";
import type { ComputeService } from "../service-types.ts";
import { reportsOwn, takenHere } from "../snapshots/snapshot-refs.ts";
import { chunksOf } from "../store/sql.ts";
import type { BaseSandbox, ComputeStore } from "../store.ts";
import { messageOf } from "../util.ts";
import type { BaseImageIndex, BaseImageVersion } from "./base-images.ts";
import { type BaseImages, baseImageOf, baseStatus } from "./base-status.ts";

/** How many of each base image's versions the admin list answers, newest first. */
export const BASE_IMAGE_VERSIONS_LISTED = 10;
/** Whether `schema`, or anything in it, is the schema titled `title`. */
const includesSchema = (schema: unknown, title: string): boolean =>
	typeof schema === "object" &&
	schema !== null &&
	((schema as { readonly title?: unknown }).title === title ||
		Object.values(schema).some((part) => includesSchema(part, title)));
/** `SandboxBase`'s title in the API's schemas (`packages/api/src/compute-schema/base-images.ts`). */
const BASE_SCHEMA = "SandboxBase";
/**
 * The routes whose answers carry a sandbox's or snapshot's `base`, by their schemas, which read the base image index
 * first. `listBaseImages` reads it itself, to say why it couldn't.
 */
export const baseRoutes = (): readonly string[] =>
	Object.values<RouteDefinition>(computeRoutes)
		.filter(({ answer, otherAnswers = [] }) =>
			[answer, ...otherAnswers].some(({ schema }) => includesSchema(schema, BASE_SCHEMA)),
		)
		.map(({ operationId }) => operationId)
		.filter((route) => route !== "listBaseImages");
/** A base a host may report: a host images version (such as host-images-20261104.812) or an image digest. */
const REPORTED_BASE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}|sha256:[0-9a-f]{64})$/;

type Handlers = RouteHandlers<SignedInComputeRoutes, Principal>;

export interface ImagePatchingOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	/** Kantel's base image index. Absent, image patching is off. */
	readonly baseImages?: BaseImages;
}

export interface ImagePatching extends Pick<ComputeService, "recordBases"> {
	readonly handlers: Pick<Handlers, "listBaseImages">;
	/** Reads the index again, for the views and `lastIndex`. */
	refreshBase(): Promise<void>;
	/** The index as last read. */
	lastIndex(): BaseImageIndex | undefined;
	requireImagePatching(): BaseImages;
	baseView(base: string | undefined): computeSchema.SandboxBase | undefined;
	/** Has the routes that answer a `base` read the index first (`baseRoutes`). */
	readFirst(handlers: Handlers): void;
}

export function createImagePatching(options: ImagePatchingOptions): ImagePatching {
	const { store, now } = options;
	/**
	 * The base image index as last read (image patching on), for the views, which answer synchronously: the routes that
	 * answer sandboxes or snapshots read it first (`baseRoutes`). One that fails to read keeps the last one read.
	 */
	let baseIndex: BaseImageIndex | undefined;
	const refreshBase = async (): Promise<void> => {
		if (options.baseImages === undefined) return;
		baseIndex = (await options.baseImages.index().catch(loggedAs("reading the base image index"))) ?? baseIndex;
	};
	const requireImagePatching = (): BaseImages => {
		if (options.baseImages === undefined) {
			throw new KantelError("not_supported", "Image patching is off on this deployment (KANTEL_IMAGE_PATCHING)");
		}
		return options.baseImages;
	};
	/** How far behind a recorded base is, while image patching is on and the index knows its image. */
	const baseView = (base: string | undefined): computeSchema.SandboxBase | undefined =>
		options.baseImages === undefined || baseIndex === undefined || base === undefined
			? undefined
			: baseStatus(baseIndex, baseImageOf(base), base, now());

	/** A version of a base image as the admin list answers it: what the index says of it, its commit left out. */
	const baseVersionView = (version: BaseImageVersion): computeSchema.BaseImageVersion => ({
		version: version.version,
		digest: version.digest,
		builtAt: version.builtAt,
		signed: version.signed,
		...(version.reason === undefined ? {} : { reason: version.reason }),
		...(version.scan === undefined
			? {}
			: {
					scan: {
						scanner: version.scan.scanner,
						scannedAt: version.scan.scannedAt,
						counts: { ...version.scan.counts },
						fixable: { ...version.scan.fixable },
						findings: version.scan.findings.map((finding) => ({
							id: finding.id,
							severity: finding.severity,
							package: finding.package,
							installed: finding.installed,
							...(finding.fixed === undefined ? {} : { fixed: finding.fixed }),
							...(finding.title === undefined ? {} : { title: finding.title }),
						})),
					},
				}),
	});

	const handlers: ImagePatching["handlers"] = {
		listBaseImages: async (principal) => {
			const baseImages = requireImagePatching();
			requireScope(principal, "hosts:admin");
			let index: BaseImageIndex | undefined;
			let error: string | undefined;
			try {
				index = await baseImages.index();
			} catch (failure) {
				error = messageOf(failure);
			}
			return {
				images: (index?.images ?? []).map((image) => {
					const head = image.channels.stable;
					const latest = head === undefined ? undefined : image.versions.find((version) => version.digest === head);
					return {
						name: image.name,
						repository: image.repository,
						channel: "stable" as const,
						...(latest === undefined ? {} : { latest: baseVersionView(latest) }),
						// The index keeps them newest first.
						versions: image.versions.slice(0, BASE_IMAGE_VERSIONS_LISTED).map(baseVersionView),
					};
				}),
				// Templates and their bases come with the templates feature; none until then.
				templates: [],
				indexUrl: baseImages.indexUrl,
				...(index === undefined ? {} : { generatedAt: index.generatedAt }),
				...(error === undefined ? {} : { error }),
			};
		},
	};

	/**
	 * With image patching on, the routes that answer sandboxes or snapshots read the base image index first, so their
	 * views (which answer synchronously) say how far behind each base is. The gateway caches the index; this only asks.
	 */
	function readFirst(handlers: Handlers): void {
		if (options.baseImages !== undefined) {
			const wrapped = handlers as unknown as { [route: string]: (...args: never[]) => Promise<unknown> };
			for (const route of baseRoutes()) {
				const handler = wrapped[route];
				if (handler === undefined) continue;
				wrapped[route] = async (...args) => {
					await refreshBase();
					return handler(...args);
				};
			}
		}
	}

	return {
		handlers,
		refreshBase,
		lastIndex: () => baseIndex,
		requireImagePatching,
		baseView,
		readFirst,

		async recordBases(hostId, reports) {
			const valid = (base: unknown): base is string => typeof base === "string" && REPORTED_BASE.test(base);
			// A report replaces what the record has when the record has no base, or when the host says it put the sandbox on
			// this base after the time the record has (a boot whose answer was lost); one from before never does.
			const newer = (current: Pick<BaseSandbox, "base" | "baseAt">, base: string, at: number | undefined) =>
				current.base === undefined || (at !== undefined && current.base !== base && at > (current.baseAt ?? 0));
			const reportedSandboxes = new Map<string, { readonly base: string; readonly at: number | undefined }>();
			for (const { sandboxId, base, baseAt } of reports.sandboxes ?? []) {
				if (typeof sandboxId !== "string" || !valid(base)) continue;
				const at = typeof baseAt === "number" && Number.isFinite(baseAt) && baseAt > 0 ? baseAt : undefined;
				const previous = reportedSandboxes.get(sandboxId);
				if (previous === undefined || (at !== undefined && previous.base !== base && at > (previous.at ?? 0))) {
					reportedSandboxes.set(sandboxId, { base, at });
				}
			}
			// Sandboxes read in bounded chunks with only the base fields, skipping full payloads when nothing changed.
			for (const chunk of chunksOf([...reportedSandboxes.keys()])) {
				for (const sandbox of await store.sandboxBases(chunk)) {
					const report = reportedSandboxes.get(sandbox.id);
					if (
						report === undefined ||
						sandbox.hostId !== hostId ||
						sandbox.state === "deleted" ||
						sandbox.state === "deleting" ||
						!newer(sandbox, report.base, report.at)
					) {
						continue;
					}
					const { base, at } = report;
					// Decided again on the record as it is when written (the SQL store's conditional update reruns it): a boot
					// that recorded a later base meanwhile wins.
					await store.sandboxes.update(sandbox.id, (current) =>
						current.hostId === hostId &&
						newer(current, base, at) &&
						current.state !== "deleted" &&
						current.state !== "deleting"
							? { ...current, base, baseAt: at ?? 0 }
							: undefined,
					);
				}
			}
			// Snapshots by their ref, looked up in indexed chunks rather than scanning the whole snapshots kind on reconnect.
			const reported = new Map<string, string>();
			for (const { ref, base } of reports.snapshots ?? []) {
				if (typeof ref !== "string" || !reportsOwn(hostId, ref) || !valid(base)) continue;
				reported.set(ref, base);
			}
			if (reported.size === 0) return;
			// Keep each `IN (...)` lookup within Cloudflare SQLite/D1's 100 bind-parameter limit.
			for (const chunk of chunksOf([...reported.keys()])) {
				for (const snapshot of await store.snapshots.list(undefined, { ref: chunk })) {
					const base = takenHere(hostId, snapshot) ? reported.get(snapshot.ref) : undefined;
					if (base === undefined || snapshot.base !== undefined) continue;
					const { ref } = snapshot;
					await store.snapshots.update(snapshot.id, (current) =>
						current.ref === ref && current.base === undefined ? { ...current, base } : undefined,
					);
				}
			}
		},
	};
}
