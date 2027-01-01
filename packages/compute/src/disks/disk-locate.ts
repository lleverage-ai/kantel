/**
 * Answers a host that wants a version of an object (`disk.locate`): its block map's digest, the hosts in its own pool
 * that hold it, and a grant to fetch it from them, by each kind's own rules (`disks/disk-holders.ts`). It only reads
 * the store, and signs with the grant key (`disk-grant-keys.ts`).
 */
import { KantelError } from "@kantel/contracts";
import { memoryRestoresOn } from "../backend.ts";
import type { Sealer } from "../secrets.ts";
import type { ComputeStore, StoredHost } from "../store.ts";
import { GRANT_KEY_UNAVAILABLE, type GrantKeys } from "./disk-grant-keys.ts";
import {
	ROOTFS_KEY,
	ROOTFS_VERSION,
	SNAPSHOT_ID,
	snapshotVersion,
	TEMPLATE_SNAPSHOT_ID,
	TEMPLATE_VERSION,
} from "./disk-objects.ts";
import type { DiskSnapshotRecords } from "./disk-snapshot-records.ts";
import { DISK_KINDS, type DiskKind, GRANT_TTL_MS } from "./grants.ts";

/** A host's request for a version of an object (`disk.locate`). */
export interface DiskLocateRequest {
	readonly kind: string;
	readonly objectId: string;
	readonly version: string;
}

/** The answer to `disk.locate`. */
export interface DiskLocation {
	/** The version's block map digest, once the catalogue has it. */
	readonly mapDigest?: string;
	/** The online hosts in the asker's pool that hold it, with their mesh addresses; none, possibly. */
	readonly holders: readonly { readonly hostId: string; readonly address: string }[];
	/** A signed grant (`grants.ts`) to fetch it from `holders`; absent when there are none. */
	readonly grant?: string;
}

export interface DiskLocatorOptions {
	readonly store: Pick<
		ComputeStore,
		"diskHolders" | "pools" | "stickyDisks" | "stickyDiskVersions" | "templateSnapshots"
	>;
	readonly now: () => number;
	/** Sticky disks are on: their versions are synced. */
	readonly stickyDisks: boolean;
	/** Templates are on: their root filesystems and snapshots are synced. */
	readonly templates: boolean;
	/** Seals the grant key; absent when nothing can be sealed (a persistent store without a secrets key). */
	readonly sealer: Sealer | undefined;
	/** Every host the compute plane knows, revoked ones too, with its state and pool. */
	readonly hosts: () => Promise<readonly StoredHost[]>;
	/** A host's mesh address, when it has one. */
	readonly meshAddress: (hostId: string) => string | undefined;
	/** Saved snapshots are synced: sticky disks or templates on. */
	readonly snapshots: boolean;
	readonly signer: GrantKeys["signer"];
	readonly savedSnapshot: DiskSnapshotRecords["savedSnapshot"];
}

export interface DiskLocator {
	/** Answers `disk.locate` from `hostId`. */
	locate(hostId: string, request: DiskLocateRequest): Promise<DiskLocation>;
}

