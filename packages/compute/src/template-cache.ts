/**
 * The template snapshot cache kept as it is wanted: each template reconciled (what its version, base and hosts want
 * built, what is no longer wanted set aside, what is replaced thrown away) or retired, one after another on this
 * gateway, and the sweep over all of them. It needs the records, the hosts, the bases, builds and how entries go, and
 * keeps each template's queue and whether anything changed since the last clean sweep.
 */
import type { BackendShape } from "./backend.ts";
import type { ComputeStore, StoredTemplate, StoredTemplateSnapshot } from "./store.ts";
import type { TemplateBases } from "./template-bases.ts";
import {
	type Reconciler,
	TEMPLATE_IMAGE_COPIES_FEATURE,
	TEMPLATE_SYNC_FEATURE,
	type TemplateBuilds,
} from "./template-builds.ts";
import type { TemplateChanges } from "./template-changes.ts";
import type { TemplateCleanup } from "./template-cleanup.ts";
import { type Fleet, type PooledRuntime, runtimesFor, type TemplateFleet } from "./template-fleet.ts";
import {
	cacheEpochOf,
	claimHashOf,
	customSource,
	DEFAULT_TEMPLATE_RESOURCES,
	type TemplateCacheKeyHash,
	templateCacheKey,
	templateVersionId,
} from "./template-records.ts";

/** How long a settled template cache may skip full store sweeps before a safety pass runs again (multi-gateway changes). */
export const TEMPLATE_RECONCILE_SAFETY_MS = 5 * 60_000;

export interface TemplateCacheOptions {
	readonly store: Pick<ComputeStore, "accounts" | "templateSnapshots" | "templateVersions" | "templates">;
	readonly now: () => number;
	/** Whether templates are on with a backend that has them: the sweep does nothing otherwise. */
	readonly supported: boolean;
	/**
	 * Whether a host takes copies of its pool's template snapshots now: it is in its pool's mesh, with the pool's sync on.
	 * Absent: none does, and each entry is only on the host that built it.
	 */
	readonly takesCopies?: (hostId: string) => boolean;
	readonly fleet: Pick<TemplateFleet, "eligibleRuntimes" | "fleet">;
	readonly bases: Pick<TemplateBases, "resolveBase">;
	readonly cleanup: Pick<TemplateCleanup, "copiesOf" | "discard" | "retryDeletions" | "setAside">;
	readonly builds: TemplateBuilds;
	readonly changes: TemplateChanges;
}

export interface TemplateCache {
	/** Notes that something template reconciliation depends on (hosts, pools, holdings, templates) changed. */
	markDirty(): void;
	/** Reconciles a template's cache after whatever reconcile of it is under way on this gateway. */
	reconcile(templateId: string, given?: Fleet): Promise<void>;
	/** Retires a template, after whatever of it is under way on this gateway. */
	retire(template: StoredTemplate): Promise<void>;
	/**
	 * Reconciles every template's cache: what the sweep runs, which notices hosts' runtimes changing, and tries again the
	 * template snapshot deletions still `deleting`. Skips store reads when nothing it depends on changed since the last
	 * clean pass, until the slow safety pass (`TEMPLATE_RECONCILE_SAFETY_MS`) falls due. A call while a pass is under way
	 * joins it.
	 */
	reconcileAll(): Promise<void>;
}

