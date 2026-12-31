/**
 * Templates (experimental, `KANTEL_TEMPLATES=experimental`): how a platform defines a microVM profile, versioned, and
 * the template snapshots built from each version, a cache of machines booted once with their setup run.
 *
 * A template snapshot is keyed by its cache key (`templateCacheKey`): the template's version, its base's digest, and the
 * guest kernel, Firecracker, vCPUs and memory it was built for. Its vCPUs and memory are the template's resources, the
 * shape its sandboxes ask for by default, which a fresh boot from it gets too. `reconcile` wants one per distinct runtime
 * among the hosts the template's account may use that can make that shape, builds each missing one in the background,
 * marks one no longer wanted `stale` (still used while its replacement builds) and discards it once a newer ready one
 * of the template's current rebuild exists for its runtime or host. A failed build isn't tried again until its key
 * changes or the template is rebuilt; one its host had no room for is tried again by the next reconcile. A create from a
 * template asks for one shape (`sandboxMachine`: the template's resources, or the create's own `resources` or size),
 * whichever way it starts: from its newest ready (or stale) snapshot for the same version, runtime, vCPUs and memory, on
 * the host that holds it (or, that host full, booting fresh on another), and otherwise booting fresh on a host that
 * can, where the backend boots the template's base image and runs its setup in the new machine. A shape other than the
 * template's has no snapshot, so it boots fresh.
 *
 * A template's image is Kantel's base (`kantel-base`) by default: a channel of a base image the deployment's
 * super-admin published (`publishTemplateBase`), or a digest one of that image's channels published, or the default
 * channel unpublished (each host's own sandbox image), which hosts pull by digest from their operator's registry and the
 * setup script customises in the machine. Or it is a custom image: a `dockerfile` (no build context; `FROM
 * $KANTEL_BASE` is the base) or an `image` reference. Only a host that builds custom images (`customImages`) builds
 * one, in an isolated build microVM whose sole way out is the sandbox egress proxy, under the template's grants and its
 * operator's registries, never on the host's Docker; it keeps the root filesystem made, and boots it for the
 * template's sandboxes there, as only a host with a copy of the entry does elsewhere (below). Its key has its source (the Dockerfile's digest, or the
 * reference) from the claim, and the image's digest once the build named it (`key.imageDigest`, which `keyHash` then
 * covers; a reconcile wants the entry by the hash it was claimed under, `claimHash`). An entry is built once: a new
 * digest comes only with a new entry, of a new version or a rebuild, which builds or pulls the image again.
 *
 * Deleting a template, or its account, retires it: it is marked retired first (gone to every caller and build from
 * then), then every cache entry is thrown away and its versions go, and its record last, so a sweep finishes a
 * retirement cut short; a build still running when it went throws its result away.
 *
 * An entry's snapshot ID and host are its bytes' name: set when it is claimed, never changed once its build is asked
 * of its host, and never given to another build (a build whose gateway died is thrown away, and its key built again
 * as a new entry, `claim`). Thrown away, an entry is kept `deleting` until its host has deleted its bytes (by `ref`, or
 * by its ID when its build never answered, which may have made them all the same), and every sweep tries again
 * meanwhile, whether its template is still there or not. That is the one way any entry's bytes go, and the one way an
 * entry's record goes, once its bytes have and its template has too (`cleanUp`).
 *
 * Template snapshots are not user snapshots: they are kept in `store.templateSnapshots` and their bytes are deleted
 * with `backend.deleteTemplateSnapshot`. Nothing here reads or writes `store.snapshots` or calls `backend.deleteSnapshot`.
 *
 * A pool's hosts share a template's build (docs/design/disk-store.md, "Phase 3 notes"): once an entry is ready and a host
 * holds it (the catalogue's `template` holders, from hosts' reports), each other host in its pool on its runtime that
 * takes copies (`takesCopies`: it syncs templates, in a pool with sync on) is asked to build it too, under the same ID. A
 * host fetches it from a peer whose copy restores on its CPU and runtime rather than booting it, and builds its own when
 * none has one. A custom image's copy is over only the entry's image (`TemplateBuildSpec.copy`, of a host with
 * `template-image-copies`): its root filesystem fetched from a peer under the entry's `rootfsKey`, with the digest its key
 * covers, never built or pulled again, which might give another digest; with no peer holding it the copy fails. So a host
 * with a copy holds the entry's image as its own host does. A create then starts from the snapshot on any host with a
 * copy that restores there (`snapshotHosts`), so the pool's hosts fill by fullness rather than the first builder first;
 * a custom image's boots fresh only on a host holding its image (`startCustom`). Thrown away, an entry's copies are deleted with its
 * bytes; a copy of an entry gone or thrown away (one that finished after its entry went) is deleted by the sweep.
 *
 * This module puts templates together from their parts: `template-routes.ts` (the API), `template-specs.ts` and
 * `template-bases.ts` (what a template asks for), `template-cache.ts` (what is built, kept and retired),
 * `template-builds.ts` and `template-cleanup.ts` (how an entry is built, and how it goes), `template-starts.ts` (how a
 * sandbox starts from one), `template-fleet.ts` (the hosts they are built for) and `template-records.ts` (what their
 * records say).
 */

