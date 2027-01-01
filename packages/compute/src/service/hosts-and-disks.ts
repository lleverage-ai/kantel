/**
 * The hosts sandboxes go on, in their pools, and the bytes on them: which host holds which disk version, and what
 * becomes of snapshots' bytes there.
 *
 * Needs the ground. Before everything that asks where a sandbox is or may go, which is all but the ground. What is asked
 * of a host by whoever runs it (its routes, its reports) is `fleet.ts`.
 */
import { createDiskHolders } from "../disks/disk-holders.ts";
import { STICKY_REPORT_GRACE_MS } from "../disks/sticky-disk-sweep.ts";
import { createHostRegistry } from "../hosts/host-registry.ts";
import { createPoolRecords } from "../hosts/pools.ts";
import { neverPlaced } from "../sandbox-records.ts";
import type { ComputeServiceOptions } from "../service-types.ts";
import { createSnapshotBytes } from "../snapshots/snapshot-bytes.ts";
import { createTemplateChanges } from "../templates/template-changes.ts";
import type { Ground } from "./ground.ts";

export type HostsAndDisks = ReturnType<typeof createHostsAndDisks>;

export function createHostsAndDisks(
	options: ComputeServiceOptions,
	groups: {
		readonly ground: Ground;
	},
) {
	const { base } = groups.ground;
	const { store, backend, now, work } = base;
	const { keepGoing } = work;
	const { sealer } = options;

	// The hosts, in their pools, and which a sandbox may go on (`pools.ts`, `host-registry.ts`).
	const pools = createPoolRecords({ store, now });
	const templateChanges = createTemplateChanges();
	const hostRegistry = createHostRegistry({
		...base,
		pools,
		templates: templateChanges,
		...(options.sharedHosts === undefined ? {} : { sharedHosts: options.sharedHosts }),
		...(options.accountHosts === undefined ? {} : { accountHosts: options.accountHosts }),
		...(options.requireConfinedVms === undefined ? {} : { requireConfinedVms: options.requireConfinedVms }),
	});
	const { ensureHosts, hostMeshAddress } = hostRegistry;

	// Which hosts hold which disk versions, and grants to fetch them from each other (`disks/disk-holders.ts`).
	const diskHolders = createDiskHolders({
		store,
		now,
		stickyDisks: options.stickyDisks === true,
		templates: options.templates === true,
		sealer,
		hosts: ensureHosts,
		meshAddress: (hostId) => hostMeshAddress.get(hostId),
		reportGraceMs: STICKY_REPORT_GRACE_MS,
		// Connected hosts are told at once; the hosts service's check on their heartbeats makes good a telling missed.
		keysChanged: () => {
			if (backend.diskSync !== undefined) keepGoing(backend.diskSync.grantKeysChanged(), "grant-keys");
		},
		// A copy of a saved snapshot the catalogue no longer has, whatever became of its record: deleted from its host.
		deleteSnapshotCopy: (hostId, objectId) => backend.deleteSnapshot(`${hostId}/${objectId}`),
	});

	// Snapshots' bytes on their hosts (`snapshot-bytes.ts`).
	const snapshotBytes = createSnapshotBytes({
		...base,
		...(options.snapshotExpiry === undefined ? {} : { snapshotExpiry: options.snapshotExpiry }),
		...(options.snapshotExpiryDelayMs === undefined ? {} : { snapshotExpiryDelayMs: options.snapshotExpiryDelayMs }),
		hosts: hostRegistry,
		diskHolders,
		neverPlaced,
	});

	return { pools, templateChanges, hostRegistry, diskHolders, snapshotBytes };
}
