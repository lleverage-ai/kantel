/**
 * Snapshots as callers have them: which they may see and use, the pool a sandbox made from one goes in, and the routes
 * that take, save, list, read and delete them. Their bytes are `snapshot-bytes.ts`'s.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { AUTOMATIC_SNAPSHOT_TTL_MS, KantelError, placementError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import { actingAccount, type Principal, requireScope, roleIn } from "./auth.ts";
import { hostNotConnected, type SandboxBackend, type SnapshotMadeOn } from "./backend.ts";
import type { DiskHolders } from "./disk-holders.ts";
import type { Events } from "./events.ts";
import { filesPage } from "./file-pages.ts";
import { decodeUtf8, type GuestCalls, MAX_FILE_BYTES } from "./guest-calls.ts";
import type { HostRegistry } from "./host-registry.ts";
import type { Idempotency } from "./idempotency.ts";
import { recordedMachine, recordsMachine } from "./machine.ts";
import type { Makers } from "./makers.ts";
import { collectPage, encodeNewestCursor, parseNewestCursor } from "./paging.ts";
import { pooled } from "./pools.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import { hostRef, refHost, refId } from "./snapshot-refs.ts";
import type {
	ComputeStore,
	SavedForName,
	StoredDiskHolder,
	StoredHost,
	StoredSandbox,
	StoredSnapshot,
} from "./store.ts";
import type { ComputeLimits } from "./usage.ts";
import { bytesToBase64, homeFor, newestFirst, notFound, randomId, resolvePath, unique } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type Sandbox = computeSchema.Sandbox;

/** What a snapshot was made on (`SnapshotMadeOn`), copied for another record: none where it says none. */
export function madeOnOf(made: SnapshotMadeOn): SnapshotMadeOn {
	return {
		...(made.cpu === undefined ? {} : { cpu: { ...made.cpu } }),
		...(made.runtime === undefined ? {} : { runtime: made.runtime }),
	};
}

/**
 * Whether a snapshot of a running sandbox (`asked`, as read when it was asked for) becomes its newest, what it resumes
 * from: only if nothing newer was published since. A stop, a move, an upgrade, a loss and a delete each say what its
 * newest is, or that it has none, in a write that moves its `lifecycle` on, so any of those is newer. Of others taken
 * as it ran, one asked for later is, by the clocks of the gateways that took them (either is of the same run, so near
 * enough does); the one it had when asked is older, whatever they say.
 */
function becomesNewest(snapshot: StoredSnapshot, asked: StoredSandbox, latest: StoredSandbox): boolean {
	return (
		latest.lifecycle === asked.lifecycle &&
		(latest.latestSnapshotId === asked.latestSnapshotId || (latest.latestSnapshotAt ?? 0) <= snapshot.createdAt)
	);
}

/** The states a sandbox runs again from by its newest snapshot, is doing so from, or may yet come to. */
const NEEDS_NEWEST: readonly Sandbox["state"][] = ["stopped", "paused", "error", "starting", "stopping"];

type SnapshotRoutes =
	| "listSnapshots"
	| "takeSnapshot"
	| "saveSnapshot"
	| "getSnapshot"
	| "listSnapshotFiles"
	| "readSnapshotFile"
	| "deleteSnapshot"
	| "fetchHostSnapshot";

export type SnapshotHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, SnapshotRoutes>;

export interface SnapshotsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly limits: ComputeLimits;
	readonly work: Pick<GatewayWork, "settledOn">;
	readonly records: Pick<SandboxRecords, "mustGetSandbox" | "patchSandbox">;
	readonly access: Pick<
		SandboxAccess,
		"canSee" | "canSeeEach" | "readableOf" | "requireRunning" | "sandboxFor" | "settledFor"
	>;
	readonly hosts: Pick<
		HostRegistry,
		"hostBack" | "hostFor" | "livePool" | "mayKnowHost" | "poolName" | "requireHostReachable"
	>;
	readonly diskHolders: DiskHolders;
	readonly snapshotBytes: SnapshotBytes;
	readonly fence: Pick<AccountFence, "holdSnapshot">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly once: Idempotency["once"];
	readonly emit: Events["emit"];
	readonly fileEntry: GuestCalls["fileEntry"];
	/** How far behind a recorded base is, where image patching knows it. */
	readonly baseView: (base: string | undefined) => computeSchema.SandboxBase | undefined;
}

export interface Snapshots {
	readonly handlers: SnapshotHandlers;
	/** `role`: the caller's in that account, where it is already read. */
	snapshotFrom(
		principal: Principal,
		accountId: string,
		from: string,
		role?: computeSchema.MemberRole,
	): Promise<StoredSnapshot>;
	requireMicrovmSnapshot(snapshot: StoredSnapshot): void;
	checkAutoUpgradeFrom(principal: Principal, accountId: string, from: string): Promise<StoredSnapshot>;
	/** A snapshot's ref, for a boot from it: refused unless it is ready. */
	readyRef(snapshot: StoredSnapshot): string;
	poolOfSnapshot(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		kept?: { readonly id: string; readonly name: string; readonly instead: string },
	): Promise<string | undefined>;
	poolOfTaken(sandbox: StoredSandbox, ref: string | undefined): Promise<string | undefined>;
	withSnapshotTimes(items: readonly Sandbox[]): Promise<Sandbox[]>;
}

