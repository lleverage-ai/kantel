/**
 * Snapshots as callers have them: which they may see and use, the pool a sandbox made from one goes in, and the routes
 * that take, save, list, read and delete them. Their bytes are `snapshot-bytes.ts`'s, what becomes of them
 * `snapshot-outcomes.ts`'s to say, and how the API answers them `snapshot-views.ts`'s.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { AUTOMATIC_SNAPSHOT_TTL_MS, isKantelError, KantelError, placementError } from "@kantel/contracts";
import type { AccountFence } from "../accounts/account-fence.ts";
import { actingAccount, type Principal, requireScope, roleIn } from "../auth.ts";
import {
	hostNotConnected,
	isSnapshotNotHeld,
	type KeepSnapshotOptions,
	type SandboxBackend,
	type SnapshotMadeOn,
	type TakenSnapshot,
} from "../backend.ts";
import { diskSyncOf } from "../capabilities.ts";
import type { DiskHolders } from "../disks/disk-holders.ts";
import type { Events } from "../events.ts";
import { filesPage } from "../file-pages.ts";
import { decodeUtf8, fileTooLarge, type GuestCalls, MAX_FILE_BYTES } from "../guest-calls.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import { pooled } from "../hosts/pools.ts";
import type { Idempotency } from "../idempotency.ts";
import { recordedMachine, recordsMachine } from "../machine.ts";
import type { Makers } from "../makers.ts";
import { collectPage, encodeNewestCursor, parseNewestCursor } from "../paging.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { ComputeStore, SavedForName, StoredHost, StoredSandbox, StoredSnapshot } from "../store.ts";
import type { ComputeLimits } from "../usage/usage.ts";
import { bytesToBase64, homeFor, notFound, randomId, resolvePath, unique } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { SAVE_TAKING_MS, type SnapshotBytes } from "./snapshot-bytes.ts";
import {
	becomesNewest,
	leastMemory,
	maySpareNewest,
	newestMovesBack,
	olderThan,
	poolToMakeIn,
	replacedBy,
	sameTier,
} from "./snapshot-outcomes.ts";
import { hostRef, refHost, refId } from "./snapshot-refs.ts";
import { createSnapshotViews } from "./snapshot-views.ts";

/** What a snapshot was made on (`SnapshotMadeOn`), copied for another record: none where it says none. */
export function madeOnOf(made: SnapshotMadeOn): SnapshotMadeOn {
	return {
		...(made.cpu === undefined ? {} : { cpu: { ...made.cpu } }),
		...(made.runtime === undefined ? {} : { runtime: made.runtime }),
	};
}

/** What a saved snapshot's record says of its bytes. */
interface SavedBytes
	extends Pick<StoredSnapshot, "ref" | "hostId" | "sizeBytes" | "fullSizeBytes" | "base" | "takenAt"> {
	readonly ref: string;
	readonly memory: boolean;
	/** What its memory was made on, where its host said. */
	readonly made: SnapshotMadeOn;
	/** The machine of the sandbox when they were taken: a copied snapshot's own, where it records one. */
	readonly machine: ReturnType<typeof recordedMachine>;
}

/** Stores a snapshot's record with its bytes' ref, before its host is asked for them (`KeepSnapshotOptions.reserve`). */
type Reserve = NonNullable<KeepSnapshotOptions["reserve"]>;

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
	readonly fence: Pick<AccountFence, "accountClosed" | "holdSnapshot">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly once: Idempotency["once"];
	readonly sayingOfSnapshot: Events["sayingOfSnapshot"];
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
}

