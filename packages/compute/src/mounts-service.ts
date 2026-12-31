/**
 * Mounts' part of the compute service (experimental, `KANTEL_MOUNTS=experimental`): bundles (`bundle-records.ts`), bucket
 * sources (`bucket-sources.ts`), a sandbox's mounts as its create names them, signed file URLs and archive extraction
 * (`file-urls.ts`), and what a host asks for (a bundle's tar, a bucket source's credentials). `service.ts` makes one when
 * the deployment turned mounts on, and answers `not_supported` for all of it when not.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError, MOUNTS_OFF, mountPathsProblem } from "@kantel/contracts";
import type { Principal } from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import { createBucketSources } from "./bucket-sources.ts";
import { bundleKey, createBundles } from "./bundle-records.ts";
import { createFileUrls } from "./file-urls.ts";
import { createMountSources } from "./mount-sources.ts";
import { pendingMounts } from "./mount-statuses.ts";
import type { MountsOptions } from "./mounts.ts";
import type { Sealer } from "./secrets.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import { resolvePath } from "./util.ts";

type MountRoutes =
	| "refreshSandboxMounts"
	| "createUploadUrl"
	| "createDownloadUrl"
	| "extractArchive"
	| "uploadBundle"
	| "listBundles"
	| "getBundle"
	| "deleteBundle"
	| "createBucketSource"
	| "listBucketSources"
	| "getBucketSource"
	| "setBucketSourceCredentials"
	| "deleteBucketSource";

export type MountHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, MountRoutes>;

/** What the mounts part needs of the service. */
export interface MountsDeps {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly options: MountsOptions;
	readonly now: () => number;
	readonly sealer: () => Sealer;
	/** The control plane's public URL, with no trailing slash, for a request. */
	readonly publicUrl: (request: Request) => string;
	/** The API's base path, such as `/v1`, with no trailing slash: where the file URL route is served. */
	readonly apiBasePath: string;
	/** The sandbox, if `principal` may use it with `scope` (`not_found` otherwise). */
	readonly sandboxFor: (
		principal: Principal,
		sandboxId: string,
		scope: computeSchema.ApiKeyScope,
	) => Promise<{ readonly sandbox: StoredSandbox }>;
	/** The sandbox, as just read, once its queued work ends, refused (`conflict`) unless it is running. */
	readonly requireRunning: (principal: Principal, read: StoredSandbox) => Promise<StoredSandbox>;
	/** `requireRunning` (a starting sandbox waited for) for a call a signed file URL authorises, with no principal. */
	readonly requireRunningByToken: (sandboxId: string) => Promise<StoredSandbox>;
	/** Whoever made a file URL (`encodeGrantee`'s text), as they are now; undefined once they may no longer act. */
	readonly granteePrincipal: (grantee: string) => Promise<Principal | undefined>;
	/** Does `work` once for the call's `Idempotency-Key` and request, answering a retry the first answer (`idempotency.ts`). */
	/**
	 * Whether an account still takes new records: it exists, and no account deletion holds it (`holdAccount` in the
	 * service). An upload asks once its bundle is published, so one that overlaps a deletion is found or refused.
	 */
	readonly accountOpen: (accountId: string) => Promise<boolean>;
	readonly once: <T>(
		principal: Principal,
		operation: string,
		input: { readonly body?: unknown; readonly idempotencyKey?: string },
		work: () => Promise<T>,
	) => Promise<T>;
}

