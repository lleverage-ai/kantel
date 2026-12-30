/**
 * Snapshots' bytes, on their hosts: how many copies each saved one has and where (`snapshot-copies.ts`), what they take
 * and whether a host has room for another, and their release once nothing depends on them, by a delete or by expiry.
 */
import { KantelError } from "@kantel/contracts";
import {
	type BackendHost,
	type SandboxBackend,
	type SharedSnapshotBytes,
	SNAPSHOT_KEEP_FEATURE,
	type SnapshotCopies,
	type TakenSnapshot,
} from "./backend.ts";
import type { DiskHolders } from "./disk-holders.ts";
import type { HostRegistry } from "./host-registry.ts";
import { LISTED_STATES } from "./sandbox-records.ts";
import { COPY_RETRY_MS, type CopyHost, copyTarget, keepingCopies, SNAPSHOT_COPIES } from "./snapshot-copies.ts";
import { hostRef, refHost, refId, reportsOwn, takenHere } from "./snapshot-refs.ts";
import {
	type ComputeStore,
	diskHolderId,
	type StoredAccount,
	type StoredDiskHolder,
	type StoredHost,
	type StoredSandbox,
	type StoredSnapshot,
} from "./store.ts";
import { randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/** How often the sweep looks for automatic snapshots past their `expiresAt` to delete (`expireSnapshots`). */
export const SNAPSHOT_EXPIRY_EVERY_MS = 10 * 60_000;
/**
 * How long after it starts a process first expires snapshots (`snapshotExpiry`): longer than any create or fork an older
 * version's process, replaced by this one, could still have had in flight.
 */
export const SNAPSHOT_EXPIRY_START_DELAY_MS = 15 * 60_000;
/** How long a process holds an expiry's mark (`markExpiring`) before another may take it over. */
export const RETIRE_LEASE_MS = 10 * 60_000;
/**
 * How long a save may stay `creating` while its host's limit admits it (`admitSave`, a few reads) before the sweep
 * takes it back as one whose gateway died, releasing its bytes (`withdrawSave`).
 */
export const SAVE_ADMISSION_LEASE_MS = 10 * 60_000;

/** A delete's error that says there was nothing to delete: a backend's `not_found`, or a host's. */
function goneAlready(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "not_found";
}

/** A byte count for a message: in GiB to one decimal place, or MiB below 1 GiB. */
function bytesText(bytes: number): string {
	const gib = bytes / 2 ** 30;
	return gib >= 1 ? `${gib.toFixed(1)} GiB` : `${Math.round(bytes / 2 ** 20)} MiB`;
}

/** A snapshot's size as its host measures it (`ComputeService.recordSnapshotSizes`), by its ref. */
export interface SnapshotSizeReport {
	readonly ref: string;
	/** All its files take, shared ones included. */
	readonly sizeBytes: number;
	/** What of that is in files no other snapshot holds; absent from a host that doesn't say. */
	readonly uniqueBytes?: number;
}

/**
 * Each ref's size with every shared file counted once (`ComputeService.recordSnapshotSizes`, and a keep's answer): its
 * own bytes (`unique`), and each group of shared files (`shared`) for one of its holders, chosen by the records: a ref
 * an API-saved record has first (a kept copy keeps its files once its automatic source expires; a manual take, which a
 * host keeps as saved, is automatic here), then the one recorded first, then by ref. A group none of whose holders has
 * a record counts for none of them.
 */
export function attributeSnapshotBytes(
	records: readonly Pick<StoredSnapshot, "ref" | "kind" | "createdAt" | "state">[],
	unique: ReadonlyMap<string, number>,
	shared: readonly SharedSnapshotBytes[],
): Map<string, number> {
	const saved = new Set<string>();
	const first = new Map<string, number>();
	for (const record of records) {
		if (record.ref === undefined || record.state === "deleting") continue;
		if (record.kind === "saved") saved.add(record.ref);
		first.set(record.ref, Math.min(first.get(record.ref) ?? Number.POSITIVE_INFINITY, record.createdAt));
	}
	const sizes = new Map(unique);
	for (const group of shared) {
		const [keeper] = group.refs
			.filter((ref) => first.has(ref))
			.sort(
				(a, b) =>
					Number(saved.has(b)) - Number(saved.has(a)) ||
					(first.get(a) ?? 0) - (first.get(b) ?? 0) ||
					a.localeCompare(b),
			);
		if (keeper !== undefined) sizes.set(keeper, (sizes.get(keeper) ?? 0) + group.bytes);
	}
	return sizes;
}

export interface SnapshotBytesOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** Whether automatic snapshots expire (`ComputeServiceOptions.snapshotExpiry`), and how long after the start at first. */
	readonly snapshotExpiry?: boolean;
	readonly snapshotExpiryDelayMs?: number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing">;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "hostMeshAddress">;
	readonly diskHolders: DiskHolders;
	/** Whether a sandbox was never placed on a host: it then depends on the snapshot it was to be made from. */
	readonly neverPlaced: (sandbox: StoredSandbox) => boolean;
}

