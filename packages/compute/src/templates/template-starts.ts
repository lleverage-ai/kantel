/**
 * How a sandbox made from a template starts: from which snapshot, on which hosts, or booted fresh. It needs the entries'
 * records and copies, hosts' runtimes and the template's base, and keeps nothing.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError, placementError } from "@kantel/contracts";
import { type BackendShape, memoryRestoresOn, type SandboxTemplateBoot, type TemplateRuntime } from "../backend.ts";
import type { ComputeStore, StoredHost, StoredTemplate, StoredTemplateSnapshot } from "../store.ts";
import type { ResolvedBase, TemplateBases } from "./template-bases.ts";
import type { TemplateCleanup } from "./template-cleanup.ts";
import type { TemplateFleet } from "./template-fleet.ts";
import {
	backendImage,
	type CustomSource,
	cacheEpochOf,
	DEFAULT_TEMPLATE_IMAGE,
	newestFirst,
	templateBootImage,
} from "./template-records.ts";

/** How a sandbox made from a template starts: what `createSandbox` gives the backend and records. */
export interface TemplateStart {
	/**
	 * Every host the create may use that can boot templates: the snapshot's host first, when it has room (the backend
	 * pins `boot.snapshot` to it), else the others for a fresh boot.
	 */
	readonly eligibleHosts: readonly string[];
	readonly boot: SandboxTemplateBoot;
	readonly record: computeSchema.SandboxTemplate;
	/**
	 * The sandbox's `image` (`templateBootImage`): the base its snapshot was built from when it starts from one, else the
	 * base `boot` boots fresh.
	 */
	readonly image: string;
}

export interface TemplateStartsOptions {
	readonly store: Pick<ComputeStore, "templateSnapshots">;
	readonly fleet: Pick<TemplateFleet, "runtimes">;
	readonly bases: Pick<TemplateBases, "resolveBase">;
	readonly cleanup: Pick<TemplateCleanup, "copiesOf">;
}

export interface TemplateStarts {
	/**
	 * How a sandbox made from `template` asking for `shape` (`sandboxMachine`: the template's resources, else the
	 * create's own) starts: from the newest ready (or stale) snapshot for its version, that shape's vCPUs and memory and a
	 * runtime one of `eligibleHosts` has, on that host (a fresh boot on another of them when it has no room); else a
	 * fresh boot on any of them. A shape with a disk restores a snapshot only on `restoreOn`, where given: the hosts that
	 * grow a snapshot's disk to the one asked for, or boot fresh where it is bigger (a host from before disks were chosen
	 * would copy the snapshot's disk as it is).
	 */
	startFor(
		template: StoredTemplate,
		options: {
			readonly shape: BackendShape;
			readonly eligibleHosts: readonly string[];
			readonly restoreOn?: readonly string[];
			/** Each host's pool now: a build is used only on a host still in the pool it was built in. */
			readonly hostPools?: ReadonlyMap<string, string | undefined>;
			/**
			 * Each host's CPU and runtime fingerprints: a copy of a snapshot is restored only on a host its memory restores
			 * on. Absent: no copies are used.
			 */
			readonly hostFingerprints?: ReadonlyMap<string, Pick<StoredHost, "cpuFingerprint" | "runtimeFingerprints">>;
		},
	): Promise<TemplateStart>;
}

/** What `startFor` has worked out of a template with a custom image by the time it starts one (`startCustom`). */
interface CustomStart {
	readonly shape: BackendShape;
	readonly base: ResolvedBase;
	/** The runtimes of the hosts that build custom images. */
	readonly hostRuntimes: readonly TemplateRuntime[];
	/** Every entry of the template's cache: one is offered by whichever of its hosts are in its pool now. */
	readonly entries: readonly StoredTemplateSnapshot[];
	/** The hosts the create may use, of those. */
	readonly eligibleHosts: readonly string[];
	/** Whether an entry's own host is still in the pool it was built in. */
	readonly inItsPool: (entry: StoredTemplateSnapshot) => boolean;
	/** The hosts among `among` that would restore an entry: its own, and those with a copy whose memory restores there. */
	readonly restoringHosts: (entry: StoredTemplateSnapshot, among: readonly string[]) => Promise<string[]>;
	/** The hosts among `among` with a copy of an entry, which hold its image too. */
	readonly copyHosts: (entry: StoredTemplateSnapshot, among: readonly string[]) => Promise<string[]>;
}