import type { computeSchema } from "@kantel/api";
import type { Principal } from "./auth.ts";
import type { BackendEgress, SandboxBackend } from "./backend.ts";
import type { ComputeStore } from "./store.ts";
import { createTemplateBases } from "./template-bases.ts";
import { createTemplateBuilds } from "./template-builds.ts";
import { createTemplateCache, type TemplateCache } from "./template-cache.ts";
import type { TemplateChanges } from "./template-changes.ts";
import { createTemplateCleanup } from "./template-cleanup.ts";
import { createTemplateFleet } from "./template-fleet.ts";
import { type Actor, createTemplateRoutes, type TemplateRoutes } from "./template-routes.ts";
import { createTemplateSpecs, type GrantInput } from "./template-specs.ts";
import { createTemplateStarts, type TemplateStarts } from "./template-starts.ts";
import type { GatewayWork } from "./work.ts";

export {
	TEMPLATE_BUILD_RETRY_MS,
	TEMPLATE_COPY_RETRY_MS,
	TEMPLATE_IMAGE_COPIES_FEATURE,
	TEMPLATE_SYNC_FEATURE,
} from "./template-builds.ts";
export { TEMPLATE_RECONCILE_SAFETY_MS } from "./template-cache.ts";
export {
	DEFAULT_TEMPLATE_BASE,
	DEFAULT_TEMPLATE_RESOURCES,
	TEMPLATE_BUILD_LEASE_MS,
	type TemplateCacheKeyHash,
	templateBaseId,
	templateBootImage,
	templateCacheKey,
	templateSnapshotId,
	templateVersionId,
} from "./template-records.ts";
export {
	MAX_TEMPLATE_BASE_HISTORY,
	TEMPLATES_OFF,
	type TemplateHandlers,
	templateSnapshotView,
} from "./template-routes.ts";
export type { TemplateStart } from "./template-starts.ts";