export interface SnapshotBytes {
	hostOfSnapshot(snapshot: StoredSnapshot): Promise<string | undefined>;
	snapshotCopiesOf(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		poolId: string | undefined,
	): Promise<SnapshotCopies>;
	keepCopiesOf(ref: string): Promise<void>;
	keepEverySnapshotsCopies(): Promise<void>;
	sendSnapshotFetch(hostId: string, ref: string): Promise<void>;
	holdsMemory(snapshot: StoredSnapshot): Promise<boolean>;
	keptSize(kept: TakenSnapshot, replacing: StoredSnapshot | undefined): Promise<number>;
	savedRefsOn(
		hostId: string,
		saved: readonly StoredSnapshot[],
		sizeOf?: (record: StoredSnapshot) => number,
	): Promise<Map<string, number>>;
	savedBytesOver(
		accountId: string,
		hostId: string | undefined,
		replacing: StoredSnapshot | undefined,
		adding?: StoredSnapshot,
	): Promise<KantelError | undefined>;
	admitSave(snapshot: StoredSnapshot, replacing: StoredSnapshot | undefined): Promise<StoredSnapshot>;
	adopt(snapshotId: string, depend: () => Promise<void>, undo: () => Promise<void>): Promise<boolean>;
	deletedMeanwhile(): KantelError;
	forgetSnapshot(snapshot: StoredSnapshot): Promise<void>;
	releaseRef(bytes: Pick<StoredSnapshot, "ref" | "hostId">): Promise<void>;
	expireSnapshots(): void;
	/** Takes the sizes a host measured (`ComputeService.recordSnapshotSizes`). */
	recordSnapshotSizes(
		hostId: string,
		sizes: readonly SnapshotSizeReport[],
		shared?: readonly SharedSnapshotBytes[],
	): Promise<void>;
}

