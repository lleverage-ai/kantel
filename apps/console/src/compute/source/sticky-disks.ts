// Sticky disks (experimental): an account's named, versioned disks. The list answers no versions, so each disk is read
// as well; versions name their host by ID, named here from the hosts the caller may see (a super-admin's every host,
// anyone else's their account's own). A shared host they can't see is left unnamed, as a saved snapshot's is.

import { type StickyDisk as ApiStickyDisk, KantelApiError, type Pool } from "@kantel/api/sdk";
import type { ComputeSource } from "@kantel/ui";
import { accountPools, poolOf, visibleHosts } from "./hosts.ts";
import { type Context, unlessRefused } from "./shared.ts";

type UiStickyDisks = NonNullable<ComputeSource["stickyDisks"]>;
type UiStickyDisk = Awaited<ReturnType<UiStickyDisks["list"]>>[number];
type UiStickyDiskPool = Awaited<ReturnType<UiStickyDisks["pools"]>>[number];

/** The names of the hosts the caller may see, by ID, kept in `hostNames` too. */
async function readHostNames(context: Context, accountId: string): Promise<ReadonlyMap<string, string>> {
	const hosts = await visibleHosts(context, accountId);
	for (const host of hosts) context.hostNames.set(host.id, host.name);
	return new Map(hosts.map((host) => [host.id, host.name]));
}

const stickyDiskOf = (disk: ApiStickyDisk, names: ReadonlyMap<string, string>): UiStickyDisk => ({
	id: disk.id,
	accountId: disk.accountId,
	name: disk.name,
	...(disk.description === undefined || disk.description === "" ? {} : { description: disk.description }),
	sizeGb: disk.sizeGb,
	...(disk.head === undefined ? {} : { head: disk.head }),
	versions: (disk.versions ?? []).map((version) => {
		const hostName = names.get(version.hostId);
		return {
			id: version.id,
			hostId: version.hostId,
			...(hostName === undefined ? {} : { hostName }),
			sizeBytes: version.sizeBytes,
			allocatedBytes: version.allocatedBytes,
			createdAt: version.createdAt,
		};
	}),
	...(disk.poolId === undefined ? {} : { poolId: disk.poolId }),
	createdAt: disk.createdAt,
});

export function stickyDisksSource(context: Context): UiStickyDisks {
	const { api, caller } = context;
	return {
		list: async (accountId) => {
			const [{ items }, names] = await Promise.all([
				api.listStickyDisks({ account: accountId }),
				readHostNames(context, accountId),
			]);
			// The list has each disk's versions, but from an older gateway, where each is read for them; one deleted between
			// the two is gone.
			const read = await Promise.all(
				items.map((disk) =>
					disk.versions !== undefined
						? disk
						: api.getStickyDisk(disk.id).catch((caught: unknown) => {
								if (caught instanceof KantelApiError && caught.code === "not_found") return undefined;
								throw caught;
							}),
				),
			);
			return read.flatMap((disk) => (disk === undefined ? [] : [stickyDiskOf(disk, names)]));
		},
		// The account's own pools, and a super-admin's the deployment's shared ones too: a create names either.
		pools: async (accountId) => {
			const [own, shared] = await Promise.all([
				accountPools(context, accountId),
				caller.superAdmin ? unlessRefused(async () => (await api.listPools()).items, [] as readonly Pool[]) : [],
			]);
			return [...own, ...shared.map((pool): UiStickyDiskPool => ({ ...poolOf(pool), shared: true }))];
		},
		// A new disk has no versions, so no host to name.
		create: async (input) =>
			stickyDiskOf(
				await api.createStickyDisk({
					account: input.accountId,
					name: input.name,
					sizeGb: input.sizeGb,
					...(input.description === undefined ? {} : { description: input.description }),
					...(input.poolId === undefined ? {} : { pool: input.poolId }),
				}),
				context.hostNames,
			),
		remove: (id) => api.deleteStickyDisk(id),
	};
}
