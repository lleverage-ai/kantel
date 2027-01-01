/**
 * Keeps saved snapshots' copies on their hosts (`snapshot-copies.ts` picks where): asks hosts to fetch them, and says
 * which hosts a sandbox made from a snapshot can start on.
 */
import { type ErrorCode, isKantelError, KantelError } from "@kantel/contracts";
import type { SnapshotCopies, SnapshotCopyClaim } from "../backend.ts";
import { diskSyncOf } from "../capabilities.ts";
import { STICKY_REPORT_GRACE_MS } from "../disks/sticky-disk-sweep.ts";
import type { StoredAccount, StoredDiskHolder, StoredHost, StoredSnapshot } from "../store.ts";
import { takePass } from "../take-pass.ts";
import type { SnapshotBytes, SnapshotBytesOptions } from "./snapshot-bytes.ts";
import {
	COPY_RETRY_MS,
	type CopyHost,
	copyTarget,
	couldTakeCopy,
	keepingCopies,
	SNAPSHOT_COPIES,
} from "./snapshot-copies.ts";
import { recordedHost, refHost, refId } from "./snapshot-refs.ts";
import { fullSize, noRoomFor } from "./snapshot-sizes.ts";

/** How many saved snapshots a pass reads at a time. */
const SNAPSHOTS_PAGE = 500;
/** How many copies are claimed before they are counted again and asked for: a gateway that goes leaves no more unasked. */
const COPIES_AT_ONCE = 50;
/**
 * How long after a claim its host may still be asked for the copy: well within the grace a host's reports give a fetch
 * it wasn't told of yet (`reportGraceMs`), after which it is let go, and its room may be another copy's.
 */
const CLAIM_MS = STICKY_REPORT_GRACE_MS / 2;

/**
 * How long after a save its host is expected to have reported it, and so others may fetch it: the save's block map made,
 * then the host's next heartbeat (every 15 s). One of many gigabytes may take longer.
 */
export const SAVE_REPORTED_MS = 60_000;

/**
 * What a copy not made is refused with in the ordinary way: its host is away, has no room or doesn't fetch, nothing
 * holds the snapshot for it, or its record went or changed meanwhile. A later pass looks again.
 */
const EXPECTED: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
	"unavailable",
	"exhausted",
	"not_supported",
	"conflict",
	"not_found",
]);

export type SavedSnapshot = StoredSnapshot & { readonly ref: string };

export interface SnapshotCopyKeeping {
	snapshotCopiesOf(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		poolId: string | undefined,
	): Promise<SnapshotCopies>;
	keepCopiesOf(refs: readonly string[]): Promise<void>;
	keepEverySnapshotsCopies(everyMs?: number): Promise<void>;
	/**
	 * Has a host fetch a saved snapshot's disk, as an admin asks. It is counted there as a pass's copies are: `exhausted`
	 * where the account's allowance has no room for it.
	 */
	sendSnapshotFetch(hostId: string, snapshot: SavedSnapshot): Promise<void>;
}

