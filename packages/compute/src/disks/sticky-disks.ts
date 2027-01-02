/**
 * Sticky disks: an account's named disks that outlive the sandboxes they are attached to, each with its versions
 * (docs/design/disk-store.md). Their routes, and what a sandbox with some boots and stops with. Their pools are
 * `disks/sticky-disk-pools.ts`'s, sending their heads ahead `disks/sticky-disk-prefetch.ts`'s, and the pass that forgets
 * what is no longer kept `disks/sticky-disk-sweep.ts`'s.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { MOUNT_SYSTEM_PATHS } from "@kantel/contracts/mounts";
import { actingAccount, type Principal, requireScope } from "../auth.ts";
import type { BackendStickyDisk, BackendStickyDiskStatus, SandboxBackend } from "../backend.ts";
import { diskSyncOf } from "../capabilities.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import { pooled } from "../hosts/pools.ts";
import type { Idempotency } from "../idempotency.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import {
	type ComputeStore,
	type StoredSandbox,
	type StoredStickyDisk,
	type StoredStickyDiskVersion,
	stickyDiskNameId,
} from "../store.ts";
import { notFound, randomId } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import type { DiskHolders } from "./disk-holders.ts";
import { createStickyDiskPools, type StickyDiskPools } from "./sticky-disk-pools.ts";
import { createStickyDiskPrefetch, type StickyDiskPrefetch } from "./sticky-disk-prefetch.ts";
import { createStickyDiskSweep, type StickyDiskSweep } from "./sticky-disk-sweep.ts";

/** What sticky disks' routes answer while they are off. */
const STICKY_DISKS_OFF =
	"Sticky disks are off here; the deployment turns them on with KANTEL_STICKY_DISKS=experimental";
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

export interface StickyDisks extends StickyDiskPools, StickyDiskSweep, Pick<StickyDiskPrefetch, "noteStickyRuns"> {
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
	/** `POST /sandboxes/{id}/sticky-disks/{ref}/commit`: the sandbox's copy made the disk's next version. */
	commitStickyDisk(principal: Principal, sandboxId: string, ref: string): Promise<computeSchema.StickyDiskVersion>;
	/** Forgets an account's disks, as it is deleted. */
	forgetStickyDisks(accountId: string): Promise<ReadonlySet<string>>;
}

export function createStickyDisks(options: StickyDisksOptions): StickyDisks {
	const { store, backend, now, diskHolders, once } = options;
	const { keepGoing } = options.work;
	const { ensureHosts, hostFor, mayShare, placementPool } = options.hosts;
	const { requireRunning, sandboxFor } = options.access;
	const { bindStickyDisks, poolOfStickyDisks, stickyPoolRefusal } = createStickyDiskPools(options);
	const prefetch = createStickyDiskPrefetch(options);
	const { noteStickyRuns, prefetchStickyHead } = prefetch;
	const { sweepStickyDisks } = createStickyDiskSweep({ ...options, prefetch });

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
		const running = await requireRunning(principal, sandbox, "snapshots:write");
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