export interface TemplateServiceOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** Told as what templates are built from and for changes, by the host registry as well. */
	readonly changes: TemplateChanges;
	/** `KANTEL_TEMPLATES=experimental`. Off, every template route and a create naming a template answer `not_supported`. */
	readonly enabled: boolean;
	/** Runs work in the background, tracked so the service's `idle()` waits for it. */
	readonly keepGoing: GatewayWork["keepGoing"];
	/**
	 * The hosts an account's template may be built on: connected, not draining, running microVMs, which it may use (its
	 * own when it has any, else the shared ones `userId` may use), each with its pool. Empty when there are none.
	 */
	readonly buildHosts: (
		accountId: string,
		userId: string,
	) => Promise<readonly { readonly id: string; readonly poolId?: string }[]>;
	/**
	 * Whether a host takes copies of its pool's template snapshots now: it is in its pool's mesh, with the pool's sync on.
	 * Absent: none does, and each entry is only on the host that built it.
	 */
	readonly takesCopies?: (hostId: string) => boolean;
	/** A build's egress: the account's proxy settings and the template's grants. */
	readonly buildEgress: (
		accountId: string,
		grants: readonly computeSchema.EgressGrant[],
	) => Promise<BackendEgress | undefined>;
	/** Checks grants as given, keeping their well-formed IDs and making the rest. */
	readonly normaliseGrants: (grants: readonly GrantInput[]) => computeSchema.EgressGrant[];
	/** Refuses a variable's name that isn't one, or is Kantel's own. */
	readonly checkVariableName: (name: string) => void;
	/** Refuses resources a microVM can't ask for (`checkShape`): a template's sandboxes ask for them. */
	readonly checkResources: (resources: computeSchema.TemplateResources) => void;
	readonly actorOf: (principal: Principal) => Actor;
	/** Does `work` once for the call's `Idempotency-Key` and request, answering a retry the first answer (`idempotency.ts`). */
	readonly once: <T>(
		principal: Principal,
		operation: string,
		input: { readonly params?: unknown; readonly body?: unknown; readonly idempotencyKey?: string },
		work: () => Promise<T>,
	) => Promise<T>;
}

export interface TemplateService
	extends TemplateRoutes,
		TemplateStarts,
		Pick<TemplateCache, "markDirty" | "reconcileAll"> {
	/** Whether templates are on with a backend that has them. */
	readonly enabled: boolean;
	/**
	 * Retires every template of an account being deleted: their records, versions and cache entries (their bytes through
	 * `deleteTemplateSnapshot`, never a user snapshot's). Whether templates are on or not, so none are left behind.
	 */
	retireAccount(accountId: string): Promise<void>;
}

/** The templates, their versions, their snapshot cache and the base channels, over the store and the backend. */
export function createTemplateService(options: TemplateServiceOptions): TemplateService {
	const { store, backend, now } = options;
	const supported =
		options.enabled &&
		backend.templateRuntimes !== undefined &&
		backend.buildTemplate !== undefined &&
		backend.deleteTemplateSnapshot !== undefined;

	const { keepGoing, buildHosts, buildEgress, normaliseGrants, checkVariableName, checkResources, actorOf, once } =
		options;
	const copies = options.takesCopies === undefined ? {} : { takesCopies: options.takesCopies };
	const hosts = createTemplateFleet({ backend, buildHosts });
	const bases = createTemplateBases({ store });
	const specs = createTemplateSpecs({ normaliseGrants, checkVariableName, checkResources });
	const cleanup = createTemplateCleanup({ store, backend, now });
	const builds = createTemplateBuilds({
		store,
		backend,
		now,
		keepGoing,
		...copies,
		buildEgress,
		normaliseGrants,
		cleanup,
	});
	const cache = createTemplateCache({
		store,
		now,
		supported,
		...copies,
		fleet: hosts,
		bases,
		cleanup,
		builds,
		changes: options.changes,
	});
	const routes = createTemplateRoutes({
		store,
		now,
		enabled: options.enabled,
		supported,
		actorOf,
		once,
		fleet: hosts,
		specs,
		bases,
		cleanup,
		cache,
	});
	const starts = createTemplateStarts({ store, fleet: hosts, bases, cleanup });
	const { markDirty, retire } = cache;
	const { cleanUp } = cleanup;

	return {
		...routes,
		enabled: supported,
		startFor: starts.startFor,
		reconcileAll: cache.reconcileAll,
		markDirty,
		async retireAccount(accountId) {
			markDirty();
			for (const template of await store.templates.list({ accountId })) await retire(template);
			// And every cache entry of the account's still being removed, its template gone or not and templates on or not:
			// an account deletion calls this on each of its passes, so each is a fresh try at their bytes (`cleanUp`).
			for (const entry of await store.templateSnapshots.list({ accountId })) await cleanUp(entry);
		},
	};
}
