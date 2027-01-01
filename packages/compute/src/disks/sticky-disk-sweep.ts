/**
 * The pass that forgets what is no longer kept of sticky disks: deleted ones' versions, on hosts that come back too, and
 * the versions of live ones that their hosts no longer hold. It gives a version its block map's digest where it had none.
 */
import { loggedAs } from "@kantel/contracts/failure-log";
import type { SandboxBackend } from "../backend.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import { pagesOf } from "../paging.ts";
import type { ComputeStore, StoredDiskHolder, StoredStickyDiskVersion } from "../store.ts";
import type { GatewayWork } from "../work.ts";
import type { DiskHolders } from "./disk-holders.ts";
import { versionKey } from "./disk-objects.ts";
import type { StickyDiskPrefetch } from "./sticky-disk-prefetch.ts";

/** How long a deleted sticky disk's tombstone is kept, its versions deleted from hosts that come back meanwhile. */
const STICKY_TOMBSTONE_MS = 30 * 24 * 3_600_000;
/**
 * How often the sweep deletes tombstoned sticky disks' versions from hosts again, and forgets versions their hosts no
 * longer hold.
 */
const STICKY_SWEEP_EVERY_MS = 10 * 60_000;
/**
 * How long before a host's report arrived a version must have been committed for the report to say whether the host
 * holds it: the host measures its holdings a moment before it sends them, so a version committed meanwhile may be
 * missing from them.
 */
export const STICKY_REPORT_GRACE_MS = 2 * 60_000;
/** How many disks, or versions, the sweep reads at a time. */
const STICKY_SWEEP_PAGE = 500;
/** How many disks' copies a sweep reads at a time. */
const COPIES_OF_AT_ONCE = 80;

/** What a host last reported holding: versions, and their block maps' digests, each by its `versionKey`. */
interface HostHoldings {
	readonly reportedAt: number;
	readonly held: ReadonlySet<string>;
	readonly digests: ReadonlyMap<string, string>;
}

export interface StickyDiskSweepOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** `KANTEL_STICKY_DISKS`. */
	readonly stickyDisks?: boolean;
	/** `KANTEL_TEMPLATES`: templates' root filesystems are swept with the disks, in the same catalogue. */
	readonly templates?: boolean;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly hosts: Pick<HostRegistry, "ensureHosts">;
	readonly diskHolders: Pick<DiskHolders, "forget" | "sweep">;
	readonly prefetch: Pick<StickyDiskPrefetch, "prefetchStickyHead">;
}

export interface StickyDiskSweep {
	sweepStickyDisks(): Promise<void>;
}

