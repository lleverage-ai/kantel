/**
 * Sticky disks: an account's named disks that outlive the sandboxes they are attached to, each with its versions
 * (docs/design/disk-store.md). Their routes, what a sandbox with some boots and stops with, and the pass that forgets
 * what is no longer kept.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError, placementError } from "@kantel/contracts";
import { MOUNT_SYSTEM_PATHS } from "@kantel/contracts/mounts";
import { actingAccount, type Principal, requireScope } from "../auth.ts";
import type { BackendStickyDisk, BackendStickyDiskStatus, SandboxBackend } from "../backend.ts";
import { diskSyncOf } from "../capabilities.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import { pooled } from "../hosts/pools.ts";
import type { Idempotency } from "../idempotency.ts";
import { pagesOf } from "../paging.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import {
	type ComputeStore,
	STICKY_PREFETCH_MS,
	type StoredDiskHolder,
	type StoredHost,
	type StoredSandbox,
	type StoredStickyDisk,
	type StoredStickyDiskVersion,
	stickyDiskNameId,
} from "../store.ts";
import { notFound, randomId } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import type { DiskHolders } from "./disk-holders.ts";
import { versionKey } from "./disk-objects.ts";

/** What sticky disks' routes answer while they are off. */
const STICKY_DISKS_OFF =
	"Sticky disks are off here; the deployment turns them on with KANTEL_STICKY_DISKS=experimental";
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
/** How many of a disk's versions a get answers. */
const STICKY_VERSIONS_LISTED = 20;

type StickyDiskRoutes =
	| "listStickyDisks"
	| "createStickyDisk"
	| "getStickyDisk"
	| "deleteStickyDisk"
	| "commitStickyDisk"
	| "fetchHostStickyDisk";

export type StickyDiskHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, StickyDiskRoutes>;

/** What a host last reported holding: versions, and their block maps' digests, each by its `versionKey`. */
interface HostHoldings {
	readonly reportedAt: number;
	readonly held: ReadonlySet<string>;
	readonly digests: ReadonlyMap<string, string>;
}

/** How many disks' copies a sweep reads at a time. */
const COPIES_OF_AT_ONCE = 80;

export interface StickyDisksOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** `KANTEL_STICKY_DISKS`. Off, every route and a create naming a disk answer `not_supported`. */
	readonly stickyDisks?: boolean;
	/** `KANTEL_TEMPLATES`: templates' root filesystems are swept with the disks, in the same catalogue. */
	readonly templates?: boolean;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly hosts: Pick<
		HostRegistry,
		"ensureHosts" | "hostFor" | "livePool" | "mayShare" | "placementPool" | "poolName"
	>;
	readonly access: Pick<SandboxAccess, "requireRunning" | "sandboxFor">;
	readonly diskHolders: DiskHolders;
	readonly once: Idempotency["once"];
}

export interface StickyDisks {
	readonly handlers: StickyDiskHandlers;
	requireSticky(): void;
	/** The disks a create names, as its sandbox's record keeps them, those that don't exist yet made. */
	stickyDisksFor(
		accountId: string,
		inputs: readonly computeSchema.SandboxStickyDiskInput[],
		mountPaths?: readonly string[],
	): Promise<computeSchema.SandboxStickyDisk[]>;
	stickySpecOf(sandbox: StoredSandbox): Promise<{ stickyDisks?: BackendStickyDisk[] }>;
	stickyAfter(
		stored: readonly computeSchema.SandboxStickyDisk[],
		reported: readonly BackendStickyDiskStatus[] | undefined,
	): computeSchema.SandboxStickyDisk[];
	noteStickyRuns(sandbox: StoredSandbox): Promise<void>;
	poolOfStickyDisks(
		attached: readonly computeSchema.SandboxStickyDisk[],
		hosts: readonly StoredHost[],
	): Promise<{ readonly poolId: string; readonly disk: string } | undefined>;
	stickyPoolRefusal(disk: string, diskPool: string, sandboxPool: string | undefined): Promise<KantelError>;
	bindStickyDisks(attached: readonly computeSchema.SandboxStickyDisk[], poolId: string): Promise<void>;
	/** `POST /sandboxes/{id}/sticky-disks/{ref}/commit`: the sandbox's copy made the disk's next version. */
	commitStickyDisk(principal: Principal, sandboxId: string, ref: string): Promise<computeSchema.StickyDiskVersion>;
	/** Forgets an account's disks, as it is deleted. */
	forgetStickyDisks(accountId: string): Promise<ReadonlySet<string>>;
	sweepStickyDisks(): Promise<void>;
}

