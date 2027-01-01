/**
 * What a host's link asks the service for: how its pool places and syncs, where a disk version is, and grants to fetch
 * one with the keys hosts check them by. It needs the store and the catalogue of disks, and keeps nothing.
 */
import type { DiskHolders } from "../disks/disk-holders.ts";
import type { ComputeService } from "../service-types.ts";
import type { ComputeStore } from "../store.ts";

export interface HostAnswersOptions {
	readonly store: Pick<ComputeStore, "pools">;
	readonly diskHolders: Pick<DiskHolders, "grant" | "keys" | "locate">;
}

export type HostAnswers = Pick<
	ComputeService,
	"grantFetch" | "grantKeys" | "grantPublicKey" | "locateDisk" | "poolPlacement" | "poolPlacements" | "poolSync"
>;

export function createHostAnswers(options: HostAnswersOptions): HostAnswers {
	const { store, diskHolders } = options;

	return {
		async poolSync(poolId) {
			return (await store.pools.get(poolId))?.sync === true;
		},

		async poolPlacement(poolId) {
			const pool = await store.pools.get(poolId);
			if (pool === undefined) return undefined;
			return {
				...(pool.vcpusPerCpu === undefined ? {} : { vcpusPerCpu: pool.vcpusPerCpu }),
				...(pool.placement === "balanced" ? { balanced: true } : {}),
			};
		},

		async poolPlacements(poolIds) {
			const unique = [...new Set(poolIds)];
			const result = new Map<string, { readonly vcpusPerCpu?: number; readonly balanced?: boolean }>();
			if (unique.length === 0) return result;
			for (const pool of await store.pools.list(undefined, { id: unique })) {
				result.set(pool.id, {
					...(pool.vcpusPerCpu === undefined ? {} : { vcpusPerCpu: pool.vcpusPerCpu }),
					...(pool.placement === "balanced" ? { balanced: true } : {}),
				});
			}
			return result;
		},

		locateDisk: (hostId, request) => diskHolders.locate(hostId, request),
		grantFetch: (grant) => diskHolders.grant({ ...grant, from: [...grant.from] }),
		grantPublicKey: async () => (await diskHolders.keys())?.current.publicKey,
		grantKeys: async () => {
			const keys = await diskHolders.keys();
			return keys === undefined
				? undefined
				: [keys.current, ...(keys.next === undefined ? [] : [keys.next]), ...keys.retired];
		},
	};
}