export function createSnapshots(options: SnapshotsOptions): Snapshots {
	const { store, backend, now, limits, diskHolders, once, sayingOfSnapshot, fileEntry } = options;
	const { settledOn } = options.work;
	const { mustGetSandbox, patchSandbox } = options.records;
	const { canSee, canSeeEach, requireRunning, sandboxFor, settledFor } = options.access;
	const { hostBack, hostFor, livePool, poolName, requireHostReachable } = options.hosts;
	const {
		admitSave,
		deleteUnnamed,
		holdsMemory,
		hostOfSnapshot,
		keptSize,
		publishSnapshotOf,
		releaseRef,
		savedBytesOver,
		sendSnapshotFetch,
		withdrawSave,
	} = options.snapshotBytes;
	const { accountClosed, holdSnapshot } = options.fence;
	const { actorOf } = options.makers;
	const { newView, oneView, pageView } = createSnapshotViews(options);

	/**
	 * The pool a sandbox made or forked from `snapshot` goes in (`poolToMakeIn`), the host holding it found among `hosts`.
	 * Refused, `host_unavailable`, where nothing is made from it there. `kept`: the pool it must go in, where there is one
	 * (the pool a create named, or the one an upgrading isolate is in): `name`, as the caller knows it, and `instead`, what
	 * to do where the snapshot's can't be told.
	 */
	async function poolOfSnapshot(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		kept?: { readonly id: string; readonly name: string; readonly instead: string },
	): Promise<string | undefined> {
		const holderId = await hostOfSnapshot(snapshot);
		const made = poolToMakeIn(
			{
				recorded: await livePool(snapshot.poolId),
				holderPool: holderId === undefined ? undefined : hosts.find((host) => host.id === holderId)?.poolId,
				namesHost: snapshot.ref !== undefined && refHost(snapshot.ref) !== undefined,
			},
			kept?.id,
		);
		if (!("refused" in made)) return made.pool;
		const unavailable = (message: string) => placementError("unavailable", "host_unavailable", message);
		if (made.refused === "its host moved") {
			throw unavailable(
				`The snapshot is in pool ${await poolName(made.pool)}, and the host holding it is in pool ${await poolName(made.holderPool)} now: nothing is made from it outside its pool`,
			);
		}
		throw unavailable(
			made.refused === "pool unknown"
				? `The snapshot's pool can't be told, so it can't be made in ${kept?.name}: ${kept?.instead}`
				: `The snapshot is in pool ${await poolName(made.pool)}, not ${kept?.name}: a sandbox made from it runs only in its pool`,
		);
	}

	/**
	 * `requireHostReachable` for what's on a snapshot's host (its files, a copy of its bytes): refused at once, without
	 * naming the host, rather than failing in the host call. A ref no host backend names (the stub's) always passes.
	 */
	async function requireSnapshotHostReachable(ref: string): Promise<void> {
		const hostId = refHost(ref);
		if (hostId === undefined) return;
		if ((await backend.hostConnected(hostId).catch(() => undefined)) !== false) return;
		if (!(await hostBack(hostId))) throw hostNotConnected();
	}

	/**
	 * Refuses bytes just taken of `read` (a running sandbox, as read before they were taken) when what they are of can't
	 * be told: the sandbox began or ended an upgrade meanwhile, so they may be the isolate's or the microVM's. The bytes go
	 * again (`taken`). A snapshot's `sandboxType` is then always what its bytes are of.
	 */
	async function requireSameTier(read: StoredSandbox, taken: Pick<StoredSnapshot, "ref" | "hostId">): Promise<void> {
		if (sameTier(read, await store.sandboxes.get(read.id))) return;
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
		if (byId?.accountId === accountId && !byId.retiring?.settling && (await canSeeSnapshot(principal, byId, role))) {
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
		// One being deleted is gone to every read.
		if (snapshot === undefined || snapshot.state === "deleting") throw notFound("snapshot");
		const role = await roleIn(store, principal, snapshot.accountId);
		if (role === undefined || !(await canSeeSnapshot(principal, snapshot, role))) throw notFound("snapshot");
		requireScope(principal, scope, role);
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
	 * Reads a snapshot's files with `read`, given its ref on the host it was taken on, else, with that away or gone, or
	 * failing for want of the host or of the snapshot, on each other in its pool that holds its disk, until one answers. A
	 * host's word on the path is the answer: every copy has the same files. Refused as `requireSnapshotHostReachable`
	 * refuses where none is there, and as the first failed where all did.
	 */
	async function readingFiles<T>(snapshot: StoredSnapshot, read: (ref: string) => Promise<T>): Promise<T> {
		const failures: unknown[] = [];
		for await (const ref of refsToRead(snapshot)) {
			try {
				return await read(ref);
			} catch (error) {
				if (!isSnapshotNotHeld(error) && !isKantelError(error, "unavailable")) throw error;
				failures.push(error);
			}
		}
		if (failures.length > 0) throw failures[0];
		const ref = readyRef(snapshot);
		await requireSnapshotHostReachable(ref);
		return read(ref);
	}

	/** The refs `readingFiles` tries, each found once the one before has failed. */
	async function* refsToRead(snapshot: StoredSnapshot): AsyncGenerator<string> {
		const ref = readyRef(snapshot);
		const taken = refHost(ref);
		if (taken === undefined || (await backend.hostConnected(taken).catch(() => undefined)) === true) yield ref;
		if (taken !== undefined) yield* copiesToRead(snapshot, taken);
	}

	/** A snapshot's refs on the connected hosts of its pool, but `taken`, that hold its disk as a copy of its very ref. */
	async function* copiesToRead({ ref, poolId }: StoredSnapshot, taken: string): AsyncGenerator<string> {
		if (ref === undefined) return;
		const disks = (await diskHolders.holdersOf("snapshot", refId(ref))).get("disk") ?? [];
		const held = disks.filter((disk) => disk.ref === ref && disk.state === "held" && disk.hostId !== taken);
		if (held.length === 0) return;
		const hosts = await store.hosts.list({}, { id: [taken, ...held.map(({ hostId }) => hostId)] });
		const pool = poolId ?? hosts.find(({ id }) => id === taken)?.poolId;
		for (const { id, state, poolId: inPool } of hosts) {
			if (id === taken || pool === undefined || inPool !== pool) continue;
			if (state !== "online" && state !== "draining") continue;
			if ((await backend.hostConnected(id).catch(() => undefined)) === true) yield `${id}/${refId(ref)}`;
		}
	}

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
	 * Moves a running sandbox's newest back from `from`, about to be deleted, to the first before it still there
	 * (`olderThan`; another delete, or expiry, may be at one), else none. A pointer another write moved meanwhile is left
	 * as it is.
	 */
	async function moveNewestBack(sandbox: StoredSandbox, from: StoredSnapshot): Promise<void> {
		const history = await store.snapshots.list({ sandboxId: sandbox.id, kind: "automatic" });
		const back = (to?: StoredSnapshot) => (latest: StoredSandbox) =>
			maySpareNewest(latest, from.id)
				? { ...latest, latestSnapshotId: to?.id, latestSnapshotAt: to?.createdAt }
				: undefined;
		for (const to of olderThan(from, sandbox, history)) {
			if ((await store.nameSnapshot(sandbox.id, to.id, back(to))) !== undefined) return;
		}
		await patchSandbox(sandbox.id, back());
	}

	/**
	 * A new snapshot's record while it has no bytes yet: `reserve` stores it, `creating`, before its host is asked for
	 * them, so the sweep finds them should this gateway go.
	 */
	function reservation(own: Omit<StoredSnapshot, "state" | "memory" | "createdAt">) {
		let stored: StoredSnapshot | undefined;
		const reserve: Reserve = async (at) => {
			const record: StoredSnapshot = {
				...own,
				...at,
				state: "creating",
				taking: true,
				memory: false,
				createdAt: now() + SAVE_TAKING_MS,
			};
			await store.snapshots.put(record);
			stored = record;
		};
		return {
			reserve,
			/** The record, where its backend had it stored. */
			stored: () => stored,
			/**
			 * Takes it back, its bytes with it, once its host is known to have `answered`. Where it may be making them still, the
			 * record stays for the sweep: a delete now could come first.
			 */
			async giveUp(error: unknown, answered: boolean): Promise<void> {
				if (stored === undefined) return;
				if (!answered && !(isKantelError(error) && error.code !== "unavailable")) return;
				await withdrawSave(own.id).catch(() => undefined);
			},
		};
	}

	/**
	 * A save's bytes from a snapshot there already: kept under a ref of the saved snapshot's own, or, by a host that
	 * doesn't, its source's, shared.
	 */
	async function copyForSave(
		source: StoredSnapshot,
		current: StoredSandbox,
		replacing: StoredSnapshot | undefined,
		reserve: Reserve,
	): Promise<SavedBytes> {
		const from = readyRef(source);
		await requireSnapshotHostReachable(from);
		const kept = await backend.keepSnapshot(from, { reserve });
		const same = {
			// Its source's own time: unknown for one saved before this was kept.
			takenAt: source.takenAt ?? (source.kind === "automatic" ? source.createdAt : undefined),
			machine: recordsMachine(source)
				? recordedMachine(source)
				: source.sandboxType === current.type
					? recordedMachine(current)
					: {},
		};
		if (kept === undefined) {
			// Sharing its source's bytes, it names them as its source does, and counts as it does.
			const { ref = from, hostId, sizeBytes, fullSizeBytes, base } = source;
			const memory = await holdsMemory(source);
			return { ...same, ref, hostId, sizeBytes, fullSizeBytes, base, memory, made: madeOnOf(source) };
		}
		return {
			...same,
			ref: kept.ref,
			hostId: kept.hostId,
			// Its new bytes are recorded (`admitSave`) whatever happens here: a size not worked out is its whole size.
			sizeBytes: await keptSize(kept, replacing).catch(() => kept.sizeBytes),
			// All its files take, shared ones included: what the host's limit counts it at.
			fullSizeBytes: kept.sizeBytes,
			base: kept.base ?? source.base,
			memory: kept.memory ?? (await holdsMemory(source)),
			made: madeOnOf(kept.runtime === undefined ? source : kept),
		};
	}

	/** A save's bytes from the sandbox as it is now: refused, `conflict`, where it has none to save. */
	async function takeForSave(
		current: StoredSandbox,
		withMemory: boolean,
		replacing: StoredSnapshot | undefined,
		reserve: Reserve,
	): Promise<SavedBytes> {
		// Stopped with no snapshot of that (it couldn't be saved): its host has its disk, to save now.
		const onDisk = current.hostId !== undefined && (current.state === "stopped" || current.state === "paused");
		if (current.state !== "running" && !onDisk) {
			throw new KantelError("conflict", "The sandbox has no state to save yet");
		}
		// Its host went while the save waited.
		await requireHostReachable(current);
		// At the host's limit already: nothing is taken.
		const full = await savedBytesOver(current.accountId, current.hostId, replacing);
		if (full !== undefined) throw full;
		const taken = await backend.takeSnapshot(current.id, { memory: withMemory, reserve });
		return {
			ref: taken.ref,
			hostId: taken.hostId,
			sizeBytes: await keptSize(taken, replacing).catch(() => taken.sizeBytes),
			fullSizeBytes: taken.sizeBytes,
			base: taken.base,
			memory: taken.memory === true,
			made: madeOnOf(taken),
			machine: recordedMachine(current),
		};
	}

	/**
	 * What a saved snapshot's record says as a caller's save or delete changes it: once it is let through, and once it
	 * goes, by whichever of the calls after it at once was first.
	 */
	const savedSays = (principal: Principal) =>
		sayingOfSnapshot((written, was) => {
			if (written.kind !== "saved" || written.state === was.state) return [];
			const data = { name: written.name, actor: actorOf(principal) };
			if (written.state === "ready") return [{ type: "snapshot.saved", data }];
			return written.state === "deleting" ? [{ type: "snapshot.deleted", data }] : [];
		});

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
				snapshot.state !== "deleting" &&
				// One still being taken or saved is no snapshot yet.
				snapshot.state !== "creating";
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
			return {
				items: await pageView(principal, acting, page.items, query.hosts === true),
				nextCursor: page.nextCursor,
			};
		},

		takeSnapshot: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "snapshots:write");
			return once(principal, "takeSnapshot", { params, body, idempotencyKey }, async () => {
				const current = await requireRunning(principal, sandbox);
				// When it was asked for, not answered: a stop's meanwhile is newer, however late this one's answer comes.
				const at = now();
				const own = {
					id: randomId("snap"),
					accountId: current.accountId,
					kind: "automatic",
					description: body.description,
					...(body.labels === undefined ? {} : { labels: body.labels }),
					sandboxId: current.id,
					sandboxType: current.type,
					trigger: "manual",
					createdBy: actorOf(principal),
				} satisfies Partial<StoredSnapshot>;
				const { reserve, stored, giveUp } = reservation(own);
				let taken: TakenSnapshot | undefined;
				let snapshot: StoredSnapshot;
				try {
					taken = await backend.takeSnapshot(current.id, { memory: body.memory === true, reserve });
					await requireSameTier(current, taken);
					const ready = {
						...own,
						state: "ready",
						memory: taken.memory === true,
						...recordedMachine(current),
						sizeBytes: taken.sizeBytes,
						createdAt: at,
						takenAt: at,
						expiresAt: at + AUTOMATIC_SNAPSHOT_TTL_MS,
						ref: taken.ref,
						...(taken.hostId === undefined ? {} : { hostId: taken.hostId }),
						...(taken.base === undefined ? {} : { base: taken.base }),
						...madeOnOf(taken),
						...pooled(await poolOfTaken(current, taken.ref)),
					} satisfies StoredSnapshot;
					snapshot = ready;
					// Named as it is stored: of a sandbox that runs, one found that its record doesn't name never will be, so a
					// delete on any gateway goes by that record alone (`deleteSnapshot`).
					await publishSnapshotOf(
						ready,
						(latest) =>
							becomesNewest(ready, current, latest)
								? { ...latest, latestSnapshotId: ready.id, latestSnapshotAt: ready.createdAt }
								: undefined,
						stored() !== undefined,
					);
				} catch (error) {
					await giveUp(error, taken !== undefined);
					throw error;
				}
				await holdSnapshot(snapshot).catch(async (error: unknown) => {
					await patchSandbox(current.id, (latest) =>
						latest.latestSnapshotId === snapshot.id
							? { ...latest, latestSnapshotId: undefined, latestSnapshotAt: undefined }
							: undefined,
					);
					throw error;
				});
				return newView(snapshot);
			});
		},

		saveSnapshot: async (principal, { body, idempotencyKey }) => {
			const { sandbox } = await sandboxFor(principal, body.sandboxId, "snapshots:write");
			// A retry would be `conflict` on its own name, or with `replace` save it again and delete the first.
			return once(principal, "saveSnapshot", { body, idempotencyKey }, async () => {
				// Its host away: refused before waiting behind what's queued on it (a stop waits minutes for the host).
				await requireHostReachable(sandbox);
				const current = await settledFor(principal, sandbox.id);
				const replaces = (saved: SavedForName) => replacedBy(body, saved, limits.savedSnapshots);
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
				if (body.snapshotId !== undefined && (source?.sandboxId !== current.id || source.retiring?.settling)) {
					throw notFound("snapshot of this sandbox");
				}
				// What its bytes are of: a copied snapshot's own (an upgraded sandbox's from before are an isolate's), else what
				// the sandbox is now.
				const type = source?.sandboxType ?? current.type;
				const minMemoryMb = leastMemory(body.minMemoryMb, type, existing);
				const own = {
					id: randomId("snap"),
					accountId: current.accountId,
					kind: "saved",
					name: body.name,
					description: body.description,
					...(body.labels === undefined ? {} : { labels: body.labels }),
					sandboxId: current.id,
					sandboxType: type,
					trigger: "save",
					...(minMemoryMb === undefined ? {} : { minMemoryMb }),
					createdBy: actorOf(principal),
				} satisfies Partial<StoredSnapshot>;
				const { reserve, stored, giveUp } = reservation(own);
				let bytes: SavedBytes | undefined;
				let snapshot: StoredSnapshot;
				try {
					bytes =
						source === undefined
							? await takeForSave(current, body.memory === true, existing, reserve)
							: await copyForSave(source, current, existing, reserve);
					const { ref, hostId, sizeBytes, fullSizeBytes, base, memory, takenAt, made, machine } = bytes;
					if (source === undefined)
						await requireSameTier(current, { ref, ...(hostId === undefined ? {} : { hostId }) });
					const savedAt = now();
					// Stored and counted before it's let through, so saves at once can't pass the limit together; refused, its
					// new bytes go again (a shared source's stay).
					snapshot = {
						...own,
						state: "ready",
						memory,
						...machine,
						sizeBytes,
						...(fullSizeBytes === undefined ? {} : { fullSizeBytes }),
						createdAt: savedAt,
						...(source === undefined ? { takenAt: savedAt } : takenAt === undefined ? {} : { takenAt }),
						ref,
						...(hostId === undefined ? {} : { hostId }),
						...(base === undefined ? {} : { base }),
						...made,
						// A copy's is its source's: the pool it was taken in.
						...pooled(source?.poolId ?? (await poolOfTaken(current, ref))),
					};
				} catch (error) {
					await giveUp(error, bytes !== undefined);
					throw error;
				}
				await admitSave(snapshot, {
					reserved: stored(),
					replacing: existing,
					closed: accountClosed,
					replaces,
					says: savedSays(principal),
				});
				return newView(snapshot);
			});
		},

		getSnapshot: async (principal, { params }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:read");
			return oneView(principal, snapshot);
		},

		listSnapshotFiles: async (principal, { params, query }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:read");
			const home = homeFor(snapshot.sandboxType);
			const path = resolvePath(query.path ?? home, home);
			// Its files are on its hosts: refused at once while they're away (its record and history are still answered).
			const { entries, nextCursor } = await readingFiles(snapshot, (ref) =>
				filesPage(query, (page) => backend.listSnapshotFiles(ref, path, page)),
			);
			return { path, items: entries.map(fileEntry), nextCursor };
		},

		readSnapshotFile: async (principal, { params, query }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:read");
			const path = resolvePath(query.path, homeFor(snapshot.sandboxType));
			const { bytes, size } = await readingFiles(snapshot, (ref) =>
				backend.readSnapshotFile(ref, path, MAX_FILE_BYTES),
			);
			if (size > MAX_FILE_BYTES) throw fileTooLarge(`${path} is larger than 1 MiB`);
			const encoding = query.encoding ?? "utf8";
			return {
				path,
				encoding,
				content: encoding === "base64" ? bytesToBase64(bytes) : decodeUtf8(bytes, path),
				size,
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
				if (current !== undefined && newestMovesBack(snapshot, current)) await moveNewestBack(current, snapshot);
			} while (!(await deleteUnnamed(snapshot, savedSays(principal))));
			return undefined;
		},

		fetchHostSnapshot: async (principal, { params, body }) => {
			const host = await hostFor(principal, params.hostId);
			if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
			diskSyncOf(backend);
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
			await sendSnapshotFetch(host.id, { ...snapshot, ref });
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
	};
}
