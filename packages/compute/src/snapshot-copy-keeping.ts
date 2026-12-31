/**
 * Keeps saved snapshots' copies on their hosts (`snapshot-copies.ts` picks where): asks hosts to fetch them, and says
 * which hosts a sandbox made from a snapshot can start on.
 */
import { KantelError } from "@kantel/contracts";
import type { SnapshotCopies } from "./backend.ts";
import type { SnapshotBytes, SnapshotBytesOptions } from "./snapshot-bytes.ts";
import { COPY_RETRY_MS, type CopyHost, copyTarget, keepingCopies, SNAPSHOT_COPIES } from "./snapshot-copies.ts";
import { refHost, refId } from "./snapshot-refs.ts";
import { fullSize } from "./snapshot-sizes.ts";
import {
	diskHolderId,
	type StoredAccount,
	type StoredDiskHolder,
	type StoredHost,
	type StoredSnapshot,
} from "./store.ts";

export interface SnapshotCopyKeeping {
	snapshotCopiesOf(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		poolId: string | undefined,
	): Promise<SnapshotCopies>;
	keepCopiesOf(ref: string): Promise<void>;
	keepEverySnapshotsCopies(): Promise<void>;
	sendSnapshotFetch(hostId: string, ref: string): Promise<void>;
}

export function createSnapshotCopyKeeping(
	options: Omit<SnapshotBytesOptions, "neverPlaced"> & Pick<SnapshotBytes, "hostOfSnapshot" | "holdsMemory">,
): SnapshotCopyKeeping {
	const { store, backend, now, diskHolders, hostOfSnapshot, holdsMemory } = options;
	const { closed } = options.work;
	const { ensureHosts, hostMeshAddress } = options.hosts;

	/**
	 * Has `hostId` fetch a saved snapshot's disk (`ref`) from the hosts in its pool that hold it, as its own `disk.locate`
	 * would find them; its memory follows where it restores there. The host is recorded fetching it first, so a delete of
	 * the snapshot meanwhile reaches it at once, as one before its first report of the copy does; kept when the call fails,
	 * as the host may have started it anyway. A fast path only: whatever it misses, the host's report of a copy of a
	 * snapshot the catalogue no longer has gets it deleted (`DiskHolders.recordHoldings`), and the host asks before it
	 * publishes one. `conflict` when no other host there holds it.
	 */
	async function sendSnapshotFetch(hostId: string, ref: string): Promise<void> {
		if (backend.fetchDisk === undefined) {
			throw new KantelError("not_supported", "This deployment's hosts don't fetch disks from each other");
		}
		const objectId = refId(ref);
		const request = { kind: "snapshot", objectId, version: "disk" };
		const location = await diskHolders.locate(hostId, request);
		if (location.holders.length === 0) {
			throw new KantelError("conflict", "No other host in the host's pool holds that snapshot where it can fetch it");
		}
		await diskHolders.recordSnapshotFetch(objectId, "disk", hostId, ref);
		await backend.fetchDisk(hostId, { ...request, ...location });
	}

	/**
	 * Every host as saved snapshots' copies are counted and placed (`CopyHost`): its record's state, pool, owner and
	 * fingerprints, and what the backend says of its features, connection and free disk; its mesh address only while its
	 * pool syncs (`hostMeshAddress`).
	 */
	async function copyHosts(): Promise<Map<string, CopyHost>> {
		const read = backend.capabilities();
		const [records, capabilities] = await Promise.all([ensureHosts(read), read]);
		const reported = new Map(capabilities.hosts.map((host) => [host.id, host]));
		const hosts = new Map<string, CopyHost>();
		for (const record of records) {
			const host = reported.get(record.id);
			const meshAddress = hostMeshAddress.get(record.id);
			hosts.set(record.id, {
				id: record.id,
				state: record.state,
				...(record.poolId === undefined ? {} : { poolId: record.poolId }),
				...(record.accountId === undefined ? {} : { accountId: record.accountId }),
				...(record.arch === undefined ? {} : { arch: record.arch }),
				...(record.lastSeenAt === undefined ? {} : { lastSeenAt: record.lastSeenAt }),
				...(record.cpuFingerprint === undefined ? {} : { cpuFingerprint: record.cpuFingerprint }),
				...(record.runtimeFingerprints === undefined ? {} : { runtimeFingerprints: record.runtimeFingerprints }),
				...(record.savedSnapshotBytesLimit === undefined
					? {}
					: { savedSnapshotBytesLimit: record.savedSnapshotBytesLimit }),
				...(meshAddress === undefined ? {} : { meshAddress }),
				// One the backend no longer has isn't connected, whatever its record says.
				connected: host !== undefined && host.connected !== false,
				...(host?.features === undefined ? {} : { features: host.features }),
				...(host?.freeDiskGb === undefined ? {} : { freeDiskGb: host.freeDiskGb }),
			});
		}
		return hosts;
	}

	/** Per-account saved snapshot byte usage by host, kept for one copy-keeping pass and updated as copies are claimed. */
	interface AccountUsage {
		readonly byHost: Map<string, { readonly refs: Map<string, number>; total: number }>;
		readonly sizeByRef: Map<string, number>;
	}

	interface CopyPassRead {
		readonly hosts: ReadonlyMap<string, CopyHost>;
		readonly holders: Map<string, StoredDiskHolder[]>;
		readonly accounts: Map<string, Promise<StoredAccount | undefined>>;
		readonly savedByAccount: ReadonlyMap<string, readonly StoredSnapshot[]>;
		readonly sandboxHosts: Map<string, string | undefined>;
		readonly accountUsage: Map<string, AccountUsage>;
	}

	/** Batch-loads `hostId` for every snapshot in `snapshots` that names no host on its record or ref, memoised in `cache`. */
	async function resolveSandboxHosts(
		snapshots: readonly StoredSnapshot[],
		cache: Map<string, string | undefined>,
	): Promise<void> {
		const missing: string[] = [];
		for (const snapshot of snapshots) {
			if (snapshot.hostId !== undefined || (snapshot.ref !== undefined && refHost(snapshot.ref) !== undefined))
				continue;
			if (snapshot.sandboxId === undefined || cache.has(snapshot.sandboxId)) continue;
			missing.push(snapshot.sandboxId);
		}
		if (missing.length === 0) return;
		const unique = [...new Set(missing)];
		for (const id of unique) cache.set(id, undefined);
		for (const sandbox of await store.sandboxesRead(unique)) cache.set(sandbox.id, sandbox.hostId);
	}

	/** The host `snapshot` was taken on, using `cache` where provided rather than reading its sandbox one by one. */
	async function hostOf(
		snapshot: StoredSnapshot,
		cache?: Map<string, string | undefined>,
	): Promise<string | undefined> {
		const named = snapshot.hostId ?? (snapshot.ref === undefined ? undefined : refHost(snapshot.ref));
		if (named !== undefined) return named;
		if (snapshot.sandboxId === undefined) return undefined;
		if (cache !== undefined) {
			await resolveSandboxHosts([snapshot], cache);
			return cache.get(snapshot.sandboxId);
		}
		return hostOfSnapshot(snapshot);
	}

	/** Adds `size` for `ref` on `hostId` into `usage`, keeping the largest full size seen for `ref` on that host. */
	function recordHostRef(usage: AccountUsage, hostId: string, ref: string, size: number): void {
		let entry = usage.byHost.get(hostId);
		if (entry === undefined) {
			entry = { refs: new Map(), total: 0 };
			usage.byHost.set(hostId, entry);
		}
		const previous = entry.refs.get(ref) ?? 0;
		if (size > previous) {
			entry.refs.set(ref, size);
			entry.total += size - previous;
		}
	}

	/**
	 * Keeps a saved snapshot on `SNAPSHOT_COPIES` hosts of its pool (`snapshot-copies.ts`): where it has fewer, the host
	 * `copyTarget` picks is told to fetch it (`sendSnapshotFetch`). Only a saved snapshot named by its ID alone (an older
	 * ref's host-local ID may name another snapshot on the host that would fetch it), where snapshots are synced, in an
	 * account with `snapshotCopies` on. One ask for each snapshot every `COPY_RETRY_MS`, of every gateway, unless the last
	 * was answered (its host holds the copy): written over its record as it was read (`StoredSnapshot.copying`), which the
	 * next pick passes that host over by while it hasn't it.
	 * `read` is a pass's one read of what it needs for every snapshot; absent, it is read for this one.
	 */
	async function keepSnapshotCopies(snapshot: StoredSnapshot, read?: CopyPassRead): Promise<void> {
		const { ref } = snapshot;
		if (backend.fetchDisk === undefined || !diskHolders.syncsSnapshots) return;
		if (snapshot.kind !== "saved" || snapshot.state !== "ready" || ref === undefined || refHost(ref) !== undefined)
			return;
		let account = read?.accounts.get(snapshot.accountId);
		if (account === undefined) {
			account = store.accounts.get(snapshot.accountId);
			read?.accounts.set(snapshot.accountId, account);
		}
		const owner = await account;
		if (owner === undefined || owner.closedAt !== undefined || owner.snapshotCopies === false) return;
		const holders = (
			read === undefined
				? ((await diskHolders.holdersOf("snapshot", ref)).get("disk") ?? [])
				: (read.holders.get(ref) ?? [])
		).filter((holder) => holder.ref === ref && holder.version === "disk");
		// Nothing to copy from until its host has reported it.
		if (!holders.some((holder) => holder.state === "held")) return;
		const hosts = read?.hosts ?? (await copyHosts());
		const poolId =
			snapshot.poolId ??
			(await hostOf(snapshot, read?.sandboxHosts).then((taken) =>
				taken === undefined ? undefined : hosts.get(taken)?.poolId,
			));
		if (poolId === undefined) return;
		const at = now();
		if (keepingCopies(holders, hosts, poolId, at).length >= SNAPSHOT_COPIES) return;
		const target = copyTarget(snapshot, holders, await withAllowances(snapshot, hosts, read), poolId, at);
		if (target === undefined) return;
		// An ask the host it named has answered (it holds the copy) holds back no other.
		const held = new Set(holders.filter((holder) => holder.state === "held").map((holder) => holder.hostId));
		const claimed = await store.snapshots.update(snapshot.id, (latest) =>
			latest.state !== "ready" ||
			(latest.copying !== undefined && latest.copying.at > at - COPY_RETRY_MS && !held.has(latest.copying.hostId))
				? undefined
				: { ...latest, copying: { hostId: target, at } },
		);
		if (claimed === undefined) return;
		// Counted as fetching it for the rest of the pass, so a host's allowance isn't spent twice.
		if (read !== undefined) {
			const list = read.holders.get(ref) ?? [];
			list.push({
				id: diskHolderId("snapshot", refId(ref), "disk", target),
				kind: "snapshot",
				objectId: refId(ref),
				version: "disk",
				hostId: target,
				state: "fetching",
				since: at,
				ref,
			});
			read.holders.set(ref, list);
			const usage = read.accountUsage.get(snapshot.accountId);
			if (usage !== undefined) {
				const size = Math.max(usage.sizeByRef.get(ref) ?? 0, fullSize(snapshot));
				usage.sizeByRef.set(ref, size);
				recordHostRef(usage, target, ref, size);
			}
		}
		// One that fails is asked of another host on a later pass: this one is passed over meanwhile.
		await sendSnapshotFetch(target, ref).catch(() => undefined);
	}

	/**
	 * `hosts` with what `snapshot`'s account may still keep in saved snapshots on each that limits it
	 * (`CopyHost.savedBytesLeft`): its limit less the full size of each of the account's saved snapshots there, by ref,
	 * once each, whether the host saved it or holds or is fetching a copy (`savedBytesOver` counts its own saves alone,
	 * so a copy never keeps an account from saving), all but `snapshot` itself, which `copyTarget` adds. A host without a
	 * limit is as it was.
	 */
	async function withAllowances(
		snapshot: StoredSnapshot,
		hosts: ReadonlyMap<string, CopyHost>,
		read?: CopyPassRead,
	): Promise<ReadonlyMap<string, CopyHost>> {
		const limited = [...hosts.values()].filter((host) => host.savedSnapshotBytesLimit !== undefined);
		if (limited.length === 0) return hosts;
		let usage = read?.accountUsage.get(snapshot.accountId);
		if (usage === undefined) {
			const saved =
				read?.savedByAccount.get(snapshot.accountId) ??
				(await store.snapshots.list({ accountId: snapshot.accountId, kind: "saved" })).filter(
					(record) => record.state !== "deleting" && record.ref !== undefined,
				);
			const sandboxHosts = read?.sandboxHosts ?? new Map<string, string | undefined>();
			await resolveSandboxHosts(saved, sandboxHosts);
			usage = { byHost: new Map(), sizeByRef: new Map() };
			for (const record of saved) {
				const ref = record.ref ?? "";
				const size = fullSize(record);
				usage.sizeByRef.set(ref, Math.max(usage.sizeByRef.get(ref) ?? 0, size));
				const copies =
					read !== undefined
						? (read.holders.get(ref) ?? [])
						: ((await diskHolders.holdersOf("snapshot", refId(ref))).get("disk") ?? []).filter(
								(holder) => holder.ref === ref,
							);
				const on = new Set(copies.filter((holder) => holder.state !== "deleting").map((holder) => holder.hostId));
				const taken = await hostOf(record, sandboxHosts);
				if (taken !== undefined) on.add(taken);
				for (const hostId of on) recordHostRef(usage, hostId, ref, size);
			}
			read?.accountUsage.set(snapshot.accountId, usage);
		}
		const selfRef = snapshot.ref ?? "";
		const out = new Map(hosts);
		for (const host of limited) {
			const entry = usage.byHost.get(host.id);
			// This one's own charge, where a host holds or is fetching it already, is the copy's: asked again (a fetch that
			// ran too long), it costs nothing more there.
			const total = entry === undefined ? 0 : entry.total - (entry.refs.get(selfRef) ?? 0);
			out.set(host.id, { ...host, savedBytesLeft: (host.savedSnapshotBytesLimit ?? 0) - total });
		}
		return out;
	}

	/** Keeps the copies of each saved snapshot with `ref` (`keepSnapshotCopies`): a host holds its disk now. */
	async function keepCopiesOf(ref: string): Promise<void> {
		for (const snapshot of await store.snapshots.list({ ref })) await keepSnapshotCopies(snapshot);
	}

	/**
	 * Keeps every saved snapshot's copies (`keepSnapshotCopies`), each in turn, over one read of the hosts, the saved
	 * snapshots, the holders of saved snapshots' disks and the accounts: run by the sweep every `SNAPSHOT_COPIES_EVERY_MS`,
	 * and on a host's revocation, so a copy lost with a host revoked or away is made again from the one left.
	 */
	async function keepEverySnapshotsCopies(): Promise<void> {
		if (backend.fetchDisk === undefined || !diskHolders.syncsSnapshots) return;
		const allSaved = await store.snapshots.list({ kind: "saved" });
		const ready = allSaved.filter(
			(snapshot) => snapshot.state === "ready" && snapshot.ref !== undefined && refHost(snapshot.ref) === undefined,
		);
		if (ready.length === 0) return;
		const savedByAccount = new Map<string, StoredSnapshot[]>();
		const objectIds = new Set<string>();
		for (const snapshot of allSaved) {
			if (snapshot.state === "deleting" || snapshot.ref === undefined) continue;
			objectIds.add(refId(snapshot.ref));
			let list = savedByAccount.get(snapshot.accountId);
			if (list === undefined) {
				list = [];
				savedByAccount.set(snapshot.accountId, list);
			}
			list.push(snapshot);
		}
		const holderRows =
			objectIds.size <= 80
				? await store.diskHolders.list({ kind: "snapshot", version: "disk" }, { objectId: [...objectIds] })
				: await store.diskHolders.list({ kind: "snapshot", version: "disk" });
		const holders = new Map<string, StoredDiskHolder[]>();
		for (const holder of holderRows) {
			if (holder.kind !== "snapshot" || holder.version !== "disk" || holder.ref === undefined) continue;
			let list = holders.get(holder.ref);
			if (list === undefined) {
				list = [];
				holders.set(holder.ref, list);
			}
			list.push(holder);
		}
		const read: CopyPassRead = {
			hosts: await copyHosts(),
			holders,
			accounts: new Map<string, Promise<StoredAccount | undefined>>(),
			savedByAccount,
			sandboxHosts: new Map(),
			accountUsage: new Map(),
		};
		for (const snapshot of ready) {
			if (closed.aborted) return;
			await keepSnapshotCopies(snapshot, read).catch(() => undefined);
		}
	}

	/**
	 * The hosts a sandbox made from `snapshot` can start on (`SandboxSpec.snapshotCopies`, docs/design/disk-store.md,
	 * "Phase 3 notes"): the host it was taken on (`hostOfSnapshot`), its first holder, then each host with a copy of its
	 * disk (the catalogue's `snapshot` holders of its ref), each with whether its copy restores the snapshot's memory (the
	 * host it was taken on, or a copy whose memory came too, which a host fetches only where it restores it). It may be
	 * fetched by another host where snapshots are synced, its pool can be told (a copy is offered only in it), and a
	 * holder online in it has reported its disk.
	 */
	async function snapshotCopiesOf(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		poolId: string | undefined,
	): Promise<SnapshotCopies> {
		const memory = await holdsMemory(snapshot);
		const origin = await hostOfSnapshot(snapshot);
		const holders: { hostId: string; memory: boolean }[] = origin === undefined ? [] : [{ hostId: origin, memory }];
		const { ref } = snapshot;
		if (ref === undefined) return { holders, memory, fetch: false };
		const byVersion = await diskHolders.holdersOf("snapshot", refId(ref));
		const held = (version: string) =>
			(byVersion.get(version) ?? []).filter((holder) => holder.ref === ref && holder.state === "held");
		const withMemory = new Set(held("memory").map((holder) => holder.hostId));
		const disks = held("disk");
		for (const holder of disks) {
			if (holders.some((each) => each.hostId === holder.hostId)) continue;
			holders.push({ hostId: holder.hostId, memory: memory && withMemory.has(holder.hostId) });
		}
		const online = new Map(
			hosts
				.filter((host) => (host.state === "online" || host.state === "draining") && host.poolId === poolId)
				.map((host) => [host.id, host]),
		);
		// The holders that serve it (a full or draining one too), which a host fetches from only of its architecture.
		const serving = disks.filter((holder) => holder.mapDigest !== undefined && online.has(holder.hostId));
		const architectures = [...new Set(serving.flatMap((holder) => online.get(holder.hostId)?.arch ?? []))];
		// Only a saved snapshot's ID alone: an older ref's host-local ID may name another snapshot on the host fetching it.
		const fetch =
			diskHolders.syncsSnapshots && poolId !== undefined && refHost(ref) === undefined && serving.length > 0;
		return { holders, memory, fetch, ...(fetch && architectures.length > 0 ? { architectures } : {}) };
	}

	return { snapshotCopiesOf, keepCopiesOf, keepEverySnapshotsCopies, sendSnapshotFetch };
}