export function createStickyDiskSweep(options: StickyDiskSweepOptions): StickyDiskSweep {
	const { store, backend, now, diskHolders } = options;
	const { keepGoing } = options.work;
	const { ensureHosts } = options.hosts;
	const { prefetchStickyHead } = options.prefetch;

	/** When the sweep last went over sticky disks. */
	let stickySweptAt = Number.NEGATIVE_INFINITY;
	/**
	 * Deletes deleted sticky disks' versions from every connected host again (a host away at the delete, or a commit
	 * that finished after it), and their catalogue versions a delete stopped before, and forgets tombstones past
	 * `STICKY_TOMBSTONE_MS`. Tombstones of a deleted account's disks too: they outlive it. Sweeps the holders of every
	 * kind (`DiskHolders.sweep`), and forgets the versions of live disks their hosts no longer hold (`droppedVersions`).
	 * With sticky disks off and templates on, it sweeps the holders alone: templates' root filesystems have holders too.
	 *
	 * The disks are every account's, so each kind is read once, a page at a time, and only what the next needs is kept.
	 */
	async function sweepStickyDisks(): Promise<void> {
		if (options.stickyDisks !== true && options.templates !== true) return;
		const t = now();
		if (t - stickySweptAt < STICKY_SWEEP_EVERY_MS) return;
		stickySweptAt = t;
		if (options.stickyDisks !== true) {
			await diskHolders.sweep(t);
			return;
		}
		const heads = new Map<string, string | undefined>();
		const deleted = new Map<string, number>();
		for await (const disks of pagesOf(store.stickyDisks, undefined, { limit: STICKY_SWEEP_PAGE })) {
			for (const disk of disks) {
				if (disk.deletedAt === undefined) heads.set(disk.id, disk.head);
				else deleted.set(disk.id, disk.deletedAt);
			}
		}
		const reports = heads.size === 0 ? new Map<string, HostHoldings>() : await hostHoldings();
		const hosts = reports.size === 0 ? [] : await ensureHosts();
		const revoked = new Set(hosts.filter((host) => host.state === "revoked").map((host) => host.id));
		const recorded = new Set<string>();
		for await (const versions of pagesOf(store.stickyDiskVersions, undefined, { limit: STICKY_SWEEP_PAGE })) {
			for (const version of versions) {
				if (deleted.has(version.diskId)) await store.stickyDiskVersions.delete(version.id);
				else recorded.add(versionKey(version.diskId, version.id));
			}
			const live = versions.filter((version) => heads.has(version.diskId));
			for (const version of live) await takeDigest(version, reports.get(version.hostId));
			for (const version of await droppedVersions(live, heads, reports, revoked)) {
				recorded.delete(versionKey(version.diskId, version.id));
			}
		}
		await diskHolders.sweep(t, recorded);
		for (const [diskId, deletedAt] of deleted) {
			await backend.deleteStickyDisk(diskId).catch(loggedAs("deleting a sticky disk's versions", diskId));
			if (t - deletedAt > STICKY_TOMBSTONE_MS) await store.stickyDisks.delete(diskId);
		}
	}
	/** What each connected host that says what it holds last reported holding. */
	async function hostHoldings(): Promise<ReadonlyMap<string, HostHoldings>> {
		const reports = new Map<string, HostHoldings>();
		for (const report of await backend.stickyHoldings()) {
			if (report.disks === undefined) continue;
			const held = new Set(
				report.disks.flatMap((disk) => disk.versions.map((version) => versionKey(disk.diskId, version))),
			);
			const digests = new Map(
				report.disks.flatMap((disk) =>
					Object.entries(disk.mapDigests ?? {}).map(
						([version, digest]) => [versionKey(disk.diskId, version), digest] as const,
					),
				),
			);
			reports.set(report.hostId, { reportedAt: report.reportedAt, held, digests });
		}
		return reports;
	}
	/**
	 * Gives a version without its block map's digest (its map took longer than its commit, or it was committed before maps)
	 * the one its host reports.
	 */
	async function takeDigest(version: StoredStickyDiskVersion, report: HostHoldings | undefined): Promise<void> {
		const digest = report?.digests.get(versionKey(version.diskId, version.id));
		if (version.mapDigest !== undefined || digest === undefined) return;
		const given = await store.stickyDiskVersions.update(version.id, (current) =>
			current.mapDigest === undefined ? { ...current, mapDigest: digest } : undefined,
		);
		// A head committed before its map was made is sent to its disk's hosts now it can be fetched. Whether it is the
		// head is read again there: one committed since this pass read the disk is too.
		if (given !== undefined) keepGoing(prefetchStickyHead(version.diskId, version.id), "sticky-prefetch");
	}
	/**
	 * Forgets, and answers, each of these versions of live disks that its host, connected and reporting what it holds, no
	 * longer holds (it keeps only its newest few), so a disk lists the versions there are. Never the disk's head, which a
	 * later commit replaces; never on the word of a host that doesn't say what it holds (absent isn't none); never a
	 * version committed within `STICKY_REPORT_GRACE_MS` of the report, which may have been measured before it; and never a
	 * version another host still holds (its holders, `StoredDiskHolder`), which the version's own host's report can't speak
	 * for. Its holders go with it.
	 */
	async function droppedVersions(
		versions: readonly StoredStickyDiskVersion[],
		heads: ReadonlyMap<string, string | undefined>,
		reports: ReadonlyMap<string, HostHoldings>,
		revoked: ReadonlySet<string>,
	): Promise<readonly StoredStickyDiskVersion[]> {
		const missing = versions.filter((version) => {
			const report = reports.get(version.hostId);
			if (version.id === heads.get(version.diskId) || report === undefined) return false;
			if (version.createdAt > report.reportedAt - STICKY_REPORT_GRACE_MS) return false;
			return !report.held.has(versionKey(version.diskId, version.id));
		});
		if (missing.length === 0) return [];
		// A copy elsewhere keeps it: one held, not one being fetched (which needs a copy held to finish) or deleted.
		const elsewhere = (version: StoredStickyDiskVersion) => (holder: StoredDiskHolder) =>
			holder.hostId !== version.hostId && holder.state === "held" && !revoked.has(holder.hostId);
		const copies = new Map<string, StoredDiskHolder[]>();
		const diskIds = [...new Set(missing.map((version) => version.diskId))];
		// Some at a time: each may have many copies.
		for (let from = 0; from < diskIds.length; from += COPIES_OF_AT_ONCE) {
			const objectId = diskIds.slice(from, from + COPIES_OF_AT_ONCE);
			for (const holder of await store.diskHolders.list({ kind: "sticky" }, { objectId })) {
				const key = versionKey(holder.objectId, holder.version);
				copies.set(key, [...(copies.get(key) ?? []), holder]);
			}
		}
		const dropped: StoredStickyDiskVersion[] = [];
		for (const version of missing) {
			if ((copies.get(versionKey(version.diskId, version.id)) ?? []).some(elsewhere(version))) continue;
			// Checked again as it is forgotten: a host that records holding it meanwhile keeps it.
			if (!(await store.stickyDiskWrites.forget(version.id, (latest) => latest.some(elsewhere(version))))) continue;
			await diskHolders.forget("sticky", version.diskId, version.id);
			dropped.push(version);
		}
		return dropped;
	}

	return { sweepStickyDisks };
}