export function createStickyDisks(options: StickyDisksOptions): StickyDisks {
	const { store, backend, now, diskHolders, once } = options;
	const { keepGoing } = options.work;
	const { ensureHosts, hostFor, livePool, mayShare, placementPool, poolName } = options.hosts;
	const { requireRunning, sandboxFor } = options.access;

	const requireSticky = (): void => {
		if (options.stickyDisks !== true) {
			throw new KantelError("not_supported", STICKY_DISKS_OFF);
		}
	};
	/** The account's sticky disk by ID or name; `not_found` for any other. */
	async function stickyDiskIn(accountId: string, ref: string): Promise<StoredStickyDisk> {
		const byId = ref.startsWith("sdk_") ? await store.stickyDisks.get(ref) : undefined;
		const named =
			byId?.accountId === accountId ? undefined : await store.stickyDiskNames.get(stickyDiskNameId(accountId, ref));
		const disk = byId?.accountId === accountId ? byId : named && (await store.stickyDisks.get(named.diskId));
		if (disk === undefined || disk.deletedAt !== undefined) throw new KantelError("not_found", "No such sticky disk");
		return disk;
	}
	/**
	 * A create's sticky disks, checked: each the account's, once, at a path the guest takes for a mount (absolute, clean,
	 * not its system's own: `MOUNT_SYSTEM_PATHS`), apart from the others and from the sandbox's read-only mounts.
	 */
	async function stickyDisksFor(
		accountId: string,
		inputs: readonly computeSchema.SandboxStickyDiskInput[],
		mountPaths: readonly string[] = [],
	): Promise<computeSchema.SandboxStickyDisk[]> {
		const disks: computeSchema.SandboxStickyDisk[] = [];
		const meets = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
		for (const input of inputs) {
			const path = input.path.replace(/\/+$/, "") || "/";
			const unclean = path.split("/").some((part, at) => at > 0 && (part === "" || part === "." || part === ".."));
			if (
				path === "/" ||
				unclean ||
				MOUNT_SYSTEM_PATHS.some((reserved) => path === reserved || path.startsWith(`${reserved}/`))
			) {
				throw new KantelError("invalid", `A sticky disk can't be mounted at ${input.path}`);
			}
			if (mountPaths.some((mount) => meets(mount, path))) {
				throw new KantelError("invalid", `A sticky disk at ${path} would meet one of the sandbox's mounts`);
			}
			const disk = await stickyDiskIn(accountId, input.disk);
			if (disks.some((other) => other.diskId === disk.id)) {
				throw new KantelError("invalid", `${disk.name} is attached twice`);
			}
			if (disks.some((other) => meets(other.path, path))) {
				throw new KantelError("invalid", `Two sticky disks can't be mounted at ${path} and inside each other`);
			}
			disks.push({ diskId: disk.id, name: disk.name, path, state: "pending" });
		}
		return disks;
	}
	/** What a create sends its backend for the sandbox's sticky disks: each one's size, read now. */
	async function stickySpecOf(sandbox: StoredSandbox): Promise<{ stickyDisks?: BackendStickyDisk[] }> {
		if (sandbox.stickyDisks === undefined || sandbox.stickyDisks.length === 0) return {};
		const specs: BackendStickyDisk[] = [];
		for (const attached of sandbox.stickyDisks) {
			const disk = await store.stickyDisks.get(attached.diskId);
			if (disk === undefined || disk.deletedAt !== undefined) {
				throw new KantelError("not_found", `The sticky disk ${attached.name} was deleted`);
			}
			// Its head, which placement prefers a host holding (docs/design/disk-store.md, 2d).
			specs.push({
				diskId: disk.id,
				path: attached.path,
				sizeGiB: disk.sizeGb,
				...(disk.head === undefined ? {} : { version: disk.head }),
			});
		}
		return { stickyDisks: specs };
	}
	/**
	 * A sandbox's sticky disks once its backend answered: what it reported for each, `failed` for one it didn't, and those
	 * its host has that the record doesn't name.
	 */
	const stickyAfter = (
		stored: readonly computeSchema.SandboxStickyDisk[],
		reported: readonly BackendStickyDiskStatus[] | undefined,
	): computeSchema.SandboxStickyDisk[] => [
		...stored.map((disk) => {
			const status = reported?.find((candidate) => candidate.diskId === disk.diskId);
			if (status === undefined) {
				return disk.state === "pending"
					? { ...disk, state: "failed" as const, reason: "Its host didn't attach it" }
					: disk;
			}
			const { version: _version, reason: _reason, ...rest } = disk;
			return {
				...rest,
				...(status.version === undefined ? {} : { version: status.version }),
				state: status.state,
				...(status.reason === undefined ? {} : { reason: status.reason }),
			};
		}),
		// Disks its host has that the record doesn't name: inherited from the snapshot it was made from. Named by ID until
		// a commit or get reads the disk; a commit checks the disk is the sandbox's account's.
		...(reported ?? [])
			.filter((status) => !stored.some((disk) => disk.diskId === status.diskId))
			.map((status) => ({
				diskId: status.diskId,
				name: status.diskId,
				path: status.path,
				...(status.version === undefined ? {} : { version: status.version }),
				state: status.state,
				...(status.reason === undefined ? {} : { reason: status.reason }),
			})),
	];
	const stickyVersionView = (version: StoredStickyDiskVersion): computeSchema.StickyDiskVersion => ({
		id: version.id,
		...(version.parent === undefined ? {} : { parent: version.parent }),
		hostId: version.hostId,
		sandboxId: version.sandboxId,
		sizeBytes: version.sizeBytes,
		allocatedBytes: version.allocatedBytes,
		createdAt: version.createdAt,
	});
	/** A sticky disk as the API answers it, with the newest of `versions`, its own. */
	function stickyDiskView(
		disk: StoredStickyDisk,
		versions: readonly StoredStickyDiskVersion[],
	): computeSchema.StickyDisk {
		return {
			id: disk.id,
			accountId: disk.accountId,
			name: disk.name,
			...(disk.description === undefined ? {} : { description: disk.description }),
			sizeGb: disk.sizeGb,
			...(disk.head === undefined ? {} : { head: disk.head }),
			versions: [...versions]
				.sort((a, b) => b.seq - a.seq)
				.slice(0, STICKY_VERSIONS_LISTED)
				.map(stickyVersionView),
			...pooled(disk.poolId),
			createdAt: disk.createdAt,
			updatedAt: disk.updatedAt,
		};
	}
	/** The sticky disk by ID or name in an account the caller may act in, with `scope`; `not_found` for any other. */
	async function stickyDiskFor(
		principal: Principal,
		ref: string,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredStickyDisk> {
		const found = ref.startsWith("sdk_") ? await store.stickyDisks.get(ref) : undefined;
		const byId = found?.deletedAt === undefined ? found : undefined;
		if (byId !== undefined) {
			const { role } = await actingAccount(store, principal, byId.accountId).catch(() => {
				throw new KantelError("not_found", "No such sticky disk");
			});
			requireScope(principal, scope, role);
			return byId;
		}
		const { account, role } = await actingAccount(store, principal, undefined);
		requireScope(principal, scope, role);
		return stickyDiskIn(account.id, ref);
	}
	/**
	 * Deletes a sticky disk: a tombstone, with its name's claim released, so it is gone to callers and to a commit from
	 * now on and its name is free; then its catalogue versions, and its versions on the hosts there are now. The tombstone
	 * is kept (`STICKY_TOMBSTONE_MS`) for the sweep to delete its versions from hosts again, so a host away now, or a
	 * commit finishing meanwhile, leaves nothing behind.
	 */
	async function deleteStickyDiskNow(diskId: string): Promise<void> {
		await forgetStickyDisk(diskId);
		await backend.deleteStickyDisk(diskId).catch(() => undefined);
	}
	/** Its tombstone, and its catalogue versions gone: all of a delete but its versions on the hosts. */
	async function forgetStickyDisk(diskId: string): Promise<void> {
		if ((await store.stickyDiskWrites.tombstone(diskId, now())) === undefined) return;
		for (const version of await store.stickyDiskVersions.list({ diskId })) {
			await store.stickyDiskVersions.delete(version.id);
		}
		await diskHolders.forget("sticky", diskId);
	}
	/**
	 * Deletes an account's sticky disks, as a delete does: their sandboxes go with the account, and their tombstones
	 * outlive it (the fence lets them be written in a closed account), so the sweep still deletes their versions from
	 * hosts that were away. A disk made since is refused by the fence. Asked again of disks deleted before, it answers
	 * the hosts that may hold a version of any still.
	 */
	async function forgetStickyDisks(accountId: string): Promise<ReadonlySet<string>> {
		const left = new Set<string>();
		for (const disk of await store.stickyDisks.list({ accountId })) {
			await forgetStickyDisk(disk.id);
			for (const hostId of await backend.deleteStickyDisk(disk.id)) left.add(hostId);
		}
		return left;
	}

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
			await backend.deleteStickyDisk(diskId).catch(() => undefined);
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

	/**
	 * Writes down that a sandbox with sticky disks started on its host (`StoredStickyDisk.ranOn`), so each new head is sent
	 * there (`prefetchStickyHead`): only where the host's entry is older than `STICKY_RAN_EVERY_MS`, so most starts only
	 * read, and entries past `STICKY_PREFETCH_MS` go as it writes (`stickyRunNoted`). Through `StickyDiskWrites`, which
	 * the account fence leaves alone, so a note landing as the account closes never removes the disk or its tombstone.
	 */
	async function noteStickyRuns(sandbox: StoredSandbox): Promise<void> {
		const hostId = sandbox.hostId;
		if (options.stickyDisks !== true || hostId === undefined) return;
		for (const attached of sandbox.stickyDisks ?? [])
			await store.stickyDiskWrites.noteRun(attached.diskId, hostId, now());
	}

	/**
	 * Sends a sticky disk's head to the hosts in its pool that started a sandbox with it within `STICKY_PREFETCH_MS`
	 * (`StoredStickyDisk.ranOn`), so the next sandbox there starts warm (docs/design/disk-store.md, 2d): `disk.fetch` with
	 * its pool's holders and a grant, as `fetchHostStickyDisk` sends it. Only while the version is still the head, where
	 * the disk's pool syncs, and once the head has its block map's digest, which the fetch checks against (a commit whose
	 * map took longer is sent once the sweep has it). A host that holds or is fetching it, that is away or draining, or
	 * that doesn't sync is left out, and nothing waits for the fetches, which progress in the hosts' reports.
	 */
	async function prefetchStickyHead(diskId: string, versionId: string): Promise<void> {
		const { diskSync } = backend;
		if (diskSync === undefined) return;
		const disk = await store.stickyDisks.get(diskId);
		if (disk === undefined || disk.deletedAt !== undefined || disk.head !== versionId || disk.poolId === undefined)
			return;
		const since = now() - STICKY_PREFETCH_MS;
		const recent = Object.entries(disk.ranOn ?? {})
			.filter(([, at]) => at > since)
			.map(([hostId]) => hostId);
		if (recent.length === 0) return;
		const [version, pool] = await Promise.all([store.stickyDiskVersions.get(versionId), store.pools.get(disk.poolId)]);
		if (version?.mapDigest === undefined || pool?.sync !== true) return;
		const hosts = new Map((await ensureHosts()).map((host) => [host.id, host]));
		const holding = new Set(
			((await diskHolders.holdersOf("sticky", diskId)).get(versionId) ?? [])
				.filter((holder) => holder.state !== "deleting")
				.map((holder) => holder.hostId),
		);
		const request = { kind: "sticky", objectId: diskId, version: versionId };
		await Promise.all(
			recent.map(async (hostId) => {
				const host = hosts.get(hostId);
				if (host?.state !== "online" || host.poolId !== disk.poolId || holding.has(hostId)) return;
				// One host's refusal (it doesn't sync, it went away, nothing it can reach holds the head) is no other's.
				try {
					const location = await diskHolders.locate(hostId, request);
					if (location.holders.length > 0) await diskSync.fetch(hostId, { ...request, ...location });
				} catch {
					// Its next sandbox starts on the version it has, and fetches the head then.
				}
			}),
		);
	}

	/**
	 * The pool a sandbox's sticky disks hold it to, and the disk that says so: each disk's own (`StoredStickyDisk.poolId`),
	 * or for one from before pools with versions, the pool of the host its newest was made on, among `hosts`. Undefined
	 * where none has a pool yet. `invalid` when two are in different pools.
	 */
	async function poolOfStickyDisks(
		attached: readonly computeSchema.SandboxStickyDisk[],
		hosts: readonly StoredHost[],
	): Promise<{ readonly poolId: string; readonly disk: string } | undefined> {
		let held: { readonly poolId: string; readonly disk: string } | undefined;
		for (const each of attached) {
			const disk = await store.stickyDisks.get(each.diskId);
			const recorded = await livePool(disk?.poolId);
			const head = recorded !== undefined || disk?.head === undefined ? undefined : disk.head;
			const madeOn = head === undefined ? undefined : (await store.stickyDiskVersions.get(head))?.hostId;
			const poolId = recorded ?? hosts.find((host) => host.id === madeOn)?.poolId;
			if (poolId === undefined) continue;
			if (held !== undefined && held.poolId !== poolId) {
				throw new KantelError(
					"invalid",
					`The sticky disks ${held.disk} and ${each.name} are in different pools (${await poolName(held.poolId)} and ${await poolName(poolId)}): a sandbox's sticky disks are all of its pool`,
				);
			}
			held = { poolId, disk: each.name };
		}
		return held;
	}

	/** Refusal of a sticky disk in pool `diskPool` for a sandbox in `sandboxPool`, naming both. */
	async function stickyPoolRefusal(disk: string, diskPool: string, sandboxPool: string | undefined) {
		return placementError(
			"unavailable",
			"host_unavailable",
			`The sticky disk ${disk} is in pool ${await poolName(diskPool)}, not ${sandboxPool === undefined ? "no pool" : `pool ${await poolName(sandboxPool)}`}: a sticky disk is attached only to sandboxes in its own pool`,
		);
	}

	/**
	 * Gives a sandbox's sticky disks with no pool yet the sandbox's, `poolId`, all of them or none
	 * (`StickyDiskWrites.pool`): refused, naming both pools, while any is in another. So of two sandboxes in different
	 * pools attaching new disks at once, one gives them its pool and the other is refused, leaving none in its own.
	 */
	async function bindStickyDisks(attached: readonly computeSchema.SandboxStickyDisk[], poolId: string): Promise<void> {
		// A disk whose pool was deleted under it (a delete racing its create) has none again, only while it still names it.
		for (const each of attached) {
			const gone = (await store.stickyDisks.get(each.diskId))?.poolId;
			if (gone === undefined || gone === poolId || (await livePool(gone)) !== undefined) continue;
			await store.stickyDisks.update(each.diskId, ({ poolId: was, ...rest }) => (was === gone ? rest : undefined));
		}
		const other = await store.stickyDiskWrites.pool(
			attached.map((disk) => disk.diskId),
			poolId,
		);
		if (other === undefined) return;
		const name = attached.find((disk) => disk.diskId === other.diskId)?.name ?? other.diskId;
		throw await stickyPoolRefusal(name, other.poolId, poolId);
	}

	/** Commits a sandbox's copy of a sticky disk (`ref`, its ID or name) as the disk's next version. */
	async function commitStickyDisk(
		principal: Principal,
		sandboxId: string,
		ref: string,
	): Promise<computeSchema.StickyDiskVersion> {
		requireSticky();
		const { sandbox } = await sandboxFor(principal, sandboxId, "snapshots:write");
		const attached = sandbox.stickyDisks?.find((disk) => disk.diskId === ref || disk.name === ref);
		if (attached === undefined) throw new KantelError("not_found", "The sandbox has no such sticky disk");
		if (attached.state !== "mounted") throw new KantelError("conflict", "Its sticky disk isn't mounted");
		const disk = await store.stickyDisks.get(attached.diskId);
		if (disk === undefined || disk.deletedAt !== undefined || disk.accountId !== sandbox.accountId) {
			throw new KantelError("not_found", "The sticky disk was deleted");
		}
		const running = await requireRunning(principal, sandbox);
		// Its versions are made in its pool only: one attached before disks had pools gets the sandbox's now (its host's,
		// for a sandbox from before pools), and one in another pool is refused.
		const inPool =
			running.poolId ?? (running.hostId === undefined ? undefined : (await store.hosts.get(running.hostId))?.poolId);
		if (inPool !== undefined) await bindStickyDisks([attached], inPool);
		const id = randomId("sdv");
		const committed = await backend.commitStickyDisk(sandbox.id, disk.id, id);
		const version: StoredStickyDiskVersion = {
			id,
			diskId: disk.id,
			accountId: disk.accountId,
			...(attached.version === undefined ? {} : { parent: attached.version }),
			hostId: committed.hostId,
			sandboxId: sandbox.id,
			sizeBytes: committed.sizeBytes,
			allocatedBytes: committed.allocatedBytes,
			...(committed.mapDigest === undefined ? {} : { mapDigest: committed.mapDigest }),
			seq: 0,
			createdAt: now(),
		};
		// The version and the disk's head, with the next place in its order, in one write that needs the disk live: two
		// commits from one version are both kept, and the later one wins. Deleted while it was made (an account's
		// teardown too): its version goes from its host again rather than outliving its disk, and the catalogue never
		// records it.
		const recorded = await store.stickyDiskWrites.commit(version, now());
		if (recorded === undefined) {
			await backend.deleteStickyDisk(disk.id).catch(() => undefined);
			throw new KantelError("not_found", "The sticky disk was deleted");
		}
		// Its host holds it from now; its reports keep that so (`recordHoldings`).
		await diskHolders.recordCommit("sticky", disk.id, recorded.id, recorded.hostId);
		// The hosts that use the disk fetch it now, not when their next sandbox asks.
		keepGoing(prefetchStickyHead(disk.id, recorded.id), "sticky-prefetch");
		return stickyVersionView(recorded);
	}

	const handlers: StickyDiskHandlers = {
		listStickyDisks: async (principal, { query }) => {
			requireSticky();
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const [disks, versions] = await Promise.all([
				store.stickyDisks.list({ accountId: account.id }),
				store.stickyDiskVersions.list({ accountId: account.id }),
			]);
			return {
				items: disks
					.filter((disk) => disk.deletedAt === undefined)
					.map((disk) =>
						stickyDiskView(
							disk,
							versions.filter((version) => version.diskId === disk.id),
						),
					),
			};
		},

		createStickyDisk: async (principal, { body, idempotencyKey }) => {
			requireSticky();
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			return once(principal, "createStickyDisk", { body, idempotencyKey }, async () => {
				// The pool it names, as a sandbox's create names one; naming none, the first sandbox's it is attached to.
				const pool =
					body.pool === undefined
						? undefined
						: await placementPool(account.id, body.pool, await ensureHosts(), await mayShare(principal));
				const t = now();
				const disk: StoredStickyDisk = {
					id: randomId("sdk"),
					accountId: account.id,
					name: body.name,
					...(body.description === undefined ? {} : { description: body.description }),
					sizeGb: body.sizeGb,
					...pooled(pool?.own ?? pool?.shared),
					createdAt: t,
					updatedAt: t,
				};
				// The disk with its name's claim, in one write: of two creates of one name only one lands, and an
				// interrupted create leaves neither.
				if (!(await store.stickyDiskWrites.create(disk))) {
					throw new KantelError("conflict", `The account has a sticky disk named ${body.name}`);
				}
				return stickyDiskView(disk, []);
			});
		},

		getStickyDisk: async (principal, { params }) => {
			requireSticky();
			const disk = await stickyDiskFor(principal, params.stickyDiskId, "account:read");
			return stickyDiskView(disk, await store.stickyDiskVersions.list({ diskId: disk.id }));
		},

		deleteStickyDisk: async (principal, { params }) => {
			requireSticky();
			const disk = await stickyDiskFor(principal, params.stickyDiskId, "account:admin");
			await deleteStickyDiskNow(disk.id);
			return undefined;
		},

		commitStickyDisk: async (principal, { params }) =>
			commitStickyDisk(principal, params.sandboxId, params.stickyDiskId),

		fetchHostStickyDisk: async (principal, { params, body }) => {
			const host = await hostFor(principal, params.hostId);
			if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
			const sync = diskSyncOf(backend);
			const disk = await store.stickyDisks.get(body.stickyDiskId);
			if (disk === undefined || disk.deletedAt !== undefined) throw notFound("sticky disk");
			// Where it is, for this host: its pool's holders and a grant naming it, as its own disk.locate would get.
			const request = { kind: "sticky", objectId: disk.id, version: body.version };
			const location = await diskHolders.locate(host.id, request);
			if (location.holders.length === 0) {
				throw new KantelError("conflict", "No other host in the host's pool holds that version where it can fetch it");
			}
			await sync.fetch(host.id, { ...request, ...location });
			return undefined;
		},
	};

	return {
		handlers,
		commitStickyDisk,
		requireSticky,
		stickyDisksFor,
		stickySpecOf,
		stickyAfter,
		noteStickyRuns,
		poolOfStickyDisks,
		stickyPoolRefusal,
		bindStickyDisks,
		forgetStickyDisks,
		sweepStickyDisks,
	};
}
