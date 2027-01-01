/**
 * Sticky disks' heads sent ahead to the hosts that use them, so the next sandbox there starts warm: which hosts those
 * are, written down as sandboxes start, and the sending.
 */
import type { SandboxBackend } from "../backend.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import { type ComputeStore, STICKY_PREFETCH_MS, type StoredSandbox } from "../store.ts";
import type { DiskHolders } from "./disk-holders.ts";

export interface StickyDiskPrefetchOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** `KANTEL_STICKY_DISKS`. */
	readonly stickyDisks?: boolean;
	readonly hosts: Pick<HostRegistry, "ensureHosts">;
	readonly diskHolders: Pick<DiskHolders, "holdersOf" | "locate">;
}

export interface StickyDiskPrefetch {
	noteStickyRuns(sandbox: StoredSandbox): Promise<void>;
	/** Sends a version to the hosts that use its disk, while it is still the disk's head. */
	prefetchStickyHead(diskId: string, versionId: string): Promise<void>;
}

export function createStickyDiskPrefetch(options: StickyDiskPrefetchOptions): StickyDiskPrefetch {
	const { store, backend, now, diskHolders } = options;
	const { ensureHosts } = options.hosts;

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

	return { noteStickyRuns, prefetchStickyHead };
}