export function createTemplateStarts(options: TemplateStartsOptions): TemplateStarts {
	const { store } = options;
	const { runtimes } = options.fleet;
	const { resolveBase } = options.bases;
	const { copiesOf } = options.cleanup;

	async function startFor(
		template: StoredTemplate,
		start: {
			readonly shape: BackendShape;
			readonly eligibleHosts: readonly string[];
			readonly restoreOn?: readonly string[];
			/** Each host's pool now: a build is used only on a host still in the pool it was built in. */
			readonly hostPools?: ReadonlyMap<string, string | undefined>;
			readonly hostFingerprints?: ReadonlyMap<string, Pick<StoredHost, "cpuFingerprint" | "runtimeFingerprints">>;
		},
	): Promise<TemplateStart> {
		const { spec } = template;
		const { shape } = start;
		// Built in its host's pool as it is now (or before pools): a host moved since serves the old pool's build no more.
		const inItsPool = (entry: StoredTemplateSnapshot): boolean =>
			entry.key.poolId === undefined ||
			start.hostPools === undefined ||
			(entry.hostId !== undefined && start.hostPools.get(entry.hostId) === entry.key.poolId);
		// Where its snapshots may be restored: with a disk asked for, only on a host that gives it that disk from one.
		const restores = (hostId: string): boolean =>
			shape.diskGb === undefined || start.restoreOn === undefined || start.restoreOn.includes(hostId);
		const [base, allRuntimes, entries] = await Promise.all([
			resolveBase(spec),
			runtimes(),
			store.templateSnapshots.list({ templateId: template.id }),
		]);
		const custom = (spec.image ?? DEFAULT_TEMPLATE_IMAGE).kind !== "kantel-base";
		// Only hosts that can boot templates (a host from before them would boot the default image instead); a custom
		// image's, only hosts that build them.
		const hostRuntimes = custom ? allRuntimes.filter((runtime) => runtime.customImages === true) : allRuntimes;
		const booting = new Set(hostRuntimes.map((runtime) => runtime.hostId));
		const eligible = start.eligibleHosts.filter((hostId) => booting.has(hostId));
		if (eligible.length === 0) {
			throw placementError(
				"not_supported",
				"no_host_for_template",
				custom
					? "No host this sandbox may use builds templates' custom images; switch a host's templateBuilder on"
					: "No host this sandbox may use can boot templates; upgrade its kantel-host",
			);
		}
		/**
		 * The hosts among `among` that would restore an entry: its own host, built in its pool on its runtime, then each
		 * host in its pool now with a copy (a `template` holder made there) whose memory restores on it.
		 */
		const restoringHosts = async (entry: StoredTemplateSnapshot, among: readonly string[]): Promise<string[]> => {
			const out: string[] = [];
			if (
				entry.hostId !== undefined &&
				among.includes(entry.hostId) &&
				restores(entry.hostId) &&
				inItsPool(entry) &&
				hostRuntimes.some(
					(runtime) =>
						runtime.hostId === entry.hostId &&
						runtime.kernel === entry.key.kernel &&
						runtime.firecracker === entry.key.firecracker,
				)
			) {
				out.push(entry.hostId);
			}
			const { poolId } = entry.key;
			const fingerprints = start.hostFingerprints;
			if (poolId === undefined || fingerprints === undefined || start.hostPools === undefined) return out;
			for (const copy of await copiesOf(entry.id)) {
				const hostId = copy.hostId;
				if (copy.state !== "held" || out.includes(hostId) || !among.includes(hostId) || !restores(hostId)) continue;
				if (copy.poolId !== poolId || start.hostPools.get(hostId) !== poolId) continue;
				if (memoryRestoresOn(fingerprints.get(hostId), copy)) out.push(hostId);
			}
			return out;
		};
		if (custom) {
			/**
			 * The hosts among `among` with a copy of a custom image's entry, which hold its image too (a copy is over only its
			 * root filesystem): in its pool now, on its runtime. Those whose copy's memory restores there are `restoringHosts`'.
			 */
			const copyHosts = async (entry: StoredTemplateSnapshot, among: readonly string[]): Promise<string[]> => {
				const { poolId } = entry.key;
				if (poolId === undefined || start.hostFingerprints === undefined || start.hostPools === undefined) return [];
				const out: string[] = [];
				for (const copy of await copiesOf(entry.id)) {
					const hostId = copy.hostId;
					if (copy.state !== "held" || out.includes(hostId) || !among.includes(hostId)) continue;
					if (copy.poolId !== poolId || start.hostPools.get(hostId) !== poolId) continue;
					if (
						hostRuntimes.some(
							(runtime) =>
								runtime.hostId === hostId &&
								runtime.kernel === entry.key.kernel &&
								runtime.firecracker === entry.key.firecracker,
						)
					) {
						out.push(hostId);
					}
				}
				return out;
			};
			return startCustom(template, {
				shape,
				base,
				hostRuntimes,
				entries,
				eligibleHosts: eligible,
				inItsPool,
				restoringHosts,
				copyHosts,
			});
		}
		// A snapshot is the machine it was built as: only one built as this sandbox's shape will do, so a restore and a
		// fresh boot give it the same machine. Across a heterogeneous pool (for example during a rolling kernel or image
		// update), each eligible host gets the newest snapshot its runtime can restore so one host's new build never pushes
		// the other hosts back to fresh boots.
		let snapshot: StoredTemplateSnapshot | undefined;
		const snapshotHosts: string[] = [];
		const hostSnapshots: Record<string, string> = {};
		const hostSnapshotImages: Record<string, string> = {};
		for (const entry of newestFirst(
			entries.filter(
				(entry) =>
					(entry.state === "ready" || entry.state === "stale") &&
					entry.ref !== undefined &&
					entry.version === template.version &&
					entry.key.vcpus === shape.vcpus &&
					entry.key.memoryMb === shape.memoryMb,
			),
			(entry) => entry.readyAt ?? entry.startedAt,
		)) {
			const restoring = await restoringHosts(entry, eligible);
			if (restoring.length === 0) continue;
			snapshot ??= entry;
			const entryImage = templateBootImage({
				baseImage: entry.builtFrom.baseImage,
				baseDigest: entry.builtFrom.baseDigest,
			});
			for (const hostId of restoring) {
				if (hostSnapshots[hostId] !== undefined) continue;
				hostSnapshots[hostId] = entry.ref as string;
				hostSnapshotImages[hostId] = entryImage;
				snapshotHosts.push(hostId);
			}
		}
		const multiSnapshot = new Set(Object.values(hostSnapshots)).size > 1;
		const boot: SandboxTemplateBoot = {
			baseImage: base.image,
			baseDigest: base.digest,
			...(spec.setup === undefined ? {} : { setup: spec.setup }),
			...(snapshot?.ref === undefined
				? {}
				: { snapshot: snapshot.ref, snapshotHosts, ...(multiSnapshot ? { hostSnapshots, hostSnapshotImages } : {}) }),
		};
		// What it starts on: the base its snapshot was built from (a stale one's may be a release behind the channel), or the
		// resolved base a fresh boot boots. A snapshot that can't be restored boots fresh, and records `templateBootImage`.
		const image =
			snapshot === undefined
				? templateBootImage(boot)
				: templateBootImage({ baseImage: snapshot.builtFrom.baseImage, baseDigest: snapshot.builtFrom.baseDigest });
		return {
			// The hosts with the snapshot first, then the others, for a fresh boot.
			eligibleHosts: [...snapshotHosts, ...eligible.filter((hostId) => !snapshotHosts.includes(hostId))],
			boot,
			record: {
				id: template.id,
				name: template.name,
				version: template.version,
				...(snapshot === undefined ? {} : { snapshotId: snapshot.id }),
				start: snapshot === undefined ? "boot" : "snapshot",
			},
			image,
		};
	}

	/**
	 * How a sandbox made from a template with a custom image starts. A host boots one only from the root filesystem a
	 * build there made, or a copy of an entry there fetched (`spread`), so the create goes only to the hosts holding the
	 * image of the template's version its newest usable entry was built from (a rebuild's new image once one of its
	 * entries is ready): its own host, and each host with a copy of it. From that entry's snapshot when it was built as
	 * this shape, on a host that would restore it, else booting that image fresh on one of them. None yet: `unavailable`,
	 * for trying again once a build is ready.
	 */
	async function startCustom(
		template: StoredTemplate,
		{ shape, base, hostRuntimes, entries, eligibleHosts, inItsPool, restoringHosts, copyHosts }: CustomStart,
	): Promise<TemplateStart> {
		const { spec } = template;
		const image = spec.image as CustomSource["image"];
		const onRuntime = (entry: StoredTemplateSnapshot) =>
			hostRuntimes.some(
				(runtime) =>
					runtime.hostId === entry.hostId &&
					runtime.kernel === entry.key.kernel &&
					runtime.firecracker === entry.key.firecracker,
			);
		const built = entries.filter(
			(entry) =>
				(entry.state === "ready" || entry.state === "stale") &&
				entry.ref !== undefined &&
				entry.rootfsKey !== undefined &&
				entry.key.imageDigest !== undefined &&
				entry.version === template.version,
		);
		// Each built entry's hosts this create may use that hold its image: its own, still in its pool on its runtime, and
		// those with a copy of it.
		const imageHosts = new Map<string, string[]>();
		for (const entry of built) {
			const own =
				entry.hostId !== undefined && eligibleHosts.includes(entry.hostId) && inItsPool(entry) && onRuntime(entry)
					? [entry.hostId]
					: [];
			const copies = await copyHosts(entry, eligibleHosts);
			imageHosts.set(entry.id, [...own, ...copies.filter((hostId) => !own.includes(hostId))]);
		}
		const usable = newestFirst(
			built.filter((entry) => (imageHosts.get(entry.id) ?? []).length > 0),
			(entry) => (entry.state === "ready" ? 1 : 0) * 1e15 + (entry.readyAt ?? entry.startedAt),
		);
		const [newest] = usable;
		if (newest?.rootfsKey === undefined) {
			const message =
				"The template's image isn't built yet on a host this sandbox may use; try again once its build is ready";
			// Built, but only on hosts it may not use now: those hosts are the reason. Not built anywhere yet is no placement's.
			throw built.length > 0
				? placementError("unavailable", "host_unavailable", message)
				: new KantelError("unavailable", message);
		}
		// The image that entry was built from, on each host holding it: its root filesystem, and the digest the key covers.
		const same = usable.filter(
			(entry) => entry.rootfsKey === newest.rootfsKey && entry.key.imageDigest === newest.key.imageDigest,
		);
		const holders = new Set(same.flatMap((entry) => imageHosts.get(entry.id) ?? []));
		let snapshot: StoredTemplateSnapshot | undefined;
		const snapshotHosts: string[] = [];
		const hostSnapshots: Record<string, string> = {};
		for (const entry of same) {
			if (entry.ref === undefined || entry.key.vcpus !== shape.vcpus || entry.key.memoryMb !== shape.memoryMb) {
				continue;
			}
			const restoring = await restoringHosts(entry, eligibleHosts);
			if (restoring.length === 0) continue;
			snapshot ??= entry;
			for (const hostId of restoring) {
				if (hostSnapshots[hostId] !== undefined) continue;
				hostSnapshots[hostId] = entry.ref;
				snapshotHosts.push(hostId);
			}
		}
		const multiSnapshot = new Set(Object.values(hostSnapshots)).size > 1;
		const holding = [...holders];
		// The snapshot's hosts first, then the others holding the image.
		const eligible = [...snapshotHosts, ...holding.filter((id) => !snapshotHosts.includes(id))];
		const boot: SandboxTemplateBoot = {
			baseImage: base.image,
			baseDigest: base.digest,
			image: backendImage(image, template.id, newest.version, cacheEpochOf(newest.id)),
			rootfsKey: newest.rootfsKey,
			imageDigest: newest.key.imageDigest,
			setup: spec.setup,
			...(snapshot?.ref === undefined
				? {}
				: { snapshot: snapshot.ref, snapshotHosts, ...(multiSnapshot ? { hostSnapshots } : {}) }),
		};
		return {
			eligibleHosts: eligible,
			boot,
			record: {
				id: template.id,
				name: template.name,
				version: template.version,
				snapshotId: snapshot?.id,
				start: snapshot === undefined ? "boot" : "snapshot",
			},
			image: templateBootImage(boot),
		};
	}

	return { startFor };
}