export function createMounts(deps: MountsDeps) {
	const { store, backend } = deps;
	const sources = createMountSources(deps);
	const { claimed, holdRecord } = sources;
	const bundles = createBundles(deps, sources);
	const bucketSources = createBucketSources(deps, sources);
	const fileUrls = createFileUrls(deps);

	const handlers: MountHandlers = {
		...bundles.handlers,
		...bucketSources.handlers,
		...fileUrls.handlers,

		// What the sandbox shows of its buckets after the call: never an older listing passed off as current, so a
		// caller that changed a bucket (a skill published) knows the sandbox has the change before it uses it.
		refreshSandboxMounts: async (principal, { params, body }) => {
			const { sandbox } = await deps.sandboxFor(principal, params.sandboxId, "sandboxes:write");
			const path = body.path === undefined ? undefined : resolvePath(body.path);
			const mounts = sandbox.mounts ?? [];
			if (path !== undefined) {
				const mount = mounts.find((candidate) => candidate.path === path);
				if (mount === undefined) throw new KantelError("not_found", `The sandbox has no mount at ${path}`);
				if (mount.source.kind === "bundle") {
					throw new KantelError(
						"invalid",
						`The mount at ${path} is a bundle, which never changes: mount another digest for other files`,
					);
				}
				if (mount.source.kind === "manifest") {
					throw new KantelError(
						"invalid",
						`The mount at ${path} is a manifest, which never changes: mount another manifest for other files`,
					);
				}
			}
			const buckets = mounts.filter(
				(mount) => mount.source.kind === "bucket" && (path === undefined || mount.path === path),
			);
			if (buckets.length === 0) return { items: [] };
			if (backend.refreshMounts === undefined) {
				throw new KantelError("not_supported", "This deployment's sandboxes can't refresh their mounts");
			}
			const running = await deps.requireRunning(principal, sandbox);
			const answered = new Map((await backend.refreshMounts(running.id, path)).map((status) => [status.path, status]));
			// Every mount asked about must come back refreshed: never a stored status standing in for one the backend
			// didn't answer (a mount its host never had, say, from before it could mount buckets).
			const items: computeSchema.RefreshedMount[] = [];
			const stale: string[] = [];
			for (const mount of buckets) {
				const status = answered.get(mount.path);
				if (status === undefined) {
					stale.push(`${mount.path}: its host didn't refresh it`);
				} else if (status.status !== "ready" || status.listedAt === undefined) {
					stale.push(`${mount.path}: ${status.error ?? `it is ${status.status}, with no new listing`}`);
				} else {
					items.push({
						path: mount.path,
						source: { ...mount.source },
						status: status.status,
						...(status.objects === undefined ? {} : { objects: status.objects }),
						listedAt: status.listedAt,
					});
				}
			}
			if (stale.length > 0) {
				throw new KantelError("unavailable", `Couldn't bring the sandbox's mounts up to date: ${stale.join("; ")}`);
			}
			return { items };
		},
	};

	return {
		handlers,
		forgetBundle: bundles.forgetBundle,
		bundleForHost: bundles.bundleForHost,
		bucketSourceForHost: bucketSources.bucketSourceForHost,
		serveFileUrl: fileUrls.serveFileUrl,

		/**
		 * A create's (or a fork's) mounts, checked: their paths, and that each source is the account's. microVMs only.
		 * Answers them `pending`, as the sandbox keeps them until its backend says.
		 */
		async checkCreate(
			accountId: string,
			type: computeSchema.SandboxType,
			mounts: readonly computeSchema.Mount[] | undefined,
		): Promise<computeSchema.SandboxMount[] | undefined> {
			if (mounts === undefined || mounts.length === 0) return undefined;
			if (type !== "microvm") {
				throw new KantelError(
					"not_supported",
					"Mounts are for microVMs: an isolate has no filesystem a host can mount into",
				);
			}
			const problem = mountPathsProblem(mounts.map((mount) => mount.path));
			if (problem !== undefined) throw new KantelError("invalid", problem);
			for (const mount of mounts) {
				if (mount.source.kind === "bundle") {
					const bundle = await store.bundles.get(bundleKey(accountId, mount.source.digest));
					if (bundle === undefined || claimed(bundle)) {
						throw new KantelError("not_found", `No bundle ${mount.source.digest} in the account (upload it first)`);
					}
				} else {
					// A bucket or manifest mount: its files come through a bucket source, which must be the account's.
					const source = await store.bucketSources.get(mount.source.bucketSourceId);
					if (source === undefined || source.accountId !== accountId || claimed(source)) {
						throw new KantelError("not_found", `No bucket source ${mount.source.bucketSourceId} in the account`);
					}
					if (mount.source.kind === "bucket" && mount.source.prefix.startsWith("/")) {
						throw new KantelError("invalid", "A bucket mount's prefix is a key prefix: it doesn't start with /");
					}
				}
			}
			return pendingMounts(mounts.map((mount) => ({ ...mount, status: "pending" })));
		},

		/**
		 * Called once a sandbox mounting sources is stored (a create's, or a fork's), before it is booted: refuses
		 * (`conflict`) when one of its sources was deleted since `checkCreate`, or is being, so the caller forgets the
		 * sandbox. A delete counts the sandboxes mounting a source only after claiming it (`deleteUnlessMounted`), so a
		 * sandbox this lets through is one any later delete counts.
		 */
		async holdSources(sandbox: StoredSandbox): Promise<void> {
			for (const mount of sandbox.mounts ?? []) {
				if (mount.source.kind === "bundle") {
					const bundle = await holdRecord(store.bundles, bundleKey(sandbox.accountId, mount.source.digest));
					if (bundle === undefined) {
						throw new KantelError("conflict", `The bundle ${mount.source.digest} was deleted as the sandbox was made`);
					}
				} else {
					const source = await holdRecord(store.bucketSources, mount.source.bucketSourceId);
					if (source === undefined || source.accountId !== sandbox.accountId) {
						throw new KantelError(
							"conflict",
							`The bucket source ${mount.source.bucketSourceId} was deleted as the sandbox was made`,
						);
					}
				}
			}
		},
	};
}

export type Mounts = ReturnType<typeof createMounts>;

/** What a mounts route answers with mounts off. */
async function mountsOff(): Promise<never> {
	throw new KantelError("not_supported", MOUNTS_OFF);
}

const MOUNTS_OFF_HANDLERS: MountHandlers = {
	refreshSandboxMounts: mountsOff,
	createUploadUrl: mountsOff,
	createDownloadUrl: mountsOff,
	extractArchive: mountsOff,
	uploadBundle: mountsOff,
	listBundles: mountsOff,
	getBundle: mountsOff,
	deleteBundle: mountsOff,
	createBucketSource: mountsOff,
	listBucketSources: mountsOff,
	getBucketSource: mountsOff,
	setBucketSourceCredentials: mountsOff,
	deleteBucketSource: mountsOff,
};

/** What the service answers of mounts with them off. */
export const NO_MOUNTS: Pick<Mounts, "handlers" | "bundleForHost" | "bucketSourceForHost" | "serveFileUrl"> = {
	handlers: MOUNTS_OFF_HANDLERS,
	bundleForHost: async () => undefined,
	bucketSourceForHost: async () => undefined,
	serveFileUrl: mountsOff,
};