export function createTemplateCache(options: TemplateCacheOptions): TemplateCache {
	const { store, now, supported, builds } = options;
	const { eligibleRuntimes, fleet } = options.fleet;
	const { resolveBase } = options.bases;
	const { copiesOf, discard, retryDeletions, setAside } = options.cleanup;
	const { claim, spread } = builds;
	const { isDirty, markDirty, seen, version } = options.changes;
	let hasPending = false;
	let lastCleanAt = Number.NEGATIVE_INFINITY;

	/** Each template's reconciles and its retirement, one after another on this gateway. */
	const chains = new Map<string, Promise<void>>();

	async function reconcileNow(templateId: string, given?: Fleet): Promise<void> {
		const template = await store.templates.get(templateId);
		if (template === undefined) return;
		// Retiring (a retirement cut short), or its account deleted: nothing more is built for it, and what is left of it
		// goes.
		if (template.retiredAt !== undefined || (await store.accounts.get(template.accountId)) === undefined) {
			await retireNow(template.id);
			return;
		}
		const resources = template.spec.resources ?? DEFAULT_TEMPLATE_RESOURCES;
		const shape: BackendShape = { vcpus: resources.vcpus, memoryMb: resources.memoryMb };
		const hosts = given ?? (await fleet());
		const [base, eligible, custom] = await Promise.all([
			resolveBase(template.spec),
			eligibleRuntimes(template, hosts, shape),
			customSource(template.spec.image),
		]);
		const hostRuntimes = runtimesFor(eligible);
		// A custom image's ready and stale entries' copies (`spread`), by entry: the hosts in its pool that hold one, and so
		// its image.
		const copyHosts = new Map<string, string[]>();
		if (custom !== undefined) {
			for (const entry of await store.templateSnapshots.list({ templateId })) {
				if (entry.state !== "ready" && entry.state !== "stale") continue;
				const held = (await copiesOf(entry.id)).filter(
					(copy) => copy.state === "held" && copy.poolId !== undefined && copy.poolId === entry.key.poolId,
				);
				copyHosts.set(
					entry.id,
					held.map((copy) => copy.hostId),
				);
			}
		}
		// Whether a host may serve creates from an entry now, on the runtime it was built for, in the pool it was built in
		// (any, for one built before pools).
		const servesOn = (entry: StoredTemplateSnapshot, hostId: string | undefined) =>
			eligible.some(
				(runtime) =>
					runtime.hostId === hostId &&
					runtime.kernel === entry.key.kernel &&
					runtime.firecracker === entry.key.firecracker &&
					(entry.key.poolId === undefined || runtime.poolId === entry.key.poolId),
			);
		// Whether its own host or a host with a copy of it may.
		const servedBy = (entry: StoredTemplateSnapshot) =>
			servesOn(entry, entry.hostId) || (copyHosts.get(entry.id) ?? []).some((hostId) => servesOn(entry, hostId));
		// By each wanted key's hash (a custom image's as it is claimed, before its build names its digest), one for each
		// runtime in each pool; none while no host can make its shape.
		const wanted = new Map<string, { runtime: PooledRuntime; key: TemplateCacheKeyHash }>();
		for (const runtime of hostRuntimes) {
			const key = await templateCacheKey({
				templateVersion: templateVersionId(template.id, template.version),
				// An image reference doesn't use the base, so a base release never builds it again (a rebuild does).
				baseDigest: custom?.image.kind === "image" ? "" : base.digest,
				...(custom === undefined ? {} : { source: custom.source }),
				...(custom?.pinned === undefined ? {} : { imageDigest: custom.pinned }),
				kernel: runtime.kernel,
				firecracker: runtime.firecracker,
				vcpus: shape.vcpus,
				memoryMb: shape.memoryMb,
				...(runtime.poolId === undefined ? {} : { poolId: runtime.poolId }),
			});
			wanted.set(key.keyHash, { runtime, key });
		}
		// An entry of a wanted key in the template's current rebuild, whichever attempt.
		const wantedNow = (entry: StoredTemplateSnapshot) =>
			wanted.has(claimHashOf(entry)) && cacheEpochOf(entry.id) === template.cacheEpoch;
		// What is no longer wanted (another key, or an earlier rebuild's) is set aside: one ready goes stale, still used
		// until its replacement is ready; one queued, building or failed is thrown away (a build of it under way throws its
		// result away; a failed one's bytes, which its host may have made after all, are deleted by its ID), as nothing
		// would claim it again.
		for (const entry of await store.templateSnapshots.list({ templateId })) {
			if (wantedNow(entry)) continue;
			// Of a version or rebuild newer than the template as read here (an edit or rebuild on another gateway since): its
			// own reconcile's.
			if (entry.version > template.version || cacheEpochOf(entry.id) > template.cacheEpoch) continue;
			if (
				entry.state === "ready" ||
				entry.state === "queued" ||
				entry.state === "building" ||
				entry.state === "failed"
			) {
				await setAside(entry);
			}
		}
		for (const each of wanted.values())
			await claim(template, base, each.runtime, each.key, shape, custom, servedBy, reconciler);
		// A stale entry goes once a ready one wanted now (of this rebuild, so never itself) has replaced it: on its
		// runtime in its pool (its key's, else, built before pools, its host's now; any, where neither is known), or on its
		// host.
		const entries = await store.templateSnapshots.list({ templateId });
		const replacements = entries.filter((entry) => entry.state === "ready" && wantedNow(entry));
		const poolOfHost = new Map(eligible.map((runtime) => [runtime.hostId, runtime.poolId]));
		const poolOf = (entry: StoredTemplateSnapshot) =>
			entry.key.poolId ?? (entry.hostId === undefined ? undefined : poolOfHost.get(entry.hostId));
		for (const entry of entries) {
			if (entry.state !== "stale") continue;
			const replaced = replacements.some(
				(ready) =>
					ready.hostId === entry.hostId ||
					(ready.key.kernel === entry.key.kernel &&
						ready.key.firecracker === entry.key.firecracker &&
						(poolOf(entry) === undefined || poolOf(ready) === poolOf(entry))),
			);
			if (replaced) await discard(entry);
		}
		// Each ready entry wanted now, on the other hosts of its pool and runtime.
		let pendingSpread = false;
		for (const entry of replacements) {
			await spread(template, entry, eligible, hosts.hosts, shape, custom, reconciler);
			if (options.takesCopies !== undefined && entry.key.poolId !== undefined && entry.hostId !== undefined) {
				const copies = await copiesOf(entry.id);
				const holding = new Set([entry.hostId, ...copies.map((holder) => holder.hostId)]);
				const needsMore = eligible.some((runtime) => {
					if (holding.has(runtime.hostId) || runtime.poolId !== entry.key.poolId) return false;
					if (runtime.kernel !== entry.key.kernel || runtime.firecracker !== entry.key.firecracker) return false;
					const host = hosts.hosts.find((each) => each.id === runtime.hostId);
					if (host?.features?.includes(TEMPLATE_SYNC_FEATURE) !== true || !options.takesCopies?.(runtime.hostId)) {
						return false;
					}
					if (custom !== undefined && host.features?.includes(TEMPLATE_IMAGE_COPIES_FEATURE) !== true) return false;
					return true;
				});
				if (needsMore) pendingSpread = true;
			}
		}
		if (
			pendingSpread ||
			entries.some(
				(entry) =>
					entry.state === "queued" ||
					entry.state === "building" ||
					entry.state === "stale" ||
					entry.state === "deleting",
			)
		) {
			hasPending = true;
		}
	}

	/** Runs a template's work after whatever of it is under way on this gateway. */
	function queue(templateId: string, work: () => Promise<void>): Promise<void> {
		const previous = chains.get(templateId) ?? Promise.resolve();
		const next = previous.then(work);
		const settled = next.then(
			() => undefined,
			() => undefined,
		);
		chains.set(templateId, settled);
		void settled.then(() => {
			if (chains.get(templateId) === settled) chains.delete(templateId);
		});
		return next;
	}

	/** Reconciles a template's cache after whatever reconcile of it is under way on this gateway. */
	const reconcile = (templateId: string, given?: Fleet): Promise<void> =>
		queue(templateId, () => reconcileNow(templateId, given));

	const reconciler: Reconciler = { markDirty, reconcile };

	/**
	 * Retires a template: marks it retired first (`retiredAt`), so it is gone to every caller and no build of it publishes
	 * a result from then on (`build`), then throws away every cache entry (`cleanUp`: an entry kept `deleting` until its
	 * bytes are gone, whatever becomes of the template, and its record gone after) and deletes every version, and its
	 * record last. Cut short, it is finished by the next sweep's reconcile of the record, still there and marked; one
	 * left with a cache entry claimed meanwhile (by a reconcile that read it before the mark) is too. Its sandboxes keep
	 * running, as they were made.
	 */
	async function retireNow(templateId: string): Promise<void> {
		const at = now();
		await store.templates.update(templateId, (current) =>
			current.retiredAt === undefined ? { ...current, retiredAt: at } : undefined,
		);
		for (const entry of await store.templateSnapshots.list({ templateId })) await discard(entry);
		for (const version of await store.templateVersions.list({ templateId })) {
			await store.templateVersions.delete(version.id);
		}
		const left = await store.templateSnapshots.list({ templateId });
		if (left.every((entry) => entry.state === "deleting")) {
			await store.templates.deleteIf(templateId, (current) => current.retiredAt !== undefined);
		}
	}

	const retire = (template: StoredTemplate): Promise<void> => queue(template.id, () => retireNow(template.id));

	/** The pass of `reconcileAll` under way, which another call joins rather than starting a second. */
	let reconciling: Promise<void> | undefined;

	function reconcileAll(): Promise<void> {
		if (!supported) return Promise.resolve();
		reconciling ??= (async () => {
			const at = now();
			const safetyDue = at - lastCleanAt >= TEMPLATE_RECONCILE_SAFETY_MS;
			const mustRun = isDirty() || hasPending || builds.underWay() || safetyDue;
			if (!mustRun) return;
			const startedVersion = version();
			hasPending = false;
			const listed = await store.templates.list();
			if (listed.length > 0) {
				const all = await fleet();
				for (const template of listed) {
					if (template.retiredAt !== undefined) hasPending = true;
					await reconcile(template.id, all);
				}
			}
			if (await retryDeletions()) hasPending = true;
			seen(startedVersion);
			if (!isDirty() && !hasPending && !builds.underWay()) lastCleanAt = now();
		})().finally(() => {
			reconciling = undefined;
		});
		return reconciling;
	}

	return { markDirty, reconcile, retire, reconcileAll };
}