export function createSnapshots(options: SnapshotsOptions): Snapshots {
	const { store, backend, now, limits, diskHolders, once, emit, fileEntry, baseView } = options;
	const { settledOn } = options.work;
	const { mustGetSandbox, patchSandbox } = options.records;
	const { canSee, canSeeEach, readableOf, requireRunning, sandboxFor, settledFor } = options.access;
	const { hostBack, hostFor, livePool, mayKnowHost, poolName, requireHostReachable } = options.hosts;
	const {
		admitSave,
		forgetSnapshot,
		forgetUnnamed,
		holdsMemory,
		hostOfSnapshot,
		keptSize,
		releaseRef,
		savedBytesOver,
		sendSnapshotFetch,
	} = options.snapshotBytes;
	const { holdSnapshot } = options.fence;
	const { actorOf } = options.makers;

	/**
	 * The pool a sandbox made or forked from `snapshot` goes in: the snapshot's own (`poolId`), else (one from before
	 * pools, or whose pool has since been deleted) the pool of the host holding it, among `hosts`. Refused,
	 * `host_unavailable`, when that host is in another pool than the snapshot's now (moved since): a snapshot stays in its
	 * pool, and nothing is made from it in another. Undefined where neither can be told.
	 *
	 * One that must go in a pool (`kept`: the pool a create named, or the one an upgrading isolate is in) is refused,
	 * `host_unavailable`, when the snapshot is in another, or when its pool can't be told, which isn't guessed. `name`:
	 * that pool as the caller knows it; `instead`: what to do then.
	 */
	async function poolOfSnapshot(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		kept?: { readonly id: string; readonly name: string; readonly instead: string },
	): Promise<string | undefined> {
		const holderId = await hostOfSnapshot(snapshot);
		const holderPool = holderId === undefined ? undefined : hosts.find((host) => host.id === holderId)?.poolId;
		const recorded = await livePool(snapshot.poolId);
		// A ref naming no host (a saved snapshot's ID alone) is its pool's, on any of its holders there: the host it was
		// taken on moving to another pool leaves the copies in its own.
		const named = snapshot.ref !== undefined && refHost(snapshot.ref) !== undefined;
		if (recorded !== undefined && holderPool !== undefined && holderPool !== recorded && named) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				`The snapshot is in pool ${await poolName(recorded)}, and the host holding it is in pool ${await poolName(holderPool)} now: nothing is made from it outside its pool`,
			);
		}
		const pool = recorded ?? holderPool;
		if (kept !== undefined && pool !== kept.id) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				pool === undefined
					? `The snapshot's pool can't be told, so it can't be made in ${kept.name}: ${kept.instead}`
					: `The snapshot is in pool ${await poolName(pool)}, not ${kept.name}: a sandbox made from it runs only in its pool`,
			);
		}
		return pool;
	}

	/**
	 * The hosts each saved snapshot is on (`Snapshot.hosts`), by its ID, as their hosts report them: the catalogue's
	 * holders of its disk under its ref (`snapshot` holders), held or being fetched, the host it was taken on first, each
	 * with whether a sandbox made from it there restores its memory (its own host, or a copy whose memory is held there
	 * too). One rule for every snapshot whose holdings are reported. Those that aren't, an isolate's (only the microVM
	 * tier reports snapshots) and a ref naming its host with no holder (its host may be from before hosts reported them),
	 * are listed on the host they were taken on, as their save said, the only word there is. A revoked host holds
	 * nothing. Each is named only to a caller who may be told of it (`mayKnowHost`). None for an automatic snapshot, or
	 * one not yet ready. The holders and the hosts are each read once for them all.
	 */
	async function snapshotHostsView(
		principal: Principal,
		snapshots: readonly StoredSnapshot[],
	): Promise<Map<string, computeSchema.SnapshotHost[]>> {
		const saved = snapshots.flatMap((snapshot) =>
			snapshot.kind === "saved" && snapshot.ref !== undefined ? [{ ...snapshot, ref: snapshot.ref }] : [],
		);
		if (saved.length === 0) return new Map();
		const [holders, origins] = await Promise.all([
			store.diskHolders.list({}, { objectId: unique(saved.map(({ ref }) => refId(ref))) }),
			Promise.all(saved.map(hostOfSnapshot)),
		]);
		const placed = saved.map((snapshot, at) => ({
			snapshot,
			entries: heldOn(
				snapshot,
				origins[at],
				holders.filter((holder) => holder.kind === "snapshot" && holder.ref === snapshot.ref),
			),
		}));
		const hostIds = unique(placed.flatMap(({ entries }) => entries.map(({ hostId }) => hostId)));
		const hosts = new Map(
			hostIds.length === 0 ? [] : (await store.hosts.list(undefined, { id: hostIds })).map((host) => [host.id, host]),
		);
		return new Map(
			placed.map(({ snapshot, entries }) => [
				snapshot.id,
				entries.flatMap(({ hostId, state, memory }) => {
					const host = hosts.get(hostId);
					if (host?.state === "revoked") return [];
					const named = host !== undefined && mayKnowHost(principal, host, snapshot.accountId);
					return [{ ...(named ? { hostId: host.id, hostName: host.name } : {}), state, memory }];
				}),
			]),
		);
	}

	/** Where `snapshotHostsView` lists one snapshot, by its `holders` and the host it was taken on (`origin`). */
	function heldOn(
		snapshot: StoredSnapshot & { readonly ref: string },
		origin: string | undefined,
		holders: readonly StoredDiskHolder[],
	): { hostId: string; state: "held" | "fetching"; memory: boolean }[] {
		const disks = holders.filter((holder) => holder.version === "disk" && holder.state !== "deleting");
		if (snapshot.sandboxType === "isolate" || (refHost(snapshot.ref) !== undefined && disks.length === 0)) {
			return origin === undefined ? [] : [{ hostId: origin, state: "held", memory: snapshot.memory }];
		}
		const withMemory = new Set(
			holders.filter((holder) => holder.version === "memory" && holder.state === "held").map((holder) => holder.hostId),
		);
		return disks
			.map((holder) => {
				const held = holder.state === "held";
				const memory = snapshot.memory && held && (holder.hostId === origin || withMemory.has(holder.hostId));
				return { hostId: holder.hostId, state: held ? ("held" as const) : ("fetching" as const), memory };
			})
			.sort((a, b) => Number(b.hostId === origin) - Number(a.hostId === origin));
	}

	/**
	 * `requireHostReachable` for what's on a snapshot's host (its files, a copy of its bytes): refused at once, without
	 * naming the host, rather than failing in the host call. A ref no host backend names (the stub's) always passes.
	 */
	async function requireSnapshotHostReachable(ref: string): Promise<void> {
		const hostId = refHost(ref);
		if (hostId === undefined || backend.hostConnected === undefined) return;
		if ((await backend.hostConnected(hostId).catch(() => undefined)) !== false) return;
		if (!(await hostBack(hostId))) throw hostNotConnected();
	}

	/**
	 * How many of an account's sandboxes were made from each snapshot (`source.snapshotId`: a create from it, or a fork
	 * from it; `upgradedFrom.snapshotId`: an upgrade into it), deleted ones included, by the snapshot's ID: a snapshot's
	 * `uses`.
	 */
	async function usesIn(accountId: string, snapshotIds: readonly string[]): Promise<Map<string, number>> {
		return store.snapshotUses(accountId, snapshotIds);
	}

	/** A snapshot as the API answers it; `uses` from `usesIn`, 0 for one just made. */
	const snapshotView = (snapshot: StoredSnapshot, uses = 0): computeSchema.Snapshot => ({
		id: snapshot.id,
		accountId: snapshot.accountId,
		kind: snapshot.kind,
		name: snapshot.name,
		description: snapshot.description,
		...(snapshot.labels === undefined ? {} : { labels: snapshot.labels }),
		sandboxId: snapshot.sandboxId,
		sandboxType: snapshot.sandboxType,
		state: snapshot.state,
		trigger: snapshot.trigger,
		memory: snapshot.memory,
		...recordedMachine(snapshot),
		...(snapshot.minMemoryMb === undefined ? {} : { minMemoryMb: snapshot.minMemoryMb }),
		sizeBytes: snapshot.sizeBytes,
		uses,
		createdAt: snapshot.createdAt,
		// An automatic snapshot's state is from when it was taken; a saved one's only where it was kept, since one saved
		// before then may be a copy of an older snapshot.
		...(snapshot.takenAt !== undefined
			? { takenAt: snapshot.takenAt }
			: snapshot.kind === "automatic"
				? { takenAt: snapshot.createdAt }
				: {}),
		createdBy: snapshot.createdBy,
		expiresAt: snapshot.expiresAt,
		base: baseView(snapshot.base),
		...pooled(snapshot.poolId),
	});

	/**
	 * Sandboxes with when their latest snapshot was taken, for those whose record has the snapshot but not when (kept
	 * before records had it): from the snapshot's own record, if it is still there.
	 */
	async function withSnapshotTimes(items: readonly Sandbox[]): Promise<Sandbox[]> {
		return Promise.all(
			items.map(async (item) => {
				if (item.latestSnapshotId === undefined || item.latestSnapshotAt !== undefined) return item;
				const snapshot = await store.snapshots.get(item.latestSnapshotId);
				return snapshot === undefined ? item : { ...item, latestSnapshotAt: snapshot.createdAt };
			}),
		);
	}

	/**
	 * Refuses bytes just taken of `read` (a running sandbox, as read before they were taken) when what they are of can't
	 * be told: the sandbox began or ended an upgrade meanwhile, so they may be the isolate's or the microVM's. The bytes go
	 * again (`taken`). A snapshot's `sandboxType` is then always what its bytes are of.
	 */
	async function requireSameTier(read: StoredSandbox, taken: Pick<StoredSnapshot, "ref" | "hostId">): Promise<void> {
		const latest = await store.sandboxes.get(read.id);
		if (latest === undefined) return;
		if (
			latest.type === read.type &&
			latest.upgrading === undefined &&
			latest.upgradedFrom?.at === read.upgradedFrom?.at
		) {
			return;
		}
		await releaseRef(taken);
		throw new KantelError("conflict", "The sandbox was upgraded while its snapshot was taken; take it again");
	}

	/** An upgrade starts its microVM from a microVM's snapshot, never an isolate's (`invalid`). */
	function requireMicrovmSnapshot(snapshot: StoredSnapshot): void {
		if (snapshot.sandboxType === "isolate") {
			throw new KantelError(
				"invalid",
				`Snapshot ${snapshot.id} is of an isolate: an isolate upgrades into a snapshot of a microVM`,
			);
		}
	}

	/**
	 * What an isolate's automatic upgrade is to start from (`autoUpgradeFrom`), checked as its upgrade will take it: the
	 * snapshot's pool too, by the caller, once the sandbox's is known (`poolOfSnapshot`).
	 */
	async function checkAutoUpgradeFrom(principal: Principal, accountId: string, from: string): Promise<StoredSnapshot> {
		const snapshot = await snapshotFrom(principal, accountId, from);
		requireMicrovmSnapshot(snapshot);
		return snapshot;
	}

	/** The snapshot `from` names in an account: a snapshot's ID, or a saved snapshot's name. */
	async function snapshotFrom(
		principal: Principal,
		accountId: string,
		from: string,
		role?: computeSchema.MemberRole,
	): Promise<StoredSnapshot> {
		const byId = await store.snapshots.get(from);
		if (byId !== undefined && byId.accountId === accountId && (await canSeeSnapshot(principal, byId, role))) {
			if (byId.state !== "ready" || byId.ref === undefined)
				throw new KantelError("conflict", "The snapshot isn't ready");
			return byId;
		}
		// Not a save of the name still being let through, or one refused or replaced still having its bytes deleted.
		const [byName] = (await store.snapshots.list({ accountId, kind: "saved", name: from })).filter(
			(record) => record.state === "ready",
		);
		if (byName === undefined || byName.ref === undefined) throw notFound(`snapshot named ${from}`);
		return byName;
	}

	async function canSeeSnapshot(
		principal: Principal,
		snapshot: StoredSnapshot,
		known?: computeSchema.MemberRole,
	): Promise<boolean> {
		const role = known ?? (await roleIn(store, principal, snapshot.accountId));
		if (role === undefined) return false;
		if (snapshot.kind === "saved" || snapshot.sandboxId === undefined) return true;
		const sandbox = await store.sandboxes.get(snapshot.sandboxId);
		return sandbox === undefined || (await canSee(principal, sandbox, role));
	}

	async function snapshotFor(
		principal: Principal,
		snapshotId: string,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredSnapshot> {
		const snapshot = await store.snapshots.get(snapshotId);
		// One expiry is deleting is gone to every read.
		if (snapshot === undefined || snapshot.state === "deleting" || !(await canSeeSnapshot(principal, snapshot))) {
			throw notFound("snapshot");
		}
		requireScope(principal, scope, (await roleIn(store, principal, snapshot.accountId)) ?? "member");
		return snapshot;
	}

	/** A ready snapshot's ref naming its host (`hostRef`), for a call to that host. */
	const readyRef = (snapshot: StoredSnapshot): string => {
		const ref = hostRef(snapshot);
		if (snapshot.state !== "ready" || ref === undefined) {
			throw new KantelError("conflict", "The snapshot isn't ready");
		}
		return ref;
	};

	/**
	 * The pool a snapshot of `sandbox` at `ref` belongs to (`StoredSnapshot.poolId`): its host's, the host the ref names
	 * (else, a backend's opaque ref, the sandbox's host), where Kantel knows it; else the sandbox's pool. Absent only for a
	 * sandbox from before pools on a host with none.
	 */
	async function poolOfTaken(sandbox: StoredSandbox, ref: string | undefined): Promise<string | undefined> {
		const hostId = (ref === undefined ? undefined : refHost(ref)) ?? sandbox.hostId;
		const host = hostId === undefined ? undefined : await store.hosts.get(hostId);
		return host?.poolId ?? sandbox.poolId;
	}

	/**
	 * Moves a running sandbox's newest back from `from`, about to be deleted, to the one before it: the first still there
	 * (another delete, or expiry, may be at one), else none. Never to a later one, which may be being deleted too. A
	 * pointer another write moved meanwhile is left as it is. Only one of what the sandbox is now: an upgraded sandbox's
	 * from before are an isolate's, which its microVM never starts from.
	 */
	async function moveNewestBack(sandbox: StoredSandbox, from: StoredSnapshot): Promise<void> {
		const history = newestFirst(await store.snapshots.list({ sandboxId: sandbox.id, kind: "automatic" }));
		const at = history.findIndex(({ id }) => id === from.id);
		// Its record gone already, its place among those of its millisecond has too: none of them is taken for older.
		const before = at < 0 ? history.filter(({ createdAt }) => createdAt < from.createdAt) : history.slice(at + 1);
		const older = before.filter((entry) => entry.state === "ready" && entry.sandboxType === sandbox.type);
		const back = (to?: StoredSnapshot) => (latest: StoredSandbox) =>
			latest.latestSnapshotId === from.id && !NEEDS_NEWEST.includes(latest.state)
				? { ...latest, latestSnapshotId: to?.id, latestSnapshotAt: to?.createdAt }
				: undefined;
		for (const to of older) {
			if ((await store.nameSnapshot(sandbox.id, to.id, back(to))) !== undefined) return;
		}
		await patchSandbox(sandbox.id, back());
	}

	const handlers: SnapshotHandlers = {
		listSnapshots: async (principal, { query }) => {
			const acting = await actingAccount(store, principal, query.account);
			const { account, role } = acting;
			requireScope(principal, "snapshots:read", role);
			const { size, after, offset } = await parseNewestCursor(query.limit, query.cursor, (id) =>
				store.seqOf("snapshots", id, { accountId: account.id }),
			);
			// Cache per-sandbox visibility within this call and read each batch's unseen sandboxes in one query.
			const seen = new Map<string, boolean>();
			const resolveVisibility = async (sandboxIds: readonly string[]): Promise<void> => {
				const unseen = unique(sandboxIds.filter((id) => !seen.has(id)));
				if (unseen.length === 0) return;
				const read = await store.sandboxesRead(unseen);
				const visible = await canSeeEach(principal, read, role);
				// One that isn't there hides nothing.
				for (const id of unseen) seen.set(id, true);
				for (const [at, { id }] of read.entries()) seen.set(id, visible[at] === true);
			};
			const matchesQuery = (snapshot: StoredSnapshot) =>
				snapshot.accountId === account.id &&
				(query.kind === undefined || snapshot.kind === query.kind) &&
				(query.sandboxId === undefined || snapshot.sandboxId === query.sandboxId) &&
				snapshot.state !== "deleting";
			const page = await collectPage({
				size,
				start: after,
				offset,
				encode: ({ createdAt, id }: StoredSnapshot) => encodeNewestCursor({ at: createdAt, id }),
				fetch: (limit, cursor) =>
					store.listSnapshotsPage(
						{
							accountId: account.id,
							...(query.sandboxId !== undefined ? { sandboxId: query.sandboxId } : {}),
							...(query.kind !== undefined ? { kind: query.kind } : {}),
						},
						{ limit, after: cursor },
					),
				filterBatch: async (items) => {
					const ids = items.flatMap((snapshot) =>
						matchesQuery(snapshot) && snapshot.kind !== "saved" && snapshot.sandboxId !== undefined
							? [snapshot.sandboxId]
							: [],
					);
					await resolveVisibility(ids);
					return items.map(
						(snapshot) =>
							matchesQuery(snapshot) &&
							(snapshot.kind === "saved" || snapshot.sandboxId === undefined || seen.get(snapshot.sandboxId) === true),
					);
				},
			});
			const pageItems = page.items;
			const nextCursor = page.nextCursor;
			const uses =
				pageItems.length === 0
					? new Map<string, number>()
					: await usesIn(
							account.id,
							pageItems.map((snapshot) => snapshot.id),
						);
			const missingRefs = [
				...new Set(pageItems.flatMap((snapshot) => (!snapshot.memory && snapshot.ref ? [snapshot.ref] : []))),
			];
			const memoryRefs = new Set<string>();
			if (missingRefs.length > 0) {
				for (const snapshot of await store.snapshots.list({ memory: true }, { ref: missingRefs })) {
					if (snapshot.ref !== undefined) memoryRefs.add(snapshot.ref);
				}
			}
			// A saved snapshot is listed whoever may see its sandbox, whose name only those who may read it are told.
			const savedOf = ({ kind, sandboxId }: StoredSnapshot) => (kind === "saved" ? sandboxId : undefined);
			const sources = unique(pageItems.flatMap((snapshot) => savedOf(snapshot) ?? []));
			const readable =
				sources.length === 0 ? undefined : await readableOf(principal, sources, "sandboxes:read", acting);
			const told = pageItems.map((snapshot) => ({
				...snapshot,
				memory: snapshot.memory || (snapshot.ref !== undefined && memoryRefs.has(snapshot.ref)),
			}));
			const hostsOf = query.hosts === true ? await snapshotHostsView(principal, told) : undefined;
			const items = told.map((snapshot) => {
				const source = savedOf(snapshot);
				const hosts = hostsOf?.get(snapshot.id);
				return {
					...snapshotView(snapshot, uses.get(snapshot.id) ?? 0),
					...(hosts === undefined ? {} : { hosts }),
					...(source === undefined ? {} : { sandboxName: readable?.get(source)?.name ?? "" }),
				};
			});
			return { items, nextCursor };
		},

		takeSnapshot: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "snapshots:write");
			return once(principal, "takeSnapshot", { params, body, idempotencyKey }, async () => {
				const current = await requireRunning(principal, sandbox);
				// When it was asked for, not answered: a stop's meanwhile is newer, however late this one's answer comes.
				const at = now();
				const taken = await backend.takeSnapshot(current.id, { memory: body.memory === true });
				await requireSameTier(current, taken);
				const snapshot = {
					id: randomId("snap"),
					accountId: current.accountId,
					kind: "automatic",
					description: body.description,
					...(body.labels === undefined ? {} : { labels: body.labels }),
					sandboxId: current.id,
					sandboxType: current.type,
					state: "ready",
					trigger: "manual",
					memory: taken.memory === true,
					...recordedMachine(current),
					sizeBytes: taken.sizeBytes,
					createdAt: at,
					takenAt: at,
					createdBy: actorOf(principal),
					expiresAt: at + AUTOMATIC_SNAPSHOT_TTL_MS,
					ref: taken.ref,
					...(taken.hostId === undefined ? {} : { hostId: taken.hostId }),
					...(taken.base === undefined ? {} : { base: taken.base }),
					...madeOnOf(taken),
					...pooled(await poolOfTaken(current, taken.ref)),
				} satisfies StoredSnapshot;
				// Named as it is stored: of a sandbox that runs, one found that its record doesn't name never will be, so a
				// delete on any gateway goes by that record alone (`deleteSnapshot`).
				await store.putSnapshotOf(snapshot, (latest) =>
					becomesNewest(snapshot, current, latest)
						? { ...latest, latestSnapshotId: snapshot.id, latestSnapshotAt: snapshot.createdAt }
						: undefined,
				);
				await holdSnapshot(snapshot).catch(async (error: unknown) => {
					await patchSandbox(current.id, (latest) =>
						latest.latestSnapshotId === snapshot.id
							? { ...latest, latestSnapshotId: undefined, latestSnapshotAt: undefined }
							: undefined,
					);
					throw error;
				});
				return snapshotView(snapshot);
			});
		},

		saveSnapshot: async (principal, { body, idempotencyKey }) => {
			const { sandbox } = await sandboxFor(principal, body.sandboxId, "snapshots:write");
			// A retry would be `conflict` on its own name, or with `replace` save it again and delete the first.
			return once(principal, "saveSnapshot", { body, idempotencyKey }, async () => {
				// Its host away: refused before waiting behind what's queued on it (a stop waits minutes for the host).
				await requireHostReachable(sandbox);
				const current = await settledFor(principal, sandbox.id);
				/** Those of its account's saved snapshots it replaces: refused where its name is taken, or there are too many. */
				const replaces = ({ named, count }: SavedForName): readonly StoredSnapshot[] => {
					if (named.length > 0 && body.replace !== true) {
						throw new KantelError("conflict", `A saved snapshot is already named ${body.name}`);
					}
					if (named.length === 0 && limits.savedSnapshots !== undefined && count >= limits.savedSnapshots) {
						throw new KantelError("exhausted", `The account may keep ${limits.savedSnapshots} saved snapshots`);
					}
					return named;
				};
				// Before anything is taken for it, and again as it is let through (`admitSave`): one still being saved holds no
				// name or place yet, nor does one having its bytes deleted.
				const [existing] = replaces(await store.savedForName(current.accountId, body.name));
				// A history entry, or a stopped sandbox's newest snapshot: its bytes kept under a ref of the saved snapshot's
				// own (`keepSnapshot`), since a host prunes automatic snapshots, and removes them with their sandbox. The
				// entry stays in the sandbox's history, automatic, on its own ref.
				const source =
					body.snapshotId !== undefined
						? await store.snapshots.get(body.snapshotId)
						: current.state === "running" || current.latestSnapshotId === undefined
							? undefined
							: await store.snapshots.get(current.latestSnapshotId);
				if (body.snapshotId !== undefined && (source === undefined || source.sandboxId !== current.id)) {
					throw notFound("snapshot of this sandbox");
				}
				// What its bytes are of: a copied snapshot's own (an upgraded sandbox's from before are an isolate's), else what
				// the sandbox is now.
				const type = source?.sandboxType ?? current.type;
				if (body.minMemoryMb !== undefined && body.minMemoryMb > 0 && type !== "microvm") {
					throw new KantelError("invalid", "Only a microVM's snapshot takes minMemoryMb");
				}
				// The least memory a sandbox made from it may have: as given, 0 for none, else the one it replaces keeps its own.
				const minMemoryMb =
					body.minMemoryMb === undefined ? existing?.minMemoryMb : body.minMemoryMb > 0 ? body.minMemoryMb : undefined;
				let ref: string;
				// The host its bytes were taken on, where the backend said: where its ref names none, its first holder.
				let takenOn: string | undefined;
				let sizeBytes: number | undefined;
				// All its files take, shared ones included: what the host's limit counts it at.
				let fullSizeBytes: number | undefined;
				// The base its disk is on, from what it is saved from: kept so a template made from it shows how far behind it is.
				let base: string | undefined;
				// Whether the bytes hold memory: a copied snapshot's own say, or the host's for one taken now.
				let memory = false;
				// What its memory was made on, where its host said.
				let made: SnapshotMadeOn = {};
				// When the bytes were taken: a copied snapshot's own time (its source's, for one saved before this was kept), else now.
				let takenAt: number | undefined;
				// The machine of the sandbox when the bytes were taken: a copied snapshot's own, where it records one, else the
				// sandbox's where it is still what they were taken of (an isolate's records none).
				let machine = type === current.type ? recordedMachine(current) : {};
				if (source !== undefined) {
					const from = readyRef(source);
					await requireSnapshotHostReachable(from);
					const kept = await backend.keepSnapshot?.(from);
					// Sharing its source's bytes, it names them as its source does.
					ref = kept?.ref ?? source.ref ?? from;
					takenOn = kept === undefined ? source.hostId : kept.hostId;
					// Its new bytes are recorded (`admitSave`) whatever happens here: a size not worked out is its whole size.
					sizeBytes =
						kept === undefined ? source.sizeBytes : await keptSize(kept, existing).catch(() => kept.sizeBytes);
					// Sharing its source's ref: the source's full size, where recorded (else read from the host when counted).
					fullSizeBytes = kept === undefined ? source.fullSizeBytes : kept.sizeBytes;
					base = kept?.base ?? source.base;
					made = madeOnOf(kept?.runtime === undefined ? source : kept);
					memory = kept?.memory ?? (await holdsMemory(source));
					takenAt = source.takenAt ?? (source.kind === "automatic" ? source.createdAt : undefined);
					if (recordsMachine(source)) machine = recordedMachine(source);
				} else if (
					current.state === "running" ||
					// Stopped with no snapshot of that (it couldn't be saved): its host has its disk, to save now.
					(current.hostId !== undefined && (current.state === "stopped" || current.state === "paused"))
				) {
					// Its host went while the save waited.
					await requireHostReachable(current);
					// At the host's limit already: nothing is taken.
					const full = await savedBytesOver(current.accountId, current.hostId, existing);
					if (full !== undefined) throw full;
					const taken = await backend.takeSnapshot(current.id, { memory: body.memory === true });
					await requireSameTier(current, taken);
					ref = taken.ref;
					takenOn = taken.hostId;
					sizeBytes = await keptSize(taken, existing).catch(() => taken.sizeBytes);
					fullSizeBytes = taken.sizeBytes;
					base = taken.base;
					made = madeOnOf(taken);
					memory = taken.memory === true;
				} else {
					throw new KantelError("conflict", "The sandbox has no state to save yet");
				}
				const savedAt = now();
				// Stored and counted before it's let through, so saves at once can't pass the limit together; refused, its
				// new bytes go again (a shared source's stay).
				const snapshot: StoredSnapshot = {
					id: randomId("snap"),
					accountId: current.accountId,
					kind: "saved",
					name: body.name,
					description: body.description,
					...(body.labels === undefined ? {} : { labels: body.labels }),
					sandboxId: current.id,
					sandboxType: type,
					state: "ready",
					trigger: "save",
					memory,
					...machine,
					...(minMemoryMb === undefined ? {} : { minMemoryMb }),
					sizeBytes,
					...(fullSizeBytes === undefined ? {} : { fullSizeBytes }),
					createdAt: savedAt,
					...(source === undefined ? { takenAt: savedAt } : takenAt === undefined ? {} : { takenAt }),
					createdBy: actorOf(principal),
					ref,
					...(takenOn === undefined ? {} : { hostId: takenOn }),
					...(base === undefined ? {} : { base }),
					...made,
					// A copy's is its source's: the pool it was taken in.
					...pooled(source?.poolId ?? (await poolOfTaken(current, ref))),
				};
				const replaced = await admitSave(snapshot, { replacing: existing, hold: holdSnapshot, replaces });
				for (const gone of replaced) {
					await forgetSnapshot(gone);
					await releaseRef(gone);
					await emit("snapshot.deleted", gone.accountId, {
						snapshotId: gone.id,
						data: { name: gone.name, actor: actorOf(principal) },
					});
				}
				await emit("snapshot.saved", snapshot.accountId, {
					snapshotId: snapshot.id,
					data: { name: snapshot.name, actor: actorOf(principal) },
				});
				return snapshotView(snapshot);
			});
		},

		getSnapshot: async (principal, { params }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:read");
			const uses = (await usesIn(snapshot.accountId, [snapshot.id])).get(snapshot.id) ?? 0;
			const memory = await holdsMemory(snapshot);
			const hosts = (await snapshotHostsView(principal, [{ ...snapshot, memory }])).get(snapshot.id);
			return { ...snapshotView({ ...snapshot, memory }, uses), ...(hosts === undefined ? {} : { hosts }) };
		},

		listSnapshotFiles: async (principal, { params, query }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:read");
			const home = homeFor(snapshot.sandboxType);
			const path = resolvePath(query.path ?? home, home);
			const ref = readyRef(snapshot);
			// Its files are on its host: refused at once while that's away (its record and history are still answered).
			await requireSnapshotHostReachable(ref);
			const { entries, nextCursor } = await filesPage(query, (page) => backend.listSnapshotFiles(ref, path, page));
			return { path, items: entries.map(fileEntry), nextCursor };
		},

		readSnapshotFile: async (principal, { params, query }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:read");
			const path = resolvePath(query.path, homeFor(snapshot.sandboxType));
			const ref = readyRef(snapshot);
			await requireSnapshotHostReachable(ref);
			const bytes = await backend.readSnapshotFile(ref, path);
			if (bytes.byteLength > MAX_FILE_BYTES) throw new KantelError("invalid", `${path} is larger than 1 MiB`);
			const encoding = query.encoding ?? "utf8";
			return {
				path,
				encoding,
				content: encoding === "base64" ? bytesToBase64(bytes) : decodeUtf8(bytes, path),
				size: bytes.byteLength,
			};
		},

		deleteSnapshot: async (principal, { params }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:write");
			const sandbox = snapshot.sandboxId === undefined ? undefined : await store.sandboxes.get(snapshot.sandboxId);
			if (sandbox !== undefined) await settledOn(sandbox.id);
			// Again where its sandbox has come to name it since: a delete of a later one, on another gateway, moved its newest
			// back to this.
			do {
				// Read after the snapshot was: one a stop on another gateway took is found either with its sandbox `stopping`
				// still, about to name it, or named.
				const current = sandbox === undefined ? undefined : await mustGetSandbox(sandbox.id);
				if (current?.state === "stopping" && snapshot.kind === "automatic") {
					throw new KantelError("conflict", "The sandbox is stopping: delete its snapshots once it has stopped");
				}
				if (current?.latestSnapshotId === snapshot.id) {
					if (NEEDS_NEWEST.includes(current.state)) {
						throw new KantelError("conflict", "A stopped sandbox's newest snapshot is what it resumes from");
					}
					await moveNewestBack(current, snapshot);
				}
			} while (!(await forgetUnnamed(snapshot)));
			await releaseRef(snapshot);
			if (snapshot.kind === "saved") {
				await emit("snapshot.deleted", snapshot.accountId, {
					snapshotId: snapshot.id,
					data: { name: snapshot.name, actor: actorOf(principal) },
				});
			}
			return undefined;
		},

		fetchHostSnapshot: async (principal, { params, body }) => {
			const host = await hostFor(principal, params.hostId);
			if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
			if (backend.fetchDisk === undefined) {
				throw new KantelError("not_supported", "This deployment's hosts don't fetch disks from each other");
			}
			const snapshot = await store.snapshots.get(body.snapshotId);
			const ref = snapshot?.ref;
			const objectId = ref === undefined ? undefined : refId(ref);
			if (
				snapshot === undefined ||
				snapshot.kind !== "saved" ||
				snapshot.state !== "ready" ||
				ref === undefined ||
				objectId === undefined
			) {
				throw notFound("saved snapshot");
			}
			// Not before its host has reported it: there is nowhere to fetch it from.
			const held = (await diskHolders.holdersOf("snapshot", objectId)).get("disk") ?? [];
			if (!held.some((holder) => holder.ref === ref && holder.state === "held" && holder.hostId !== host.id)) {
				throw new KantelError("conflict", "No other host in the host's pool holds that snapshot where it can fetch it");
			}
			await sendSnapshotFetch(host.id, ref);
			return undefined;
		},
	};

	return {
		handlers,
		snapshotFrom,
		requireMicrovmSnapshot,
		checkAutoUpgradeFrom,
		readyRef,
		poolOfSnapshot,
		poolOfTaken,
		withSnapshotTimes,
	};
}
