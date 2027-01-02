/**
 * Building template snapshots: a wanted key claimed, its build run on its host in the background, and copies of it asked
 * of its pool's other hosts. It needs the entries' records, the backend's build, a build's egress, and how entries go
 * (`template-cleanup.ts`), and keeps which builds and copies this gateway is at.
 *
 * A build that ends has its template reconciled again, and a reconcile is what starts builds (`template-cache.ts`): the
 * reconcile hands itself over with each call (`Reconciler`), so neither can be made or run without the other.
 */

import type { computeSchema } from "@kantel/api";
import { isKantelError, KantelError } from "@kantel/contracts";
import type {
	BackendEgress,
	BackendHost,
	BackendShape,
	SandboxBackend,
	TemplateBuildSpec,
	TemplateRuntime,
} from "../backend.ts";
import type { ComputeStore, StoredTemplate, StoredTemplateSnapshot } from "../store.ts";
import { messageOf } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import type { ResolvedBase } from "./template-bases.ts";
import type { TemplateCleanup } from "./template-cleanup.ts";
import type { PooledRuntime } from "./template-fleet.ts";
import {
	backendImage,
	type CustomSource,
	cacheEpochOf,
	claimHashOf,
	TEMPLATE_BUILD_LEASE_MS,
	type TemplateCacheKeyHash,
	templateCacheKey,
	templateSnapshotId,
	thrownAway,
} from "./template-records.ts";
import type { GrantInput } from "./template-specs.ts";

/** A build its host had no room for (`exhausted`) is tried again by the first reconcile this long after. */
export const TEMPLATE_BUILD_RETRY_MS = 60_000;
/**
 * A copy asked of a host (`takesCopies`) isn't asked again for this long after it was made, while the host's next
 * reports bring its holding, or after it failed.
 */
export const TEMPLATE_COPY_RETRY_MS = 10 * 60_000;
/** The host feature of a host that fetches template snapshots from its peers and serves its own (`template-sync`). */
export const TEMPLATE_SYNC_FEATURE = "template-sync";
/**
 * The host feature of a host that keeps a copy of a custom image's entry to that entry's image (`template-image-copies`):
 * its root filesystem fetched from a peer, never built or pulled again.
 */
export const TEMPLATE_IMAGE_COPIES_FEATURE = "template-image-copies";

/** What a build tells of its end. */
export interface Reconciler {
	/** Notes that something reconciles depend on changed. */
	markDirty(): void;
	/** Reconciles a template after whatever reconcile of it is under way on this gateway. */
	reconcile(templateId: string): Promise<void>;
}

export interface TemplateBuildsOptions {
	readonly store: Pick<ComputeStore, "templateSnapshots">;
	readonly backend: Pick<SandboxBackend, "buildTemplate" | "deleteTemplateSnapshot">;
	readonly now: () => number;
	/** Runs work in the background, tracked so the service's `idle()` waits for it. */
	readonly keepGoing: GatewayWork["keepGoing"];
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
	readonly cleanup: Pick<TemplateCleanup, "copiesOf" | "discard" | "discardBuilt" | "setAside" | "stillThere">;
}

export interface TemplateBuilds {
	/** Whether this gateway is at any build or copy now. */
	underWay(): boolean;
	/** Claims a wanted key's entry, and starts its build as `shape` when this gateway got it. */
	claim(
		template: StoredTemplate,
		base: ResolvedBase,
		runtime: TemplateRuntime,
		wanted: TemplateCacheKeyHash,
		shape: BackendShape,
		custom: CustomSource | undefined,
		servedBy: (entry: StoredTemplateSnapshot) => boolean,
		reconciler: Reconciler,
	): Promise<void>;
	/** Asks the other hosts of a ready entry's pool, on its runtime, that take copies to build it under its ID. */
	spread(
		template: StoredTemplate,
		entry: StoredTemplateSnapshot,
		eligible: readonly PooledRuntime[],
		hosts: readonly BackendHost[],
		shape: BackendShape,
		custom: CustomSource | undefined,
		reconciler: Reconciler,
	): Promise<void>;
}

