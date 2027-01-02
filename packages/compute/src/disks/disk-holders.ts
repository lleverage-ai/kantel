/**
 * The disk store's catalogue of copies (docs/design/disk-store.md, 2c): which hosts hold which versions of each object
 * (`StoredDiskHolder`), and the answer to a host that wants a version (`disk.locate`): its block map's digest, the hosts
 * in its own pool that hold it, and a grant to fetch it from them, signed with the control plane's grant key.
 *
 * Holders are reconciled from each capacity report a host sends (`recordHoldings`), so they are the copies hosts say
 * they have. Four kinds so far:
 *
 * - `sticky`: a sticky disk's versions, each in the catalogue (`StoredStickyDiskVersion`) with its map digest; a host
 *   holds only versions the catalogue has, of an account whose data it may have.
 * - `rootfs`: a template's root filesystem (`images/templates/<key>.ext4` on a host), its ID the key and its one version
 *   `1`. No record of its own: each holder carries the map digest its host reported, as two hosts that each built one
 *   before they synced may hold different bytes under one key, and the pool its host made it in, as the host stamped it
 *   (`HostWelcome.poolId` when it built it or began fetching it). It is offered only in that pool, and only while its
 *   host is there too.
 *   `disk.locate` answers the digest most of the asker's pool's holders of its architecture have, and only those
 *   holders.
 * - `template`: a template snapshot (`template-snapshots/<id>` on a host), its ID the snapshot's and its one version
 *   `1`, with its record in `templateSnapshots`. A copy is a host's own build of the entry or one it fetched, so each
 *   holder carries its host's map digest, pool stamp, and what its memory was made on (its CPU and runtime), and a host
 *   holds only copies of an account whose data it may have. `disk.locate` answers only holders whose copy restores on
 *   the asker (`memoryRestoresOn`), of a snapshot still in use, in the asker's pool, with the digest most of them have.
 * - `snapshot`: a saved snapshot (`snapshots/<id>/` on a host), its ID the host's snapshot ID (a ref's, `{hostId}/{id}`,
 *   or the whole of one naming no host), a version for each of its block-mapped files: `disk` and `memory`, and the
 *   files on its machine's drives (`sticky<k>`, `bundle<i>`), which a copy fetches before its memory. Its record is the
 *   snapshot's (`StoredSnapshot`, by its ID alone or a ref naming one of its holders and the ID): a host holds a
 *   version only of a saved snapshot the catalogue has, of an account whose data it may have, and is offered it only in
 *   the snapshot's pool, of its architecture. Each holder carries the map digest its host reported. Synced wherever
 *   there is a grant key (sticky disks or templates on): its hosts fetch it from each other over the same mesh.
 *
 * Put together here from its parts: `disk-grant-keys.ts` (the key grants are signed with), `disk-locate.ts` (`disk.locate`),
 * `disk-holdings.ts` (hosts' reports, `holdings-report.ts`, reconciled by the rules in `holdings-outcomes.ts`) with
 * `disk-fetches.ts` (the fetches in them), and `disk-holder-records.ts` (holders recorded and forgotten one object at a
 * time). They share `disk-objects.ts` (what hosts name objects) and `disk-snapshot-records.ts` (the record of a snapshot
 * a host names).
 */

import type { ComputeStore } from "../store.ts";
import { createDiskFetches, type DiskFetchesOptions } from "./disk-fetches.ts";
import { createGrantKeys, type GrantKeys, type GrantKeysOptions } from "./disk-grant-keys.ts";
import {
	createDiskHolderRecords,
	type DiskHolderRecords,
	type DiskHolderRecordsOptions,
} from "./disk-holder-records.ts";
import { createDiskHoldings, type DiskHoldings, type DiskHoldingsOptions } from "./disk-holdings.ts";
import { createDiskLocator, type DiskLocator, type DiskLocatorOptions } from "./disk-locate.ts";
import { createDiskSnapshotRecords } from "./disk-snapshot-records.ts";
import type { DiskKind } from "./grants.ts";

export interface DiskHolders
	extends DiskHoldings,
		DiskHolderRecords,
		DiskLocator,
		Pick<GrantKeys, "grant" | "keys" | "rotate"> {
	/** Whether saved snapshots are synced here (sticky disks or templates on, and a grant key): hosts fetch them. */
	readonly syncsSnapshots: boolean;
}

/** What its parts need besides each other. */
type DiskHoldersOptions = { readonly store: ComputeStore } & GrantKeysOptions &
	Omit<DiskLocatorOptions, "savedSnapshot" | "signer" | "snapshots"> &
	Omit<DiskFetchesOptions, "savedSnapshot" | "synced"> &
	Omit<DiskHoldingsOptions, "fetching" | "snapshotRecords" | "snapshots" | "synced"> &
	Omit<DiskHolderRecordsOptions, "forgetHost">;

export function createDiskHolders(options: DiskHoldersOptions): DiskHolders {
	/** Saved snapshots are synced where there is a grant key: sticky disks or templates on. */
	const snapshots = options.stickyDisks || options.templates;

	/**
	 * Whether a kind's copies are synced here: sticky disks' with them on, root filesystems' and templates' with
	 * templates, saved snapshots' with either.
	 */
	const synced = (kind: string): kind is DiskKind =>
		kind === "sticky"
			? options.stickyDisks
			: kind === "rootfs" || kind === "template"
				? options.templates
				: kind === "snapshot" && snapshots;

	const snapshotRecords = createDiskSnapshotRecords(options);
	const { savedSnapshot } = snapshotRecords;
	const { signer, grant, keys, rotate } = createGrantKeys(options);
	const { fetching } = createDiskFetches({ ...options, synced, savedSnapshot });
	const holdings = createDiskHoldings({ ...options, snapshots, synced, snapshotRecords, fetching });
	const { forgetHost } = holdings;

	return {
		syncsSnapshots: snapshots && options.sealer !== undefined,
		...holdings,
		...createDiskHolderRecords({ ...options, forgetHost }),
		...createDiskLocator({ ...options, snapshots, signer, savedSnapshot }),
		grant,
		keys,
		rotate,
	};
}