export function createDiskLocator(options: DiskLocatorOptions): DiskLocator {
	const { store, now, sealer, snapshots, signer, savedSnapshot } = options;

	/**
	 * `disk.locate` for a template's root filesystem: the holders in the asker's pool (which made or fetched their copy
	 * there) of its architecture that hold the map digest most of them hold (of two as many, the one held longest), and
	 * that digest, with a grant naming the pool's owner. None, and no digest, when no other such host holds it.
	 */
	async function locateRootfs(hostId: string, request: DiskLocateRequest): Promise<DiskLocation> {
		if (!options.templates) throw new KantelError("not_supported", "Templates are off here");
		if (sealer === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
		if (!ROOTFS_KEY.test(request.objectId) || request.version !== ROOTFS_VERSION) {
			throw new KantelError("not_found", "No such template root filesystem");
		}
		const hosts = new Map((await options.hosts()).map((host) => [host.id, host]));
		const asker = hosts.get(hostId);
		if (asker === undefined || asker.state === "revoked" || asker.poolId === undefined) {
			throw new KantelError("not_found", "No such template root filesystem");
		}
		const byDigest = new Map<string, { hostId: string; address: string; since: number }[]>();
		for (const holder of await store.diskHolders.list({ objectId: request.objectId })) {
			if (holder.kind !== "rootfs" || holder.version !== ROOTFS_VERSION || holder.state !== "held") continue;
			if (holder.hostId === hostId || holder.mapDigest === undefined) continue;
			const host = hosts.get(holder.hostId);
			// Online (a draining host still serves), and in the asker's pool, where it made or fetched the copy: pools never
			// share data.
			if (host === undefined || (host.state !== "online" && host.state !== "draining")) continue;
			if (host.poolId !== asker.poolId || holder.poolId !== asker.poolId) continue;
			// Of the asker's architecture: a base's digest, or an image reference, names one image for each.
			if (host.arch !== asker.arch) continue;
			const address = options.meshAddress(host.id);
			if (address === undefined) continue;
			byDigest.set(holder.mapDigest, [
				...(byDigest.get(holder.mapDigest) ?? []),
				{ hostId: host.id, address, since: holder.since },
			]);
		}
		const pool = await store.pools.get(asker.poolId);
		return granted("rootfs", request, hostId, asker.accountId ?? pool?.owner ?? "", byDigest);
	}

	/**
	 * The holders with the map digest most of them hold (of two as many, the one held longest), that digest, and a grant
	 * to fetch the version from them signed for `accountId`. None, and no digest, when there are none.
	 */
	async function granted(
		kind: DiskKind,
		request: DiskLocateRequest,
		hostId: string,
		accountId: string,
		byDigest: ReadonlyMap<string, readonly { hostId: string; address: string; since: number }[]>,
	): Promise<DiskLocation> {
		let best: { mapDigest: string; holders: readonly { hostId: string; address: string; since: number }[] } | undefined;
		const oldest = (list: readonly { readonly since: number }[]) => Math.min(...list.map((each) => each.since));
		for (const [mapDigest, holders] of byDigest) {
			if (
				best === undefined ||
				holders.length > best.holders.length ||
				(holders.length === best.holders.length && oldest(holders) < oldest(best.holders))
			) {
				best = { mapDigest, holders };
			}
		}
		if (best === undefined || sealer === undefined) return { holders: [] };
		const signing = await signer(sealer);
		const holders = best.holders.map(({ hostId, address }) => ({ hostId, address }));
		const grant = await signing.sign({
			kind,
			objectId: request.objectId,
			version: request.version,
			accountId,
			from: holders.map((holder) => holder.hostId),
			to: hostId,
			exp: now() + GRANT_TTL_MS,
		});
		return { mapDigest: best.mapDigest, holders, grant };
	}

	/**
	 * `disk.locate` for a template snapshot: the online holders in the asker's pool (which built or fetched their copy
	 * there) whose copy's memory restores on the asker (`memoryRestoresOn`), with the map digest most of them hold, and a
	 * grant naming the snapshot's account. Only of a snapshot still in use (`ready` or `stale`), of the asker's pool, to
	 * a host that may have the account's data. None, and no digest, when no other such host holds one: the asker builds
	 * its own.
	 */
	async function locateTemplate(hostId: string, request: DiskLocateRequest): Promise<DiskLocation> {
		if (!options.templates) throw new KantelError("not_supported", "Templates are off here");
		if (sealer === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
		const missing = () => new KantelError("not_found", "No such template snapshot");
		if (!TEMPLATE_SNAPSHOT_ID.test(request.objectId) || request.version !== TEMPLATE_VERSION) throw missing();
		const entry = await store.templateSnapshots.get(request.objectId);
		if (entry === undefined || (entry.state !== "ready" && entry.state !== "stale")) throw missing();
		const hosts = new Map((await options.hosts()).map((host) => [host.id, host]));
		const asker = hosts.get(hostId);
		if (
			asker === undefined ||
			asker.state === "revoked" ||
			asker.poolId === undefined ||
			(asker.accountId !== undefined && asker.accountId !== entry.accountId) ||
			(entry.key.poolId !== undefined && entry.key.poolId !== asker.poolId)
		) {
			throw missing();
		}
		const byDigest = new Map<string, { hostId: string; address: string; since: number }[]>();
		for (const holder of await store.diskHolders.list({ objectId: request.objectId })) {
			if (holder.kind !== "template" || holder.version !== TEMPLATE_VERSION || holder.state !== "held") continue;
			if (holder.hostId === hostId || holder.mapDigest === undefined) continue;
			const host = hosts.get(holder.hostId);
			// Online (a draining host still serves), and in the asker's pool, where it built or fetched the copy.
			if (host === undefined || (host.state !== "online" && host.state !== "draining")) continue;
			if (host.poolId !== asker.poolId || holder.poolId !== asker.poolId) continue;
			// Its memory made on the asker's CPU and one of its runtimes: no other copy restores there.
			if (!memoryRestoresOn(asker, holder)) continue;
			const address = options.meshAddress(host.id);
			if (address === undefined) continue;
			byDigest.set(holder.mapDigest, [
				...(byDigest.get(holder.mapDigest) ?? []),
				{ hostId: host.id, address, since: holder.since },
			]);
		}
		return granted("template", request, hostId, entry.accountId, byDigest);
	}

	/**
	 * `disk.locate` for a saved snapshot's version: the holders, in the snapshot's pool and of the asker's architecture,
	 * that hold the map digest most of them hold, with a grant naming the snapshot's account. Only to a host in that
	 * pool that may have the account's data; none, and no digest, when no other such host holds it.
	 */
	async function locateSnapshot(hostId: string, request: DiskLocateRequest): Promise<DiskLocation> {
		if (!snapshots)
			throw new KantelError("not_supported", "Sticky disks and templates are off here, so hosts sync no snapshots");
		if (sealer === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
		const missing = () => new KantelError("not_found", "No such saved snapshot");
		if (!SNAPSHOT_ID.test(request.objectId) || !snapshotVersion(request.version)) throw missing();
		const hosts = new Map((await options.hosts()).map((host) => [host.id, host]));
		const asker = hosts.get(hostId);
		if (asker === undefined || asker.state === "revoked" || asker.poolId === undefined) throw missing();
		const held = (await store.diskHolders.list({ objectId: request.objectId })).filter(
			(holder) => holder.kind === "snapshot",
		);
		const found = await savedSnapshot(request.objectId, held, hostId);
		// None the catalogue has: deleted (a host fetching it then drops its copy), or never reported by its host.
		if (found === undefined) throw missing();
		const { record } = found;
		const poolId = record.poolId ?? (found.hostId === undefined ? undefined : hosts.get(found.hostId)?.poolId);
		// A host an account added may have only that account's data; and a snapshot is only its pool's hosts'.
		if ((asker.accountId !== undefined && asker.accountId !== record.accountId) || poolId !== asker.poolId) {
			throw missing();
		}
		const byDigest = new Map<string, { hostId: string; address: string; since: number }[]>();
		for (const holder of held) {
			if (holder.version !== request.version || holder.state !== "held" || holder.mapDigest === undefined) continue;
			// A copy of this snapshot, not of another ref that shares its ID.
			if (holder.ref !== found.ref) continue;
			if (holder.hostId === hostId) continue;
			const host = hosts.get(holder.hostId);
			// Online (a draining host still serves), in the snapshot's pool, and of the asker's architecture.
			if (host === undefined || (host.state !== "online" && host.state !== "draining")) continue;
			if (host.poolId !== poolId || host.arch !== asker.arch) continue;
			const address = options.meshAddress(host.id);
			if (address === undefined) continue;
			byDigest.set(holder.mapDigest, [
				...(byDigest.get(holder.mapDigest) ?? []),
				{ hostId: host.id, address, since: holder.since },
			]);
		}
		return granted("snapshot", request, hostId, record.accountId, byDigest);
	}

	return {
		async locate(hostId, request) {
			if (!(DISK_KINDS as readonly string[]).includes(request.kind)) {
				throw new KantelError("invalid", `There is no kind of disk ${JSON.stringify(request.kind)}`);
			}
			if (request.kind === "rootfs") return locateRootfs(hostId, request);
			if (request.kind === "template") return locateTemplate(hostId, request);
			if (request.kind === "snapshot") return locateSnapshot(hostId, request);
			if (request.kind !== "sticky") {
				throw new KantelError("not_supported", `Kantel keeps no copies of ${request.kind} objects yet`);
			}
			if (!options.stickyDisks) throw new KantelError("not_supported", "Sticky disks are off here");
			if (sealer === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
			const missing = () => new KantelError("not_found", "No such version of that sticky disk");
			const version = await store.stickyDiskVersions.get(request.version);
			if (version === undefined || version.diskId !== request.objectId) throw missing();
			const disk = await store.stickyDisks.get(version.diskId);
			if (disk === undefined || disk.deletedAt !== undefined) throw missing();
			const hosts = new Map((await options.hosts()).map((host) => [host.id, host]));
			const asker = hosts.get(hostId);
			// A host an account added may have only that account's data; a shared host may have any account's. A disk with a
			// pool is only its pool's hosts'.
			if (
				asker === undefined ||
				asker.state === "revoked" ||
				asker.poolId === undefined ||
				(asker.accountId !== undefined && asker.accountId !== version.accountId) ||
				(disk.poolId !== undefined && disk.poolId !== asker.poolId)
			) {
				throw missing();
			}
			const holders: { hostId: string; address: string }[] = [];
			for (const holder of await store.diskHolders.list({ objectId: version.diskId })) {
				if (holder.kind !== "sticky" || holder.version !== version.id || holder.state !== "held") continue;
				if (holder.hostId === hostId) continue;
				const host = hosts.get(holder.hostId);
				// Online (a draining host still serves), and in the asker's pool: pools never share data.
				if (host === undefined || (host.state !== "online" && host.state !== "draining")) continue;
				if (host.poolId !== asker.poolId) continue;
				const address = options.meshAddress(host.id);
				if (address === undefined) continue;
				holders.push({ hostId: host.id, address });
			}
			const mapDigest = version.mapDigest === undefined ? {} : { mapDigest: version.mapDigest };
			if (holders.length === 0) return { ...mapDigest, holders };
			const signing = await signer(sealer);
			const grant = await signing.sign({
				kind: "sticky",
				objectId: version.diskId,
				version: version.id,
				accountId: version.accountId,
				from: holders.map((holder) => holder.hostId),
				to: hostId,
				exp: now() + GRANT_TTL_MS,
			});
			return { ...mapDigest, holders, grant };
		},
	};
}
