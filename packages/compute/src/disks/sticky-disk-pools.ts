/**
 * The pool an account's sticky disks are in: which one a sandbox's disks hold it to, and giving those with none the
 * sandbox's. A disk is attached only in its own pool.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError, placementError } from "@kantel/contracts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import type { ComputeStore, StoredHost } from "../store.ts";

export interface StickyDiskPoolsOptions {
	readonly store: ComputeStore;
	readonly hosts: Pick<HostRegistry, "livePool" | "poolName">;
}

export interface StickyDiskPools {
	poolOfStickyDisks(
		attached: readonly computeSchema.SandboxStickyDisk[],
		hosts: readonly StoredHost[],
	): Promise<{ readonly poolId: string; readonly disk: string } | undefined>;
	stickyPoolRefusal(disk: string, diskPool: string, sandboxPool: string | undefined): Promise<KantelError>;
	bindStickyDisks(attached: readonly computeSchema.SandboxStickyDisk[], poolId: string): Promise<void>;
}

export function createStickyDiskPools(options: StickyDiskPoolsOptions): StickyDiskPools {
	const { store } = options;
	const { livePool, poolName } = options.hosts;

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

	return { poolOfStickyDisks, stickyPoolRefusal, bindStickyDisks };
}