export function createSnapshotCopyKeeping(
	options: Omit<SnapshotBytesOptions, "neverPlaced"> & Pick<SnapshotBytes, "hostOfSnapshot" | "holdsMemory">,
): SnapshotCopyKeeping {
	const { store, backend, now, diskHolders, hostOfSnapshot, holdsMemory } = options;
	const { closed, keepGoing } = options.work;
	const { ensureHosts, hostMeshAddress } = options.hosts;

	/** Says what kept a snapshot from its copy, and on which host where one was picked, unless it is an ordinary refusal. */
	function unlessExpected(error: unknown, snapshotId: string, hostId?: string): undefined {
		if (isKantelError(error) && EXPECTED.has(error.code)) return;
		const on = hostId === undefined ? "" : ` on host ${hostId}`;
		keepGoing(Promise.reject(error), "snapshot-copy", `snapshot ${snapshotId}${on}`);
	}

	/** A fetch a host is recorded as making, and is still to be told of: it is told (`send`), or the record taken back. */
	interface RecordedFetch {
		send(): Promise<void>;
		/** Answers whether nothing is recorded there then: a fetch it had been asked for before is, or a copy it holds. */
		takeBack(): Promise<boolean>;
	}

	/**
	 * Readies `hostId` to fetch a saved snapshot's disk (`ref`) from the hosts in its pool that hold it, as its own
	 * `disk.locate` would find them; its memory follows where it restores there. The host is recorded fetching it first, so a delete of
	 * the snapshot meanwhile reaches it at once, as one before its first report of the copy does; kept when the call fails,
	 * as the host may have started it anyway. A fast path only: whatever it misses, the host's report of a copy of a
	 * snapshot the catalogue no longer has gets it deleted (`DiskHolders.recordHoldings`), and the host asks before it
	 * publishes one. `conflict` when no other host there holds it.
	 */
	async function recordFetch(hostId: string, ref: string): Promise<RecordedFetch> {
		const sync = diskSyncOf(backend);
		const objectId = refId(ref);
		const request = { kind: "snapshot", objectId, version: "disk" };
		const location = await diskHolders.locate(hostId, request);
		if (location.holders.length === 0) {
			throw new KantelError("conflict", "No other host in the host's pool holds that snapshot where it can fetch it");
		}
		const takeBack = await diskHolders.recordSnapshotFetch(objectId, "disk", hostId, ref);
		return { takeBack, send: () => sync.fetch(hostId, { ...request, ...location }) };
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

	/**
	 * What an account's saved snapshots take on each host, by ref (each ref once, at its largest full size) and in all,
	 * kept together so looking at one snapshot never adds up every other.
	 */
	type Usage = Map<string, { readonly refs: Map<string, number>; total: number }>;

	/** What a pass has read, for every snapshot it looks at. */
	interface CopyPass {
		readonly hosts: ReadonlyMap<string, CopyHost>;
		readonly accounts: Map<string, StoredAccount | undefined>;
		readonly usage: Map<string, Usage>;
		/** The host of each sandbox a snapshot that names no host was taken of. */
		readonly sandboxHosts: Map<string, string | undefined>;
	}

	const newPass = async (hosts?: CopyPass["hosts"]): Promise<CopyPass> => ({
		hosts: hosts ?? (await copyHosts()),
		accounts: new Map(),
		usage: new Map(),
		sandboxHosts: new Map(),
	});

	type Taken = Pick<StoredSnapshot, "ref" | "hostId" | "sandboxId">;

	/** Reads, together, the hosts of the sandboxes of those of `snapshots` that name no host. */
	async function readSandboxHosts(snapshots: readonly Taken[], { sandboxHosts }: CopyPass): Promise<void> {
		const missing = new Set(
			snapshots.flatMap((snapshot) => (recordedHost(snapshot) === undefined ? (snapshot.sandboxId ?? []) : [])),
		);
		for (const id of missing) if (sandboxHosts.has(id)) missing.delete(id);
		if (missing.size === 0) return;
		for (const id of missing) sandboxHosts.set(id, undefined);
		for (const sandbox of await store.sandboxesRead([...missing])) sandboxHosts.set(sandbox.id, sandbox.hostId);
	}

	/** The host a snapshot was taken on, its sandbox's read already (`readSandboxHosts`) where it names none. */
	const takenOn = (snapshot: Taken, { sandboxHosts }: CopyPass): string | undefined =>
		recordedHost(snapshot) ?? sandboxHosts.get(snapshot.sandboxId ?? "");

	function poolOf(snapshot: Taken & Pick<StoredSnapshot, "poolId">, pass: CopyPass): string | undefined {
		return snapshot.poolId ?? pass.hosts.get(takenOn(snapshot, pass) ?? "")?.poolId;
	}

	/** Counts `size` for `ref` on a host. */
	function count(usage: Usage, hostId: string, ref: string, size: number): void {
		const on = usage.get(hostId) ?? { refs: new Map<string, number>(), total: 0 };
		const more = Math.max(0, size - (on.refs.get(ref) ?? 0));
		on.refs.set(ref, (on.refs.get(ref) ?? 0) + more);
		on.total += more;
		usage.set(hostId, on);
	}

	/** Counts `ref` on a host no more. */
	function discount(usage: Usage, hostId: string, ref: string): void {
		const on = usage.get(hostId);
		if (on === undefined) return;
		on.total -= on.refs.get(ref) ?? 0;
		on.refs.delete(ref);
	}

	/** What the account keeps on a host, but for `ref`. */
	function besides(usage: Usage, hostId: string, ref: string): number {
		const on = usage.get(hostId);
		return on === undefined ? 0 : on.total - (on.refs.get(ref) ?? 0);
	}

	/**
	 * What an account's saved snapshots take on each host as it is now, whether the host saved one or holds or is fetching
	 * a copy (`savedBytesOver` counts its own saves alone, so a copy never keeps an account from saving).
	 */
	async function readUsage(accountId: string, pass: CopyPass): Promise<Usage> {
		const saved = await store.countedSnapshotsOf(accountId);
		await readSandboxHosts(saved, pass);
		const usage: Usage = new Map();
		for (const snapshot of saved) {
			const on = new Set(snapshot.holders.flatMap((holder) => (holder.state === "deleting" ? [] : holder.hostId)));
			const taken = takenOn(snapshot, pass);
			if (taken !== undefined) on.add(taken);
			for (const hostId of on) count(usage, hostId, snapshot.ref, fullSize(snapshot));
		}
		pass.usage.set(accountId, usage);
		return usage;
	}

	/**
	 * The pass's hosts with what `snapshot`'s account may still keep on each that limits it (`CopyHost.savedBytesLeft`),
	 * all but `snapshot` itself, which `copyTarget` adds: where a host is fetching it already, asked again (a fetch that
	 * ran too long) it costs nothing more there.
	 */
	async function withAllowances(snapshot: SavedSnapshot, pass: CopyPass): Promise<ReadonlyMap<string, CopyHost>> {
		const limited = [...pass.hosts.values()].filter((host) => host.savedSnapshotBytesLimit !== undefined);
		if (limited.length === 0) return pass.hosts;
		const usage = pass.usage.get(snapshot.accountId) ?? (await readUsage(snapshot.accountId, pass));
		const hosts = new Map(pass.hosts);
		for (const host of limited) {
			const savedBytesLeft = (host.savedSnapshotBytesLimit ?? 0) - besides(usage, host.id, snapshot.ref);
			hosts.set(host.id, { ...host, savedBytesLeft });
		}
		return hosts;
	}

	/** Whether an account's saved snapshots are to have copies (`StoredAccount.snapshotCopies`). */
	async function wantsCopies(accountId: string, { accounts }: CopyPass): Promise<boolean> {
		if (!accounts.has(accountId)) accounts.set(accountId, await store.accounts.get(accountId));
		const owner = accounts.get(accountId);
		return owner !== undefined && owner.closedAt === undefined && owner.snapshotCopies !== false;
	}

	/** A copy a host is to be asked for, recorded as being fetched there, by a pass or for a create. */
	interface CopyClaim extends Pick<RecordedFetch, "takeBack"> {
		readonly snapshot: SavedSnapshot;
		readonly hostId: string;
		readonly at: number;
	}

	/**
	 * Claims another copy of a saved snapshot with fewer than `SNAPSHOT_COPIES` (`snapshot-copies.ts`) for the host
	 * `copyTarget` picks, in an account that wants them. One ask for each snapshot every `COPY_RETRY_MS`, of every
	 * gateway, unless the last was answered (its host holds the copy): written over its record as it was read
	 * (`StoredSnapshot.copying`), which the next pick passes that host over by while it hasn't it.
	 */
	async function claimCopy(
		snapshot: SavedSnapshot,
		holders: readonly StoredDiskHolder[],
		pass: CopyPass,
	): Promise<(CopyClaim & RecordedFetch) | undefined> {
		const { accountId, ref } = snapshot;
		// Nothing to copy from until its host has reported it.
		const held = new Set(holders.flatMap((holder) => (holder.state === "held" ? holder.hostId : [])));
		const poolId = poolOf(snapshot, pass);
		const at = now();
		if (held.size === 0 || poolId === undefined) return undefined;
		if (keepingCopies(holders, pass.hosts, poolId, at).length >= SNAPSHOT_COPIES) return undefined;
		if (!(await wantsCopies(accountId, pass))) return undefined;
		const hostId = copyTarget(snapshot, holders, await withAllowances(snapshot, pass), poolId, at);
		if (hostId === undefined) return undefined;
		const record = async () => {
			const claimed = await store.snapshots.update(snapshot.id, (latest) =>
				latest.state !== "ready" ||
				(latest.copying !== undefined && latest.copying.at > at - COPY_RETRY_MS && !held.has(latest.copying.hostId))
					? undefined
					: { ...latest, copying: { hostId, at } },
			);
			return claimed === undefined ? undefined : await recordFetch(hostId, ref);
		};
		const fetch = await record().catch((error: unknown) => unlessExpected(error, snapshot.id, hostId));
		if (fetch === undefined) return undefined;
		const usage = pass.usage.get(accountId);
		if (usage !== undefined) count(usage, hostId, ref, fullSize(snapshot));
		return {
			snapshot,
			hostId,
			at,
			send: fetch.send,
			async takeBack() {
				const gone = await fetch.takeBack();
				// Nor is the host passed over for it.
				await store.snapshots.update(snapshot.id, (latest) =>
					latest.copying?.at === at && latest.copying.hostId === hostId
						? { ...latest, copying: snapshot.copying }
						: undefined,
				);
				return gone;
			},
		};
	}

	/**
	 * Takes back a claim whose host was never asked, and no more than the claim: what the host was asked for before, or
	 * holds by now, is still counted there.
	 */
	async function withdraw({ snapshot, hostId, takeBack }: CopyClaim, pass: CopyPass): Promise<void> {
		try {
			const gone = await takeBack();
			const usage = pass.usage.get(snapshot.accountId);
			if (gone && usage !== undefined) discount(usage, hostId, snapshot.ref);
		} catch (error) {
			unlessExpected(error, snapshot.id, hostId);
		}
	}

	/**
	 * Those of `claims` their hosts may be asked for: within their accounts' allowances, and not so old once counted that
	 * their hosts may have let them go (`CLAIM_MS`). The rest are withdrawn. Another gateway may have claimed on the same
	 * host meanwhile, so each account is counted again, once for all of its claims, and only now that they are recorded: of
	 * two gateways' claims, whichever is counted last finds the other, so no two are let through past an allowance. Both
	 * may be withdrawn, for a later pass to make again.
	 */
	async function withinAllowances<Claim extends CopyClaim>(claims: readonly Claim[], pass: CopyPass): Promise<Claim[]> {
		const within: Claim[] = [];
		const counted = new Map<string, Usage>();
		for (const claim of claims) {
			const { snapshot, hostId } = claim;
			const { accountId, ref } = snapshot;
			const limit = pass.hosts.get(hostId)?.savedSnapshotBytesLimit;
			if (limit !== undefined) {
				const usage = counted.get(accountId) ?? (await readUsage(accountId, pass));
				counted.set(accountId, usage);
				if (besides(usage, hostId, ref) + fullSize(snapshot) > limit) {
					await withdraw(claim, pass);
					continue;
				}
			}
			within.push(claim);
		}
		const done = now();
		const late = within.filter(({ at }) => done - at >= CLAIM_MS);
		await Promise.all(late.map((claim) => withdraw(claim, pass)));
		return within.filter((claim) => !late.includes(claim));
	}

	/**
	 * Claims a copy of a saved snapshot on a host for a create that is to have it fetched there: recorded and counted as a
	 * pass's are, and `exhausted` where the account's allowance there has no room for it. A host with no limit has it
	 * recorded too, so a delete reaches it at once.
	 */
	async function claimFor(snapshot: SavedSnapshot, hostId: string): Promise<SnapshotCopyClaim> {
		const pass = await passOf(hostId);
		const at = now();
		const takeBack = await diskHolders.recordSnapshotFetch(refId(snapshot.ref), "disk", hostId, snapshot.ref);
		return admitted({ snapshot, hostId, at, takeBack }, pass, "a host that could fetch this one");
	}

	/** A pass over one host alone. */
	async function passOf(hostId: string): Promise<CopyPass> {
		const host = await store.hosts.get(hostId);
		return newPass(new Map(host === undefined ? [] : [[hostId, host]]));
	}

	/** One claim let through (`withinAllowances`), or withdrawn and refused, saying why of the host as `on` has it. */
	async function admitted(claim: CopyClaim, pass: CopyPass, on: string): Promise<SnapshotCopyClaim> {
		if ((await withinAllowances([claim], pass)).length > 0) return { withdraw: () => withdraw(claim, pass) };
		const { snapshot, hostId } = claim;
		const limit = pass.hosts.get(hostId)?.savedSnapshotBytesLimit ?? Number.POSITIVE_INFINITY;
		const kept = besides(pass.usage.get(snapshot.accountId) ?? new Map(), hostId, snapshot.ref);
		throw kept + fullSize(snapshot) > limit
			? noRoomFor(on, limit, kept, fullSize(snapshot))
			: new KantelError("unavailable", "Counting what the account has saved there took too long");
	}

	async function sendSnapshotFetch(hostId: string, snapshot: SavedSnapshot): Promise<void> {
		const pass = await passOf(hostId);
		const at = now();
		// Found first, which refuses a host that may not hold it: only then is what its account has saved told.
		const { send, takeBack } = await recordFetch(hostId, snapshot.ref);
		await admitted({ snapshot, hostId, at, takeBack }, pass, "this host");
		await send();
	}

	/**
	 * Keeps the copies of those of `snapshots` that are saved and named by their ID alone (an older ref's host-local ID may
	 * name another snapshot on the host that would fetch it): claims those missing, then asks for those still within their
	 * accounts' allowances, some at a time.
	 */
	async function keepCopies(snapshots: readonly StoredSnapshot[], pass: CopyPass): Promise<void> {
		const saved = snapshots.filter(
			(snapshot): snapshot is SavedSnapshot =>
				snapshot.kind === "saved" &&
				snapshot.state === "ready" &&
				snapshot.ref !== undefined &&
				refHost(snapshot.ref) === undefined,
		);
		await readSandboxHosts(saved, pass);
		for (let from = 0; from < saved.length && !closed.aborted; from += COPIES_AT_ONCE) {
			const some = saved.slice(from, from + COPIES_AT_ONCE);
			const holders = await store.diskHolders.list(
				{ kind: "snapshot", version: "disk" },
				{ objectId: some.map(({ ref }) => ref) },
			);
			const claims: (CopyClaim & RecordedFetch)[] = [];
			for (const snapshot of some) {
				const its = holders.filter((holder) => holder.ref === snapshot.ref);
				const claim = await claimCopy(snapshot, its, pass).catch((error) => unlessExpected(error, snapshot.id));
				if (claim !== undefined) claims.push(claim);
			}
			// All at once, so none waits on another's host while its own may let it go. One that fails is asked of another host
			// on a later pass: this one is passed over meanwhile.
			const within = await withinAllowances(claims, pass);
			await Promise.all(
				within.map((claim) => claim.send().catch((error) => unlessExpected(error, claim.snapshot.id, claim.hostId))),
			);
		}
	}

	const keepsCopies = () => backend.diskSync !== undefined && diskHolders.syncsSnapshots;

	/** Keeps the copies of each saved snapshot with one of `refs`: a host holds its disk now. */
	async function keepCopiesOf(refs: readonly string[]): Promise<void> {
		if (!keepsCopies()) return;
		await keepCopies(await store.snapshots.list(undefined, { ref: refs }), await newPass());
	}

	/**
	 * Keeps every saved snapshot's copies, a page of them at a time, reading in full only those short of one that some host
	 * could take (in a pool of one host, all are short and none is read): run by the
	 * sweep, where no gateway has begun a pass within `everyMs`, and at once (without it) on a host's revocation, so a copy
	 * lost with a host revoked or away is made again from the one left.
	 */
	async function keepEverySnapshotsCopies(everyMs?: number): Promise<void> {
		if (!keepsCopies()) return;
		if (everyMs !== undefined && !(await takePass(store, "snapshotCopies", everyMs, now()))) return;
		const pass = await newPass();
		let after: number | undefined;
		do {
			const page = await store.countedSnapshotsPage({
				limit: SNAPSHOTS_PAGE,
				...(after === undefined ? {} : { after }),
			});
			after = page.next;
			await readSandboxHosts(page.items, pass);
			const at = now();
			const short: string[] = [];
			for (const snapshot of page.items) {
				const { id, holders } = snapshot;
				const poolId = poolOf(snapshot, pass);
				if (poolId === undefined || !holders.some((holder) => holder.state === "held")) continue;
				if (keepingCopies(holders, pass.hosts, poolId, at).length >= SNAPSHOT_COPIES) continue;
				if (![...pass.hosts.values()].some((host) => couldTakeCopy(host, snapshot, holders, poolId, at))) continue;
				if (await wantsCopies(snapshot.accountId, pass)) short.push(id);
			}
			if (short.length > 0) await keepCopies(await store.snapshots.list(undefined, { id: short }), pass);
		} while (after !== undefined && !closed.aborted);
	}

	/**
	 * The hosts a sandbox made from `snapshot` can start on (`SandboxSpec.snapshotCopies`, docs/design/disk-store.md,
	 * "Phase 3 notes"): the host it was taken on (`hostOfSnapshot`), its first holder, then each host with a copy of its
	 * disk (the catalogue's `snapshot` holders of its ref), each with whether its copy restores the snapshot's memory (the
	 * host it was taken on, or a copy whose memory came too, which a host fetches only where it restores it). It may be
	 * fetched by another host where snapshots are synced, its pool can be told (a copy is offered only in it), and a
	 * holder online in it has reported its disk: soon, for one just saved (`due`), and never for an automatic one.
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
		if (!fetch) {
			const until = snapshot.createdAt + SAVE_REPORTED_MS;
			// Nobody has reported it yet, and its own host is there to.
			const due =
				snapshot.kind === "saved" &&
				diskHolders.syncsSnapshots &&
				poolId !== undefined &&
				refHost(ref) === undefined &&
				disks.length === 0 &&
				online.has(origin ?? "") &&
				now() < until;
			if (!due) return { holders, memory, fetch };
			return { holders, memory, fetch, due: { until, read: () => snapshotCopiesOf(snapshot, hosts, poolId) } };
		}
		return {
			holders,
			memory,
			fetch,
			...(architectures.length > 0 ? { architectures } : {}),
			claim: (hostId) => claimFor({ ...snapshot, ref }, hostId),
		};
	}

	return { snapshotCopiesOf, keepCopiesOf, keepEverySnapshotsCopies, sendSnapshotFetch };
}