export function createSnapshotBytes(options: SnapshotBytesOptions): SnapshotBytes {
	const { store, backend, now, diskHolders, neverPlaced } = options;
	const { closed, keepGoing } = options.work;
	const { ensureHosts, hostMeshAddress } = options.hosts;

	/** When `expireSnapshots` last began a pass. */
	let snapshotsExpiredAt = Number.NEGATIVE_INFINITY;
	/** When this process may first expire snapshots (`snapshotExpiryDelayMs` after it started). */
	const expiryStartsAt = now() + (options.snapshotExpiryDelayMs ?? SNAPSHOT_EXPIRY_START_DELAY_MS);
	/** This process, as the owner of the expiry marks it makes (`markExpiring`). */
	const retireOwner = crypto.randomUUID();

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
		const [records, capabilities] = await Promise.all([ensureHosts(), backend.capabilities()]);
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

	/**
	 * Keeps a saved snapshot on `SNAPSHOT_COPIES` hosts of its pool (`snapshot-copies.ts`): where it has fewer, the host
	 * `copyTarget` picks is told to fetch it (`sendSnapshotFetch`). Only a saved snapshot named by its ID alone (an older
	 * ref's host-local ID may name another snapshot on the host that would fetch it), where snapshots are synced, in an
	 * account with `snapshotCopies` on. One ask for each snapshot every `COPY_RETRY_MS`, of every gateway, unless the last
	 * was answered (its host holds the copy): written over its record as it was read (`StoredSnapshot.copying`), which the
	 * next pick passes that host over by while it hasn't it.
	 * `read` is a pass's one read of what it needs for every snapshot; absent, it is read for this one.
	 */
	async function keepSnapshotCopies(
		snapshot: StoredSnapshot,
		read?: {
			readonly hosts: ReadonlyMap<string, CopyHost>;
			readonly holders: Map<string, StoredDiskHolder[]>;
			readonly accounts: Map<string, Promise<StoredAccount | undefined>>;
			readonly saved: readonly StoredSnapshot[];
		},
	): Promise<void> {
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
		const taken = await hostOfSnapshot(snapshot);
		const poolId = snapshot.poolId ?? (taken === undefined ? undefined : hosts.get(taken)?.poolId);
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
		read?.holders.set(ref, [
			...(read.holders.get(ref) ?? []),
			{
				id: diskHolderId("snapshot", refId(ref), "disk", target),
				kind: "snapshot",
				objectId: refId(ref),
				version: "disk",
				hostId: target,
				state: "fetching",
				since: at,
				ref,
			},
		]);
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
		read?: {
			readonly holders: ReadonlyMap<string, readonly StoredDiskHolder[]>;
			readonly saved: readonly StoredSnapshot[];
		},
	): Promise<ReadonlyMap<string, CopyHost>> {
		const limited = [...hosts.values()].filter((host) => host.savedSnapshotBytesLimit !== undefined);
		if (limited.length === 0) return hosts;
		const saved = (
			read?.saved ?? (await store.snapshots.list({ accountId: snapshot.accountId, kind: "saved" }))
		).filter(
			(record) => record.accountId === snapshot.accountId && record.state !== "deleting" && record.ref !== undefined,
		);
		const used = new Map<string, Map<string, number>>();
		for (const record of saved) {
			const ref = record.ref ?? "";
			// This one's own charge, where a host holds or is fetching it already, is the copy's: asked again (a fetch that
			// ran too long), it costs nothing more there.
			if (ref === snapshot.ref) continue;
			const copies =
				read?.holders.get(ref) ??
				((await diskHolders.holdersOf("snapshot", refId(ref))).get("disk") ?? []).filter(
					(holder) => holder.ref === ref,
				);
			const on = new Set(copies.filter((holder) => holder.state !== "deleting").map((holder) => holder.hostId));
			const taken = await hostOfSnapshot(record);
			if (taken !== undefined) on.add(taken);
			for (const hostId of on) {
				const refs = used.get(hostId) ?? new Map<string, number>();
				refs.set(ref, Math.max(refs.get(ref) ?? 0, fullSize(record)));
				used.set(hostId, refs);
			}
		}
		const out = new Map(hosts);
		for (const host of limited) {
			let total = 0;
			for (const size of used.get(host.id)?.values() ?? []) total += size;
			out.set(host.id, { ...host, savedBytesLeft: (host.savedSnapshotBytesLimit ?? 0) - total });
		}
		return out;
	}

	/** Keeps the copies of each saved snapshot with `ref` (`keepSnapshotCopies`): a host holds its disk now. */
	async function keepCopiesOf(ref: string): Promise<void> {
		for (const snapshot of await store.snapshots.list({ ref })) await keepSnapshotCopies(snapshot);
	}

	/**
	 * Keeps every saved snapshot's copies (`keepSnapshotCopies`), each in turn, over one read of the hosts, the holders of
	 * saved snapshots' disks and the accounts: run by the sweep every `SNAPSHOT_COPIES_EVERY_MS`, and on a host's
	 * revocation, so a copy lost with a host revoked or away is made again from the one left.
	 */
	async function keepEverySnapshotsCopies(): Promise<void> {
		if (backend.fetchDisk === undefined || !diskHolders.syncsSnapshots) return;
		const saved = (await store.snapshots.list({ kind: "saved", state: "ready" })).filter(
			(snapshot) => snapshot.ref !== undefined && refHost(snapshot.ref) === undefined,
		);
		if (saved.length === 0) return;
		const holders = new Map<string, StoredDiskHolder[]>();
		for (const holder of await store.diskHolders.list()) {
			if (holder.kind !== "snapshot" || holder.version !== "disk" || holder.ref === undefined) continue;
			holders.set(holder.ref, [...(holders.get(holder.ref) ?? []), holder]);
		}
		const read = {
			hosts: await copyHosts(),
			holders,
			accounts: new Map<string, Promise<StoredAccount | undefined>>(),
			saved: await store.snapshots.list({ kind: "saved" }),
		};
		for (const snapshot of saved) {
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

	/**
	 * Whether a snapshot's bytes hold memory: its own say, or that of another snapshot of the same bytes (a save made
	 * before saves kept the flag shares its pause's ref but says no). Reads report it, so a client sees what a create
	 * from it will be held to.
	 */
	async function holdsMemory(snapshot: StoredSnapshot): Promise<boolean> {
		if (snapshot.memory) return true;
		if (snapshot.ref === undefined) return false;
		return (await store.snapshots.list({ ref: snapshot.ref, memory: true })).length > 0;
	}

	/**
	 * Deletes a snapshot's record. One that holds memory first passes that on to every other record of its bytes (a save
	 * made before saves kept the flag says no), so none of them stops saying so once it is gone.
	 */
	async function forgetSnapshot(snapshot: StoredSnapshot): Promise<void> {
		if (snapshot.memory && snapshot.ref !== undefined) {
			for (const other of await store.snapshots.list({ ref: snapshot.ref, memory: false })) {
				await store.snapshots.update(other.id, (latest) => (latest.memory ? undefined : { ...latest, memory: true }));
			}
		}
		await store.snapshots.delete(snapshot.id);
	}

	/** Lets the backend drop a snapshot's bytes (`ref`, on `hostId` where it names none) once no record has their ref. */
	async function releaseRef(bytes: Pick<StoredSnapshot, "ref" | "hostId">): Promise<void> {
		const { ref } = bytes;
		if (ref === undefined) return;
		if ((await store.snapshots.list({ ref })).length > 0) return;
		await deleteSnapshotBytes({ ...bytes, ref }).catch(() => undefined);
	}

	/**
	 * Deletes a snapshot's bytes on the host they were taken on (its ref's, or `hostId` for a ref naming none), then the
	 * copies other hosts fetched of it, or are fetching (`disk-holders.ts`, kind `snapshot`: the holders recorded as copies
	 * of this ref, never of another ref that shares its host's ID), whose holders go with them. That is the prompt path
	 * only: a copy it doesn't reach (its host away, or told to fetch it just as this ran) is deleted when its host next
	 * reports it (`DiskHolders.recordHoldings`). Bytes their host no longer has count as deleted; any other failure there
	 * is thrown, and the copies are left for a retry.
	 */
	async function deleteSnapshotBytes(bytes: { readonly ref: string; readonly hostId?: string }): Promise<void> {
		const { ref } = bytes;
		const named = hostRef(bytes) ?? ref;
		try {
			await backend.deleteSnapshot(named);
		} catch (error) {
			if (!goneAlready(error)) throw error;
		}
		const hostId = refHost(named);
		if (hostId === undefined) return;
		const objectId = refId(named);
		const copies = [...(await diskHolders.holdersOf("snapshot", objectId)).values()]
			.flat()
			.filter((holder) => holder.ref === ref);
		for (const host of new Set(copies.map((holder) => holder.hostId))) {
			if (host === hostId) continue;
			await backend.deleteSnapshot(`${host}/${objectId}`).catch(() => undefined);
		}
		for (const holder of copies) await store.diskHolders.delete(holder.id);
	}

	// Expiry of automatic snapshots. A record goes ready → marked (`deleting`, `retiring` {by, token, at}, which may be
	// put back) → settling (`retiring.settling`, never put back) → gone; each move a compare-and-set on the record
	// (`update`, which the SQL store writes only over the version it read):
	//
	// - `markExpiring` marks only a ready automatic snapshot past its `expiresAt`, on a host that keeps a saved snapshot's
	//   own copy (`keepsCopies`, `snapshot-keep`), whose ref no other record has. On such a host nothing newly shares a
	//   ref (only a save on a host without `snapshot.keep` does), so expiry never touches bytes another record names. A
	//   host without it prunes its automatic snapshots itself, as before.
	// - `settleSnapshot` is the only way from a mark to settling: by the mark's owner (or another process once the mark
	//   is past `RETIRE_LEASE_MS`, taking it over with a new token), after reading afresh what depends on the snapshot
	//   (`dependents`: what a sandbox resumes from, its pause, what a never-placed one is to be made from) for that very
	//   token; something does, the mark is put back; the read fails, nothing moves.
	// - `adopt` is the only way a create, a fork or a sandbox's newest moved back to an older one comes to depend on an
	//   existing snapshot: the dependency is written first, then the snapshot read again, and anything but ready (or a
	//   failed read) rolls it back. A mark happens before every dependents read, so either expiry sees the dependency or
	//   the adopter sees the mark.
	// - `releaseBytes` deletes a settling record's bytes, unless another record has their ref, and then the record; a
	//   host that can't delete them leaves it settling, and the sweep tries again.
	// - `withdrawSave` moves a save's own record that its host's limit refused (`admitSave`) from `creating` straight to
	//   settling: nothing can depend on a snapshot that was never ready. The sweep retries these with expiry off too, and
	//   takes back a save left `creating` past `SAVE_ADMISSION_LEASE_MS` the same way.
	//
	// A delete by hand, a save and a sandbox's delete are as they were: a delete of a snapshot expiry has marked simply
	// wins (expiry's compare-and-sets then find no record and do nothing), and a record a delete removes is no holder.

	/**
	 * Whether the host a snapshot's bytes are on keeps a copy of its own for every save (`snapshot.keep`), so nothing
	 * there ever shares the snapshot's ref. The host is its ref's (`<hostId>/<id>`), else its sandbox's. A backend that
	 * can't keep copies, or a host that can't be told, doesn't.
	 */
	async function keepsCopies(snapshot: StoredSnapshot, hosts: ReadonlyMap<string, BackendHost>): Promise<boolean> {
		if (backend.keepSnapshot === undefined || snapshot.ref === undefined) return false;
		const slash = snapshot.ref.indexOf("/");
		const hostId =
			slash > 0
				? snapshot.ref.slice(0, slash)
				: snapshot.sandboxId === undefined
					? undefined
					: (await store.sandboxes.get(snapshot.sandboxId))?.hostId;
		const host = hostId === undefined ? undefined : hosts.get(hostId);
		// A backend's own hosts that say nothing of features (the stub) keep copies when the backend does.
		return host !== undefined && (host.features === undefined || host.features.includes(SNAPSHOT_KEEP_FEATURE));
	}

	/** Marks an expired automatic snapshot `deleting`, provisionally, owned by this process; undefined when it isn't to be. */
	async function markExpiring(snapshotId: string): Promise<StoredSnapshot | undefined> {
		return store.snapshots.update(snapshotId, (latest) =>
			latest.state !== "ready" || latest.kind !== "automatic"
				? undefined
				: { ...latest, state: "deleting", retiring: { by: retireOwner, token: randomId("ret"), at: now() } },
		);
	}

	/** Puts this process's provisional mark back (`ready`), while it is still the mark with `token`. */
	async function unmarkExpiring(snapshotId: string, token: string | undefined): Promise<void> {
		await store.snapshots.update(snapshotId, (latest) => {
			if (
				latest.state !== "deleting" ||
				latest.retiring?.by !== retireOwner ||
				latest.retiring.token !== token ||
				latest.retiring.settling === true
			) {
				return undefined;
			}
			const { retiring: _, ...rest } = latest;
			return { ...rest, state: "ready" };
		});
	}

	/**
	 * Of `snapshotIds`, those a sandbox depends on, read afresh: what one resumes from (its newest), its pause while it is
	 * paused or resuming, and what a never-placed one is to be made from. Only a deleted sandbox depends on nothing: one
	 * being deleted may yet fail back to `error`, as it was. Throws when the read fails.
	 */
	async function dependents(snapshotIds: ReadonlySet<string>): Promise<Set<string>> {
		const needed = new Set<string>();
		for (const sandbox of await store.sandboxes.list(undefined, { state: LISTED_STATES })) {
			if (sandbox.state === "deleted") continue;
			for (const id of [
				sandbox.latestSnapshotId,
				sandbox.state === "paused" || sandbox.state === "starting" ? sandbox.pausedSnapshotId : undefined,
				neverPlaced(sandbox) ? sandbox.source?.snapshotId : undefined,
				// What an upgrade under way starts its microVM from.
				sandbox.upgrading?.snapshotId,
			]) {
				if (id !== undefined && snapshotIds.has(id)) needed.add(id);
			}
		}
		return needed;
	}

	/**
	 * Carries an expiry's mark on to settling (the model above): this process's mark, or one held past its lease, taken
	 * over; one that is fresh and not this process's is left to its owner. Answers `kept` when it isn't this process's to
	 * settle, something depends on it (put back), or a read failed; `settling` when its bytes couldn't be released yet;
	 * `gone` when its record is gone.
	 */
	async function settleSnapshot(
		snapshot: StoredSnapshot,
		/** What depends on it, read after it was marked (a pass's one read for all it marked). */
		read?: ReadonlySet<string>,
	): Promise<"kept" | "settling" | "gone"> {
		const at = now();
		const mine = (latest: StoredSnapshot) => latest.retiring?.by === retireOwner;
		const stale = (latest: StoredSnapshot) =>
			latest.retiring === undefined || latest.retiring.at + RETIRE_LEASE_MS <= at;
		let current = await store.snapshots.get(snapshot.id);
		if (current === undefined) return "gone";
		if (current.state !== "deleting") return "kept";
		if (!mine(current) || current.retiring?.token === undefined) {
			current = await store.snapshots.update(current.id, (latest) =>
				latest.state === "deleting" && stale(latest)
					? { ...latest, retiring: { ...latest.retiring, by: retireOwner, token: randomId("ret"), at } }
					: undefined,
			);
			if (current === undefined) return "kept";
		}
		if (current.retiring?.settling !== true) {
			const token = current.retiring?.token;
			let needed: boolean;
			try {
				// A pass's one read stands only for the mark it was read after.
				const fresh = read !== undefined && snapshot.retiring?.token === token;
				needed = (fresh ? read : await dependents(new Set([current.id]))).has(current.id);
			} catch {
				return "kept";
			}
			if (needed) {
				await unmarkExpiring(current.id, token);
				return "kept";
			}
			const claimed = await store.snapshots.update(current.id, (latest) =>
				latest.state === "deleting" &&
				mine(latest) &&
				latest.retiring?.token === token &&
				latest.retiring?.settling !== true
					? {
							...latest,
							retiring: { ...latest.retiring, by: retireOwner, at: latest.retiring?.at ?? at, settling: true },
						}
					: undefined,
			);
			if (claimed === undefined) return (await store.snapshots.get(current.id)) === undefined ? "gone" : "kept";
			current = claimed;
		}
		return (await releaseBytes(current).catch(() => false)) ? "gone" : "settling";
	}

	/**
	 * Deletes a settling record: its bytes, unless another record has their ref, then the record. False, the record
	 * kept for the sweep to try again, when a read failed or the host couldn't delete them; bytes the host no longer
	 * has count as deleted.
	 */
	async function releaseBytes(snapshot: StoredSnapshot): Promise<boolean> {
		const { ref } = snapshot;
		if (ref !== undefined && !(await store.snapshots.list({ ref })).some((other) => other.id !== snapshot.id)) {
			try {
				await deleteSnapshotBytes({ ref, ...(snapshot.hostId === undefined ? {} : { hostId: snapshot.hostId }) });
			} catch (error) {
				if (!goneAlready(error)) return false;
			}
		}
		await store.snapshots.deleteIf(snapshot.id, (latest) => latest.state === "deleting");
		return true;
	}

	/**
	 * Makes something depend on an existing snapshot (the model above): `depend` writes the dependency, then the snapshot
	 * is read again, and anything but ready, or a read that fails, has `undo` roll it back. Answers whether it stands.
	 */
	async function adopt(snapshotId: string, depend: () => Promise<void>, undo: () => Promise<void>): Promise<boolean> {
		await depend();
		const still = await store.snapshots.get(snapshotId).then(
			(read) => read?.state === "ready",
			() => false,
		);
		if (still) return true;
		await undo();
		return false;
	}

	/** The error a create or fork answers when the snapshot it is made from was deleted under it. */
	const deletedMeanwhile = () => new KantelError("conflict", "The snapshot was deleted while it was being used");

	/**
	 * Expires automatic snapshots past their `expiresAt` (the model above), at most once each `SNAPSHOT_EXPIRY_EVERY_MS`,
	 * in the background: first what is left `deleting` (settling ones, and marks past their lease), then the expired,
	 * marked, one read of what depends on them, and each settled for its own mark. With expiry off, only the settling
	 * ones (a refused save's bytes, `withdrawSave`) are tried again. Either way, a save left `creating` past
	 * `SAVE_ADMISSION_LEASE_MS` (its gateway died) is taken back first.
	 */
	function expireSnapshots(): void {
		const expiring = options.snapshotExpiry === true;
		if (expiring && now() < expiryStartsAt) return;
		if (now() - snapshotsExpiredAt < SNAPSHOT_EXPIRY_EVERY_MS) return;
		snapshotsExpiredAt = now();
		keepGoing(
			(async () => {
				const at = now();
				// A save left `creating` past its lease (its gateway died mid-admission): taken back, its bytes with it.
				for (const creating of await store.snapshots.list({ state: "creating", kind: "saved" })) {
					if (closed.aborted) return;
					if (creating.createdAt + SAVE_ADMISSION_LEASE_MS > at) continue;
					await withdrawSave(creating.id, at).catch(() => undefined);
				}
				for (const deleting of await store.snapshots.list({ state: "deleting" })) {
					if (closed.aborted) return;
					const fresh = deleting.retiring !== undefined && deleting.retiring.at + RETIRE_LEASE_MS > at;
					if (deleting.retiring?.settling !== true && (fresh || !expiring)) continue;
					await settleSnapshot(deleting).catch(() => "kept");
				}
				if (!expiring) return;
				const ready = await store.snapshots.list({ kind: "automatic", state: "ready" });
				const expired = ready.filter((snapshot) => snapshot.expiresAt !== undefined && snapshot.expiresAt <= at);
				if (expired.length === 0) return;
				const hosts = new Map((await backend.capabilities()).hosts.map((host) => [host.id, host]));
				const candidates: StoredSnapshot[] = [];
				for (const snapshot of expired) {
					if (snapshot.ref === undefined || !(await keepsCopies(snapshot, hosts))) continue;
					candidates.push(snapshot);
				}
				if (candidates.length === 0) return;
				// Count how many snapshot records name each candidate ref in one bulk read (indexed by snapshots_by_ref on
				// SQLite; a single pass on Postgres rather than one full scan per expired ref).
				const candidateRefs = [...new Set(candidates.flatMap((snapshot) => (snapshot.ref ? [snapshot.ref] : [])))];
				const named = new Map<string, number>();
				if (candidateRefs.length <= 500) {
					for (const snapshot of await store.snapshots.list(undefined, { ref: candidateRefs })) {
						if (snapshot.ref !== undefined) named.set(snapshot.ref, (named.get(snapshot.ref) ?? 0) + 1);
					}
				} else {
					const wanted = new Set(candidateRefs);
					let beforeSeq: number | undefined;
					for (;;) {
						const batch = await store.snapshots.listNewest(undefined, { limit: 500, beforeSeq });
						for (const snapshot of batch.items) {
							if (snapshot.ref !== undefined && wanted.has(snapshot.ref)) {
								named.set(snapshot.ref, (named.get(snapshot.ref) ?? 0) + 1);
							}
						}
						if (batch.nextBeforeSeq === undefined) break;
						beforeSeq = batch.nextBeforeSeq;
					}
				}
				const marked: StoredSnapshot[] = [];
				for (const snapshot of candidates) {
					if (snapshot.ref === undefined || (named.get(snapshot.ref) ?? 0) > 1) continue;
					const written = await markExpiring(snapshot.id).catch(() => undefined);
					if (written !== undefined) marked.push(written);
				}
				if (marked.length === 0) return;
				const read = await dependents(new Set(marked.map((snapshot) => snapshot.id))).catch(() => undefined);
				if (read === undefined) return;
				for (const snapshot of marked) {
					if (closed.aborted) return;
					await settleSnapshot(snapshot, read).catch(() => "kept");
				}
			})(),
			"snapshot-expiry",
		);
	}

	/**
	 * A save's new bytes' size (a kept copy, `keepSnapshot`, or a live save's `takeSnapshot`) as a refresh will count it
	 * (`attributeSnapshotBytes`): its own bytes, and each group of files it shares for the holder the records choose,
	 * itself included as a saved record made now. A backend that doesn't say how its files are shared answers its size
	 * alone.
	 */
	async function keptSize(kept: TakenSnapshot, replacing: StoredSnapshot | undefined): Promise<number> {
		if (kept.uniqueBytes === undefined) return kept.sizeBytes;
		const shared = kept.shared ?? [];
		const records: Pick<StoredSnapshot, "ref" | "kind" | "createdAt" | "state">[] = [
			{ ref: kept.ref, kind: "saved", createdAt: now(), state: "ready" },
		];
		for (const ref of new Set(shared.flatMap((group) => group.refs))) {
			if (ref === kept.ref) continue;
			// Not the save it replaces, which goes once this one is put: its files are this one's to keep. Nor another save
			// still being admitted (`creating`, `admitSave`): refused, it would take its files with it uncounted, so this one
			// counts them too until a refresh says which keeps them.
			records.push(
				...(await store.snapshots.list({ ref })).filter(
					(record) => record.id !== replacing?.id && record.state !== "creating",
				),
			);
		}
		return attributeSnapshotBytes(records, new Map([[kept.ref, kept.uniqueBytes]]), shared).get(kept.ref) ?? 0;
	}

	/**
	 * The host a snapshot's bytes are on: its ref's (`<hostId>/<id>`, a host backend's), else its sandbox's while that
	 * is placed. Undefined when neither says.
	 */
	async function hostOfSnapshot(snapshot: StoredSnapshot): Promise<string | undefined> {
		const named = snapshot.hostId ?? (snapshot.ref === undefined ? undefined : refHost(snapshot.ref));
		if (named !== undefined) return named;
		if (snapshot.sandboxId === undefined) return undefined;
		return (await store.sandboxes.get(snapshot.sandboxId))?.hostId;
	}

	/**
	 * The refs of `hostId` that saved records of `saved` hold, each with its size by `sizeOf`; records of the same ref (a
	 * save that shares its source's) count once. A record being deleted holds nothing.
	 */
	async function savedRefsOn(
		hostId: string,
		saved: readonly StoredSnapshot[],
		sizeOf: (record: StoredSnapshot) => number = (record) => record.sizeBytes ?? 0,
	): Promise<Map<string, number>> {
		const held = new Map<string, number>();
		for (const record of saved) {
			if (record.kind !== "saved" || record.state === "deleting" || record.ref === undefined) continue;
			if ((await hostOfSnapshot(record)) !== hostId) continue;
			held.set(record.ref, Math.max(held.get(record.ref) ?? 0, sizeOf(record)));
		}
		return held;
	}

	/**
	 * `saved` with a full size for each live save on `hostId` recorded before full sizes were (`fullSizeBytes`), whose
	 * `sizeBytes` may count files it shares for another holder only: read from the host now (`snapshotSizes`, as the
	 * refresh reads it) and written back. A host that doesn't measure its snapshots never attributed their sizes, which
	 * stand. A host that can't answer refuses the save, `unavailable`, rather than count less than the saves keep.
	 */
	async function withFullSizes(hostId: string, saved: readonly StoredSnapshot[]): Promise<readonly StoredSnapshot[]> {
		const legacy: StoredSnapshot[] = [];
		for (const record of saved) {
			if (record.fullSizeBytes !== undefined || record.state === "deleting" || record.ref === undefined) continue;
			if ((await hostOfSnapshot(record)) === hostId) legacy.push(record);
		}
		if (legacy.length === 0 || backend.snapshotSizes === undefined) return saved;
		let sizes: ReadonlyMap<string, number> | undefined;
		try {
			sizes = await backend.snapshotSizes(hostId);
		} catch {
			throw new KantelError(
				"unavailable",
				"The host couldn't say how much its saved snapshots take, which its limit on saved snapshots needs. Try again once it's back.",
			);
		}
		if (sizes === undefined) return saved;
		const filled = new Map<string, StoredSnapshot>();
		for (const record of legacy) {
			const fullSizeBytes = record.ref === undefined ? undefined : sizes.get(record.ref);
			if (fullSizeBytes === undefined) continue;
			filled.set(record.id, { ...record, fullSizeBytes });
			await store.snapshots
				.update(record.id, (current) =>
					current.ref === record.ref && current.fullSizeBytes === undefined ? { ...current, fullSizeBytes } : undefined,
				)
				.catch(() => undefined);
		}
		return saved.map((record) => filled.get(record.id) ?? record);
	}

	/** A save's full size, its shared files included, which a host's limit counts it at (`fullSizeBytes`). */
	const fullSize = (record: StoredSnapshot): number => record.fullSizeBytes ?? record.sizeBytes ?? 0;

	/**
	 * The `exhausted` error when an account's saved snapshots on a host are past the host's limit
	 * (`Host.savedSnapshotBytesLimit`), or undefined when they aren't or it sets none. Each saved snapshot counts at its
	 * full size (`fullSizeBytes`), the files it shares with others included: copies that share files count apart, so the
	 * total is never less than what they keep, however they share. Records of the same ref (a save that shares its
	 * source's) count once. A save being deleted counts nothing, nor does `replacing`, the save a new one replaces;
	 * others still `creating` count, as they may yet be let through.
	 *
	 * `adding`: a save's own record, stored already (`creating`, `admitSave`). Without one (a live save about to take
	 * its bytes), the limit reached already refuses.
	 */
	async function savedBytesOver(
		accountId: string,
		hostId: string | undefined,
		replacing: StoredSnapshot | undefined,
		adding?: StoredSnapshot,
	): Promise<KantelError | undefined> {
		if (hostId === undefined) return undefined;
		const limit = (await store.hosts.get(hostId))?.savedSnapshotBytesLimit;
		if (limit === undefined) return undefined;
		const records = await withFullSizes(
			hostId,
			(await store.snapshots.list({ accountId, kind: "saved" })).filter(
				(saved) => saved.id !== replacing?.id && saved.id !== adding?.id,
			),
		);
		const held = await savedRefsOn(hostId, records, fullSize);
		let total = 0;
		for (const size of held.values()) total += size;
		const own = adding?.ref === undefined || held.has(adding.ref) ? 0 : fullSize(adding);
		if (adding === undefined ? total < limit : total + own <= limit) return undefined;
		return new KantelError(
			"exhausted",
			`The account may keep ${bytesText(limit)} of saved snapshots on this host, and has ${bytesText(total)}` +
				(own > 0 ? `; this one is ${bytesText(own)}` : "") +
				". Delete saved snapshots you no longer need, and try again.",
		);
	}

	/**
	 * Admits a save's record against its host's limit on saved snapshot bytes (`savedBytesOver`): stored first,
	 * `creating`, so every other save counts it from then on, on any gateway; then the account's total read again with
	 * it in, and the record made `ready` only when that fits. Of two saves at once, the one that reads second counts
	 * both: both may be refused, never both let through. Refused, or failing on the way, the record is taken back
	 * (`withdrawSave`) and the error thrown. One whose gateway died on the way is taken back by the sweep once it is
	 * `SAVE_ADMISSION_LEASE_MS` old; `ready` is written only over `creating` (compare-and-set), so an admission the sweep
	 * took back meanwhile fails, `conflict`, its bytes already released.
	 */
	async function admitSave(snapshot: StoredSnapshot, replacing: StoredSnapshot | undefined): Promise<StoredSnapshot> {
		await store.snapshots.put({ ...snapshot, state: "creating" });
		try {
			const over = await savedBytesOver(snapshot.accountId, await hostOfSnapshot(snapshot), replacing, snapshot);
			if (over !== undefined) throw over;
			const ready = await store.snapshots.update(snapshot.id, (latest) =>
				latest.state === "creating" ? { ...latest, state: "ready" } : undefined,
			);
			if (ready === undefined) {
				throw new KantelError("conflict", "The snapshot was deleted, or given up on, while it was being saved");
			}
			return ready;
		} catch (error) {
			await withdrawSave(snapshot.id).catch(() => undefined);
			throw error;
		}
	}

	/**
	 * Takes back a save's record that wasn't admitted (`admitSave`) as expiry deletes a snapshot: settling, then its
	 * bytes deleted unless another record has their ref (a save that shares its source's), then the record
	 * (`releaseBytes`). A host that can't delete them now leaves it settling, and the sweep (`expireSnapshots`) tries
	 * again, so bytes taken for a refused save are never left on the host unrecorded.
	 */
	async function withdrawSave(snapshotId: string, expiredBy?: number): Promise<void> {
		const settling = await store.snapshots.update(snapshotId, (latest) =>
			latest.state !== "creating" || (expiredBy !== undefined && latest.createdAt + SAVE_ADMISSION_LEASE_MS > expiredBy)
				? undefined
				: {
						...latest,
						state: "deleting",
						retiring: { by: retireOwner, token: randomId("ret"), at: now(), settling: true },
					},
		);
		if (settling !== undefined) await releaseBytes(settling);
	}

	return {
		hostOfSnapshot,
		snapshotCopiesOf,
		keepCopiesOf,
		keepEverySnapshotsCopies,
		sendSnapshotFetch,
		holdsMemory,
		keptSize,
		savedRefsOn,
		savedBytesOver,
		admitSave,
		adopt,
		deletedMeanwhile,
		forgetSnapshot,
		releaseRef,
		expireSnapshots,

		async recordSnapshotSizes(hostId, sizes, shared = []) {
			const own = (ref: unknown): ref is string => typeof ref === "string" && reportsOwn(hostId, ref);
			const whole = (value: unknown): value is number =>
				typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
			const reported = new Map<string, number>();
			const unique = new Map<string, number>();
			for (const { ref, sizeBytes, uniqueBytes } of sizes) {
				if (!own(ref) || !whole(sizeBytes)) continue;
				reported.set(ref, sizeBytes);
				if (whole(uniqueBytes)) unique.set(ref, uniqueBytes);
			}
			if (reported.size === 0) return;
			const full = new Map(reported);
			// Look up only the reported refs via the snapshots_by_ref index in chunks under Cloudflare's 100-param cap.
			const sizeRefs = [...reported.keys()];
			const records: (StoredSnapshot & { readonly ref: string })[] = [];
			for (let from = 0; from < sizeRefs.length; from += 80) {
				const chunk = sizeRefs.slice(from, from + 80);
				for (const snapshot of await store.snapshots.list(undefined, { ref: chunk })) {
					if (takenHere(hostId, snapshot)) records.push(snapshot);
				}
			}
			// Each snapshot whose host says what is its own (a microVM's; an isolate's says nothing): its shared files counted
			// once, by this plane's records. One that doesn't say keeps the size it was reported with.
			if (unique.size > 0) {
				const groups = shared.filter(
					(group) => whole(group.bytes) && group.refs.every((ref) => own(ref) && unique.has(ref)),
				);
				const attributed = attributeSnapshotBytes(records, unique, groups);
				for (const ref of unique.keys()) reported.set(ref, attributed.get(ref) ?? 0);
			}
			for (const snapshot of records) {
				const sizeBytes = reported.get(snapshot.ref);
				// All its files, shared ones included: what a host's limit on saved bytes counts it at.
				const fullSizeBytes = full.get(snapshot.ref);
				if (sizeBytes === undefined || fullSizeBytes === undefined) continue;
				if (snapshot.sizeBytes === sizeBytes && snapshot.fullSizeBytes === fullSizeBytes) continue;
				const { ref } = snapshot;
				await store.snapshots.update(snapshot.id, (current) =>
					current.ref === ref && (current.sizeBytes !== sizeBytes || current.fullSizeBytes !== fullSizeBytes)
						? { ...current, sizeBytes, fullSizeBytes }
						: undefined,
				);
			}
		},
	};
}