export function createTemplateBuilds(options: TemplateBuildsOptions): TemplateBuilds {
	const { store, backend, now } = options;
	const { copiesOf, discard, discardBuilt, setAside, stillThere } = options.cleanup;
	/** The template snapshots this gateway is building now, whose lease it holds. */
	const building = new Set<string>();
	/** The copies asked of hosts on this gateway now, and when each may be asked again, by `<snapshot>/<host>`. */
	const copying = new Set<string>();
	const copyAgain = new Map<string, number>();

	/**
	 * Builds a claimed entry as `shape`, in the background: `queued` → `building` → `ready` or `failed`, then
	 * reconciles again. A host with no room for it (`exhausted`, as the backend answers a host's `capacity` refusal too)
	 * leaves it `queued` and deferred, for a later reconcile to try again.
	 */
	async function build(
		template: StoredTemplate,
		entry: StoredTemplateSnapshot,
		base: ResolvedBase,
		runtime: TemplateRuntime,
		shape: BackendShape,
		custom: CustomSource | undefined,
		{ markDirty, reconcile }: Reconciler,
	): Promise<void> {
		const ours = (current: StoredTemplateSnapshot, state: StoredTemplateSnapshot["state"]) =>
			current.state === state && current.startedAt === entry.startedAt;
		building.add(entry.id);
		try {
			if (!(await stillThere(template.id))) {
				// Never started: it has no bytes, and its record goes.
				await discard(entry, (current) => ours(current, "queued"));
				return;
			}
			const started = await store.templateSnapshots.update(entry.id, (current) =>
				ours(current, "queued") ? { ...current, state: "building" } : undefined,
			);
			if (started === undefined) return;
			try {
				const built = await backend.buildTemplate(
					await buildSpecOf(template, entry, base, shape, custom, runtime.hostId, entry.keyHash),
				);
				// A custom image's key covers the digest its build made (or resolved), which its host must name, and a pinned
				// reference's must be the one it pins; without them the build failed (its bytes, deleted by its ID on its host once
				// it is set aside, never used).
				let customKey: TemplateCacheKeyHash | undefined;
				if (custom !== undefined) {
					const digest = built.imageDigest;
					if (digest === undefined || built.rootfsKey === undefined) {
						throw new KantelError("unavailable", "The host didn't say which image it built; upgrade its kantel-host");
					}
					if (custom.pinned !== undefined && digest !== custom.pinned) {
						throw new KantelError(
							"invalid",
							`The image pulled is ${digest}, not the ${custom.pinned} its reference pins`,
						);
					}
					customKey = await templateCacheKey({ ...entry.key, imageDigest: digest });
				}
				// Retired while it built (on any gateway): its result and its entry go.
				const kept = await stillThere(template.id);
				const ready = !kept
					? undefined
					: await store.templateSnapshots.update(entry.id, (current) =>
							ours(current, "building")
								? {
										...current,
										state: "ready",
										ref: built.ref,
										sizeBytes: built.sizeBytes,
										readyAt: now(),
										...(built.cpu === undefined ? {} : { cpu: { ...built.cpu } }),
										...(built.runtime === undefined ? {} : { runtime: built.runtime }),
										builtFrom: {
											...current.builtFrom,
											...(built.imageDigest === undefined ? {} : { imageDigest: built.imageDigest }),
										},
										...(customKey === undefined
											? {}
											: {
													key: customKey.key,
													keyHash: customKey.keyHash,
													claimHash: claimHashOf(current),
													...(built.rootfsKey === undefined ? {} : { rootfsKey: built.rootfsKey }),
												}),
									}
								: undefined,
						);
				// Thrown away while it built (a rebuild, the template deleted): so are its bytes.
				if (ready === undefined) await discardBuilt(entry, built);
			} catch (error) {
				const exhausted = isKantelError(error, "exhausted");
				// A failed one keeps its host: its bytes, if its build made them after all, are deleted by its ID there. One its
				// host had no room for made none, and may be claimed again for any host.
				const ended = await store.templateSnapshots.update(entry.id, (current) =>
					!ours(current, "building")
						? undefined
						: exhausted
							? { ...current, state: "queued", deferred: now() }
							: { ...current, state: "failed", error: messageOf(error) },
				);
				// Thrown away while it built: whatever it may have left on its host goes.
				if (ended === undefined) await discardBuilt(entry);
			}
		} finally {
			building.delete(entry.id);
			markDirty();
		}
		// The entries it replaces go now it is ready.
		await reconcile(template.id);
	}

	/** A build of `entry` on `hostId`, as `shape`, from `base`, under `keyHash`. */
	async function buildSpecOf(
		template: StoredTemplate,
		entry: StoredTemplateSnapshot,
		base: Pick<ResolvedBase, "image" | "digest">,
		shape: BackendShape,
		custom: CustomSource | undefined,
		hostId: string,
		keyHash: string,
	): Promise<TemplateBuildSpec> {
		const { spec } = template;
		const egress = await options.buildEgress(template.accountId, options.normaliseGrants(spec.network?.grants ?? []));
		return {
			snapshotId: entry.id,
			accountId: template.accountId,
			templateId: template.id,
			version: template.version,
			baseImage: base.image,
			baseDigest: base.digest,
			// The template's resources, which the key has: what its sandboxes ask for, and a fresh boot of them gets too.
			shape: { vcpus: shape.vcpus, memoryMb: shape.memoryMb },
			env: { ...spec.env },
			...(spec.setup === undefined ? {} : { setup: spec.setup }),
			...(custom === undefined
				? {}
				: { image: backendImage(custom.image, template.id, entry.version, cacheEpochOf(entry.id)) }),
			...(egress === undefined ? {} : { egress }),
			keyHash,
			hostId,
		};
	}

	/**
	 * Asks the other hosts of a ready entry's pool, on its runtime, that take copies (`takesCopies`, and the
	 * `template-sync` feature) to build it under its ID, once one host holds it: each fetches a copy that restores there
	 * from a peer, or builds its own. In the background, one at a time per host and entry on this gateway, and not again
	 * within `TEMPLATE_COPY_RETRY_MS` (or `TEMPLATE_BUILD_RETRY_MS` after a host had no room). A copy finished after its
	 * entry was thrown away is deleted by the sweep (`retryDeletions`).
	 */
	async function spread(
		template: StoredTemplate,
		entry: StoredTemplateSnapshot,
		eligible: readonly PooledRuntime[],
		hosts: readonly BackendHost[],
		shape: BackendShape,
		custom: CustomSource | undefined,
		{ markDirty }: Reconciler,
	): Promise<void> {
		const takesCopies = options.takesCopies;
		if (takesCopies === undefined || entry.state !== "ready" || entry.ref === undefined) return;
		// A custom image's copy is over only the entry's image: its root filesystem, fetched from a peer under the key the
		// entry's build made, with the digest its key covers, and never built or pulled again (which might give another
		// digest), so only of a host that keeps a copy to that (`template-image-copies`).
		let copy: TemplateBuildSpec["copy"];
		if (custom !== undefined) {
			if (entry.rootfsKey === undefined || entry.key.imageDigest === undefined) return;
			copy = { rootfsKey: entry.rootfsKey, imageDigest: entry.key.imageDigest };
		}
		const { poolId } = entry.key;
		if (poolId === undefined || entry.hostId === undefined) return;
		const copies = await copiesOf(entry.id);
		if (!copies.some((holder) => holder.state === "held")) return;
		const holding = new Set([entry.hostId, ...copies.map((holder) => holder.hostId)]);
		const base = { image: entry.builtFrom.baseImage, digest: entry.builtFrom.baseDigest };
		for (const runtime of eligible) {
			const hostId = runtime.hostId;
			if (holding.has(hostId) || runtime.poolId !== poolId) continue;
			if (runtime.kernel !== entry.key.kernel || runtime.firecracker !== entry.key.firecracker) continue;
			const host = hosts.find((each) => each.id === hostId);
			if (host?.features?.includes(TEMPLATE_SYNC_FEATURE) !== true || !takesCopies(hostId)) continue;
			if (copy !== undefined && host.features?.includes(TEMPLATE_IMAGE_COPIES_FEATURE) !== true) continue;
			const key = `${entry.id}/${hostId}`;
			if (copying.has(key) || (copyAgain.get(key) ?? 0) > now()) continue;
			copying.add(key);
			options.keepGoing(
				(async () => {
					try {
						// Under the hash it was claimed and built under, which its bytes on its first host record.
						const built = await backend.buildTemplate({
							...(await buildSpecOf(template, entry, base, shape, custom, hostId, claimHashOf(entry))),
							...(copy === undefined ? {} : { copy }),
						});
						copyAgain.set(key, now() + TEMPLATE_COPY_RETRY_MS);
						// A copy that says it is over another image (a host that didn't keep to `copy`) is deleted: no create may
						// start from it as the entry.
						if (copy !== undefined && (built.imageDigest !== copy.imageDigest || built.rootfsKey !== copy.rootfsKey)) {
							await backend.deleteTemplateSnapshot({ snapshotId: entry.id, hostId, ref: built.ref });
						}
					} catch (error) {
						copyAgain.set(
							key,
							now() + (isKantelError(error, "exhausted") ? TEMPLATE_BUILD_RETRY_MS : TEMPLATE_COPY_RETRY_MS),
						);
					} finally {
						copying.delete(key);
						markDirty();
					}
				})(),
				"template-spread",
			);
		}
	}

	/**
	 * Claims a wanted key's entry, and starts its build as `shape` when this gateway got it. Its attempts are tried in
	 * turn (`templateSnapshotId`): one thrown away is passed over, never claimed again; one missing is made; one `queued`
	 * (which has no bytes) whose lease lapsed, or deferred long enough, is claimed again in place. One `building` whose
	 * lease lapsed is taken to have died with its gateway: it is thrown away (its bytes, which its host may have made or
	 * be making, deleted by its ID there) and the key's next attempt claimed, so its ID and host stay its bytes' name.
	 *
	 * A custom image is only on the host that built it and the hosts with a copy of its entry, and nothing boots it
	 * elsewhere (`startCustom`), so a ready or stale one none of whose hosts can serve the template now (`servedBy`
	 * false: disconnected, draining, no longer one the account may use) doesn't satisfy its key: it is set aside
	 * (stale, its ID and host kept for its bytes, replaced and deleted once the next attempt is ready) and the next
	 * attempt claimed on an eligible host. A Kantel base's entry is kept whatever its host: a create boots its base
	 * fresh on another.
	 */
	async function claim(
		template: StoredTemplate,
		base: ResolvedBase,
		runtime: TemplateRuntime,
		wanted: TemplateCacheKeyHash,
		shape: BackendShape,
		custom: CustomSource | undefined,
		servedBy: (entry: StoredTemplateSnapshot) => boolean,
		reconciler: Reconciler,
	): Promise<void> {
		const at = now();
		const fresh = (id: string): StoredTemplateSnapshot => ({
			id,
			accountId: template.accountId,
			templateId: template.id,
			version: template.version,
			key: wanted.key,
			keyHash: wanted.keyHash,
			state: "queued",
			hostId: runtime.hostId,
			builtFrom: {
				baseImage: base.image,
				...(base.channel === undefined ? {} : { channel: base.channel }),
				baseDigest: base.digest,
				pinned: base.pinned,
				...custom?.builtFrom,
				kernel: runtime.kernel,
				firecracker: runtime.firecracker,
			},
			startedAt: at,
		});
		const leaseLapsed = (current: StoredTemplateSnapshot) => current.startedAt + TEMPLATE_BUILD_LEASE_MS <= at;
		const reclaimable = (current: StoredTemplateSnapshot) =>
			current.state === "queued" &&
			!building.has(current.id) &&
			(leaseLapsed(current) || (current.deferred !== undefined && current.deferred + TEMPLATE_BUILD_RETRY_MS <= at));
		const abandoned = (current: StoredTemplateSnapshot) =>
			current.state === "building" && !building.has(current.id) && leaseLapsed(current);
		for (let attempt = 0; ; ) {
			const id = templateSnapshotId(wanted.keyHash, template.cacheEpoch, attempt);
			const existing = await store.templateSnapshots.get(id);
			let claimed: StoredTemplateSnapshot | undefined;
			if (existing === undefined) {
				const made = fresh(id);
				const inserted = await store.templateSnapshots.insert(made).catch((error: unknown) => {
					// Its account has closed since the template was read, and its deletion retires the template: nothing is built
					// for it, and a pass over every template goes on to the next.
					if (isKantelError(error, "conflict")) return false;
					throw error;
				});
				claimed = inserted ? made : undefined;
			} else if (thrownAway(existing)) {
				attempt += 1;
				continue;
			} else if (
				custom !== undefined &&
				(existing.state === "ready" || existing.state === "stale") &&
				!servedBy(existing)
			) {
				// A custom image on a host that can't serve it: kept for its bytes, and built again on one that can.
				if (existing.state === "ready") await setAside(existing);
				attempt += 1;
				continue;
			} else if (existing.state === "stale") {
				// Wanted again (a host back on its old runtime): ready as it is.
				await store.templateSnapshots.update(id, (current) =>
					current.state === "stale" ? { ...current, state: "ready" } : undefined,
				);
			} else if (reclaimable(existing)) {
				claimed = await store.templateSnapshots.update(id, (current) =>
					reclaimable(current) && current.startedAt === existing.startedAt ? fresh(id) : undefined,
				);
			} else if (abandoned(existing)) {
				// Looked at again: thrown away now (by this or another gateway), or its build's answer came meanwhile.
				await discard(existing, (current) => abandoned(current) && current.startedAt === existing.startedAt);
				continue;
			}
			if (claimed !== undefined)
				options.keepGoing(build(template, claimed, base, runtime, shape, custom, reconciler), "template-build");
			return;
		}
	}

	return { underWay: () => building.size > 0 || copying.size > 0, claim, spread };
}
