/**
 * The hosts as the service knows them: their records kept in step with what the backend says of them (`ensureHosts`),
 * which of them and of their pools a sandbox may go on, which a caller may use or be told of, and which can be reached.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError, type PlacementReason, placementError } from "@kantel/contracts";
import { type Acting, accountById, type Principal, requireScope } from "./auth.ts";
import { type BackendCapabilities, type BackendHost, hostNotConnected, type SandboxBackend } from "./backend.ts";
import { defaultPoolOf, type PoolChoice, type PoolRecords, pooled, poolOwnerOf } from "./pools.ts";
import { NOT_DELETED } from "./sandbox-records.ts";
import {
	type ComputeStore,
	type ListedSandbox,
	OPERATOR_POOLS,
	type StoredHost,
	type StoredJoinToken,
	type StoredPool,
	type StoredSandbox,
} from "./store.ts";
import type { TemplateChanges } from "./template-changes.ts";
import { notFound } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type Sandbox = computeSchema.Sandbox;
type SandboxType = computeSchema.SandboxType;

/**
 * How stale what a host record has of its heartbeats (`lastSeenAt`, `capacity`, whose disk is what is free, and
 * `diskUsage`) may get before it is written again: they move all the time, and `ensureHosts` answers them fresh from the
 * backend anyway.
 */
export const HOST_SEEN_PRECISION_MS = 60_000;

/** Why a host that `refusesNewVms` takes no microVM, after what names it. */
const UNCONFINED =
	"is shared and hasn't said that it confines each VM's process, which this deployment asks of a shared host before " +
	"it takes a new microVM. Its operator can update kantel-host there, or see why with kantel-host doctor";

/** "a" or "an" before a sandbox type: an isolate, a microvm. */
function article(type: string): string {
	return /^[aeiou]/i.test(type) ? "an" : "a";
}

/** How long an update asked for is shown as under way before it's taken not to have happened: 10 minutes. */
const HOST_UPDATE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Whether the update asked of a host is still under way: the host isn't on it yet, hasn't said since that one failed,
 * and has had less than `HOST_UPDATE_WINDOW_MS`.
 */
export function isUpdating(
	{ version, updating, updateFailed }: Pick<StoredHost, "version" | "updating" | "updateFailed">,
	at: number,
): boolean {
	return (
		updating !== undefined &&
		updating.version !== version &&
		(updateFailed === undefined || updateFailed.at < updating.requestedAt) &&
		at - updating.requestedAt < HOST_UPDATE_WINDOW_MS
	);
}

/** The version a host should run, as its backend says, whether it's behind it, and how its last update failed. */
function hostVersions(host: BackendHost): Pick<StoredHost, "latestVersion" | "updateAvailable" | "updateFailed"> {
	return {
		...(host.updateFailed === undefined ? {} : { updateFailed: { ...host.updateFailed } }),
		...(host.latestVersion === undefined ? {} : { latestVersion: host.latestVersion }),
		...(host.updateAvailable === true ? { updateAvailable: true } : {}),
	};
}

/** What a host says of its CPU, runtimes and VMs now, for its record: nothing where it says nothing. */
function saidOf(host: BackendHost): Pick<StoredHost, "cpuFingerprint" | "runtimeFingerprints" | "vmsConfined"> {
	return {
		...(host.cpuFingerprint === undefined ? {} : { cpuFingerprint: host.cpuFingerprint }),
		...(host.runtimeFingerprints === undefined ? {} : { runtimeFingerprints: [...host.runtimeFingerprints] }),
		...(host.vmsConfined === undefined ? {} : { vmsConfined: host.vmsConfined }),
	};
}

/** Whether a host record needs writing: it changed but for its heartbeats', or they are `HOST_SEEN_PRECISION_MS` stale. */
function hostChanged(known: StoredHost, next: StoredHost): boolean {
	const { lastSeenAt: knownSeen, capacity: _knownCapacity, diskUsage: _knownDisk, ...knownRest } = known;
	const { lastSeenAt: nextSeen, capacity: _nextCapacity, diskUsage: _nextDisk, ...nextRest } = next;
	if (JSON.stringify(knownRest) !== JSON.stringify(nextRest)) return true;
	if (nextSeen === undefined || knownSeen === nextSeen) return false;
	return knownSeen === undefined || Math.abs(nextSeen - knownSeen) >= HOST_SEEN_PRECISION_MS;
}

/** Whether fields that template reconciliation depends on changed (ignoring `lastSeenAt`, `capacity`, `diskUsage`). */
function hostTemplateChanged(known: StoredHost, next: StoredHost): boolean {
	return (
		known.state !== next.state ||
		known.poolId !== next.poolId ||
		known.accountId !== next.accountId ||
		known.os !== next.os ||
		known.arch !== next.arch ||
		known.kvm !== next.kvm ||
		known.version !== next.version ||
		known.vmsConfined !== next.vmsConfined ||
		JSON.stringify(known.tiers) !== JSON.stringify(next.tiers) ||
		JSON.stringify(known.cpuFingerprint) !== JSON.stringify(next.cpuFingerprint) ||
		JSON.stringify(known.runtimeFingerprints) !== JSON.stringify(next.runtimeFingerprints)
	);
}

export interface HostRegistryOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly pools: Pick<PoolRecords, "poolsOf">;
	/** Told as hosts change: templates' snapshots are reconciled against them. */
	readonly templates: Pick<TemplateChanges, "markDirty">;
	/** Whether someone may use the deployment's shared hosts (`ComputeServiceOptions.sharedHosts`); absent, everyone may. */
	readonly sharedHosts?: (userId: string) => Promise<boolean>;
	/** `KANTEL_ACCOUNT_HOSTS`. Off, a call for an account's own hosts is `not_supported`. */
	readonly accountHosts?: boolean;
	/** `KANTEL_REQUIRE_CONFINED_VMS` (`ComputeServiceOptions.requireConfinedVms`): see `refusesNewVms`. */
	readonly requireConfinedVms?: boolean;
}

export interface HostRegistry {
	/** Every host as it is now, oldest first, its record brought up to date. */
	ensureHosts(read?: Promise<BackendCapabilities>): Promise<StoredHost[]>;
	moveHost(host: StoredHost, into: StoredPool): Promise<StoredHost>;
	refusesNewVms(host: StoredHost): boolean;
	requireHosts(
		hosts: readonly StoredHost[],
		accountId: string,
		type: SandboxType,
		labels: { readonly [key: string]: string },
		affine: boolean | readonly string[],
		shared: boolean,
		pin?: string,
		pool?: PoolChoice,
	): string[];
	requireHostsOrNone(
		hosts: readonly StoredHost[],
		accountId: string,
		type: SandboxType,
		labels: { readonly [key: string]: string },
		affine: boolean | readonly string[],
		shared: boolean,
		refuse?: boolean,
		pool?: PoolChoice,
	): string[];
	placementPool(
		accountId: string,
		ref: string | undefined,
		hosts: readonly StoredHost[],
		shared: boolean,
	): Promise<PoolChoice>;
	hostsAskedFor(
		principal: Principal,
		accountId: string,
		asked: Pick<computeSchema.CreateSandboxBody, "host" | "pool" | "hostLabels">,
		hosts: readonly StoredHost[],
		shared: boolean,
	): Promise<(type: SandboxType) => string[]>;
	/** The hosts an account's template may be built on (`TemplateServiceOptions.buildHosts`). */
	buildHosts(accountId: string, userId: string): Promise<readonly { readonly id: string; readonly poolId?: string }[]>;
	poolOfSandbox(sandbox: StoredSandbox): Promise<PoolChoice | undefined>;
	poolChoiceOf(poolId: string): Promise<PoolChoice>;
	livePool(poolId: string | undefined): Promise<string | undefined>;
	poolName(poolId: string | undefined): Promise<string>;
	keptPool(
		pool: PoolChoice | undefined,
		instead: string,
	): { readonly id: string; readonly name: string; readonly instead: string } | undefined;
	mayShare(principal: Principal): Promise<boolean>;
	requireAccountHosts(): void;
	/** A host, for a super-admin. */
	hostFor(principal: Principal, hostId: string): Promise<StoredHost>;
	accountHostFor(
		principal: Principal,
		hostId: string,
		scope: "account:read" | "account:admin",
	): Promise<{ host: StoredHost; acting: Acting }>;
	mayKnowHost(principal: Principal, host: StoredHost, accountId: string): boolean;
	pinnableHost(
		principal: Principal,
		accountId: string,
		hosts: readonly StoredHost[],
		ref: string,
		how?: { readonly revoked?: boolean },
	): StoredHost;
	hostOfView(
		sandbox: ListedSandbox,
		principal: Principal,
		hosts?: Map<string, Promise<StoredHost | undefined>>,
	): Promise<Pick<Sandbox, "hostId" | "hostName">>;
	hostReachableOf(
		sandbox: ListedSandbox,
		reach?: Map<string, Promise<boolean | undefined>>,
	): Promise<Pick<Sandbox, "hostReachable">>;
	/** Whether a host is connected now, or is back within moments of its connection dropping. */
	hostBack(hostId: string): Promise<boolean>;
	requireHostReachable(sandbox: StoredSandbox): Promise<void>;
	connectedHosts(): Promise<Set<string>>;
	hostMemoryOf(hostId: string): { memory?: computeSchema.HostMemory };
	hostMeshOf(hostId: string): { mesh?: computeSchema.HostMesh };
	/** Each host's mesh address, as the last `ensureHosts` read it, for those in a pool with sync on. */
	readonly hostMeshAddress: ReadonlyMap<string, string>;
}

export function createHostRegistry(options: HostRegistryOptions): HostRegistry {
	const { store, backend, now, pools, templates } = options;
	const { keepGoing } = options.work;

	// Hosts: the backend's, refreshed whenever they are needed (hosts join, connect and drop off at any time). The
	// super-admin's name, labels, drain and revocation are kept; what the host is and whether it's connected follow it.
	// Answers every host record as it is now, oldest first. The records are read in one statement, beside the backend's
	// hosts (or the caller's read of them), and one is written only when it changed (`hostChanged`): what moves on every
	// heartbeat is written once it is `HOST_SEEN_PRECISION_MS` stale, and the answer has it fresh.
	let hostsReady: Promise<StoredHost[]> | undefined;
	// The pools as the latest read of the hosts read them, beside the hosts (`placementPool`'s, saving a read a create).
	let poolsRead: readonly StoredPool[] = [];
	// Each host's memory as the backend last said, answered with it (`hostView`) but never stored: it moves on every
	// heartbeat.
	const hostMemory = new Map<string, computeSchema.HostMemory>();
	// Each host's mesh address as the backend last said, for `disk.locate`'s answers; not stored either.
	const hostMeshAddress = new Map<string, string>();
	// Each host's mesh health as the backend last said, kept as its memory is: it moves on every heartbeat too.
	const hostMesh = new Map<string, computeSchema.HostMesh>();
	const ensureHosts = (read?: Promise<BackendCapabilities>): Promise<StoredHost[]> => {
		hostsReady ??= (async () => {
			const [capabilities, records, allPools] = await Promise.all([
				read ?? backend.capabilities(),
				store.hosts.list(),
				store.pools.list(),
			]);
			const byId = new Map(records.map((record) => [record.id, record]));
			const writes: Promise<void>[] = [];
			let templateInputsChanged = false;
			hostMemory.clear();
			poolsRead = allPools;
			hostMeshAddress.clear();
			// Mesh addresses are up only in pools with sync on: a host in another is no holder to fetch from (taken below).
			const syncing = new Set(allPools.filter((pool) => pool.sync === true).map((pool) => pool.id));
			hostMesh.clear();
			// Each owner's pools, read in the one statement above; an owner with none gets its default made.
			const ownerPools = new Map<string, Promise<StoredPool[]>>();
			const grouped = new Map<string, StoredPool[]>();
			for (const pool of allPools) grouped.set(pool.owner, [...(grouped.get(pool.owner) ?? []), pool]);
			for (const [owner, owned] of grouped) ownerPools.set(owner, Promise.resolve(owned));
			/**
			 * The pool a host is in: `wanted` where it is one of the owner's pools, else the owner's default. So a host is in
			 * a pool that exists whatever raced: one from before pools, one joined with a token whose pool was deleted
			 * meanwhile, and one in a pool deleted as it was moved or joined there all go to the default. None where the
			 * owner's pools can't be made (an account closing, whose hosts are being revoked).
			 */
			const poolFor = async (owner: string, wanted: string | undefined): Promise<string | undefined> => {
				let read = ownerPools.get(owner);
				if (read === undefined) {
					// An account gone or closing gets none made: its hosts are being revoked.
					read = (async () => {
						if (owner !== OPERATOR_POOLS) {
							const account = await store.accounts.get(owner);
							if (account === undefined || account.closedAt !== undefined) return [];
						}
						return pools.poolsOf(owner).catch(() => []);
					})();
					ownerPools.set(owner, read);
				}
				const known = await read;
				if (wanted === undefined) return defaultPoolOf(known)?.id;
				if (known.some((pool) => pool.id === wanted)) return wanted;
				// Not in the pools read: made since (a move into it read after them) unless it has gone.
				const since = await store.pools.get(wanted);
				if (since !== undefined && since.owner === owner) return wanted;
				return defaultPoolOf(known)?.id ?? wanted;
			};
			for (const host of capabilities.hosts) {
				if (host.memory !== undefined) hostMemory.set(host.id, host.memory);
				if (host.mesh !== undefined) hostMesh.set(host.id, host.mesh);
				const known = byId.get(host.id);
				const reachable = host.connected !== false;
				// A host enrolled into an account stays that account's: the registry says so, or the enrolment it spent does
				// (looked up once, when the host is first seen). Once private, never shared again.
				const enrolment =
					known === undefined && (host.accountId === undefined || host.poolId === undefined)
						? await enrolmentOf(host.id)
						: undefined;
				const accountId = known?.accountId ?? host.accountId ?? enrolment?.accountId;
				// Its pool: the one it is in; else, first seen, the one its join token named; else (one from before pools, or
				// a pool that has gone) its owner's default (`poolFor`). A revoked host's is left.
				const poolId =
					known?.state === "revoked"
						? known.poolId
						: await poolFor(accountId ?? OPERATOR_POOLS, known?.poolId ?? host.poolId ?? enrolment?.poolId);
				// Applied to the record as it is when written, not only as read above: a revocation or drain that lands
				// meanwhile (another request, another gateway) is kept.
				const refresh = (current: StoredHost): StoredHost => {
					const held = current.state === "revoked" || current.state === "draining";
					const owner = current.accountId ?? accountId;
					// The version to run, and how an update failed, are the backend's now.
					const {
						latestVersion: _latest,
						updateAvailable: _available,
						updateFailed: _failed,
						updating,
						diskUsage: keptDisk,
						cpuFingerprint: _cpu,
						runtimeFingerprints: _runtimes,
						vmsConfined: _confined,
						drainedAt: keptDrainedAt,
						...rest
					} = current;
					const nextState = held ? current.state : reachable ? "online" : "unreachable";
					const drainedAt = nextState === "draining" ? (keptDrainedAt ?? host.drainedAt) : undefined;
					const pending = isUpdating({ version: host.version, updating, updateFailed: host.updateFailed }, now());
					return {
						...rest,
						...(owner === undefined ? {} : { accountId: owner }),
						// A move written meanwhile (another gateway) stands.
						...pooled(current.poolId === known?.poolId ? poolId : current.poolId),
						state: nextState,
						...(drainedAt === undefined ? {} : { drainedAt }),
						...hostVersions(host),
						...(pending && updating !== undefined ? { updating } : {}),
						version: host.version,
						os: host.os,
						arch: host.arch,
						tiers: [...host.tiers],
						kvm: host.kvm,
						nestedVirtualisation: host.nestedVirtualisation,
						...saidOf(host),
						capacity: { ...host.capacity },
						// What its disk holds: the latest measure it sent, else the one kept.
						...(host.diskUsage === undefined
							? keptDisk === undefined
								? {}
								: { diskUsage: keptDisk }
							: { diskUsage: { ...host.diskUsage } }),
						lastSeenAt: host.lastSeenAt ?? (reachable ? now() : current.lastSeenAt),
					};
				};
				const kept = (written: StoredHost | undefined) => {
					if (written !== undefined) byId.set(host.id, written);
				};
				if (known !== undefined) {
					const next = refresh(known);
					byId.set(host.id, next);
					if (hostChanged(known, next)) {
						if (hostTemplateChanged(known, next)) templateInputsChanged = true;
						writes.push(store.hosts.update(host.id, refresh).then(kept));
					}
					continue;
				}
				templateInputsChanged = true;
				const joined: StoredHost = {
					id: host.id,
					name: host.name,
					state: reachable ? "online" : "unreachable",
					version: host.version,
					...hostVersions(host),
					os: host.os,
					arch: host.arch,
					tiers: [...host.tiers],
					kvm: host.kvm,
					nestedVirtualisation: host.nestedVirtualisation,
					...saidOf(host),
					capacity: { ...host.capacity },
					...(host.diskUsage === undefined ? {} : { diskUsage: { ...host.diskUsage } }),
					allocated: { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 },
					labels: { ...host.labels },
					...(accountId === undefined ? {} : { accountId }),
					...(poolId === undefined ? {} : { poolId }),
					joinedAt: now(),
					lastSeenAt: now(),
				};
				byId.set(host.id, joined);
				// Another gateway saw it first: refresh what that one wrote.
				writes.push(
					store.hosts
						.insert(joined)
						.then(async (inserted) => (inserted ? undefined : kept(await store.hosts.update(host.id, refresh)))),
				);
			}
			// A host the backend no longer has (account hosts switched off, say) can't take sandboxes: it is unreachable,
			// so placement passes it over, its record (owner, revocation, sandboxes) kept for when the backend has it again.
			const advertised = new Set(capabilities.hosts.map((host) => host.id));
			for (const record of records) {
				// One that isn't here now goes into a pool that exists too.
				const poolId =
					advertised.has(record.id) || record.state === "revoked"
						? record.poolId
						: await poolFor(poolOwnerOf(record), record.poolId);
				if (poolId !== undefined && poolId !== record.poolId) {
					templateInputsChanged = true;
					byId.set(record.id, { ...(byId.get(record.id) ?? record), poolId });
					writes.push(
						store.hosts
							.update(record.id, (current) => (current.poolId === record.poolId ? { ...current, poolId } : undefined))
							.then(() => undefined),
					);
				}
				if (advertised.has(record.id) || record.state !== "online") continue;
				templateInputsChanged = true;
				byId.set(record.id, { ...(byId.get(record.id) ?? record), state: "unreachable" });
				writes.push(
					store.hosts
						.update(record.id, (current) =>
							current.state === "online" ? { ...current, state: "unreachable" } : undefined,
						)
						.then(() => undefined),
				);
			}
			await Promise.all(writes);
			if (templateInputsChanged) templates.markDirty();
			const answer = [...byId.values()];
			for (const host of capabilities.hosts) {
				const record = byId.get(host.id);
				if (record === undefined || record.state === "revoked") continue;
				// Its mesh address, given in the registry's pool: only while that is the pool here too (a move the registry
				// hasn't taken yet has an address in the pool it left) and it has sync on.
				if (host.meshAddress !== undefined && host.poolId === record.poolId && syncing.has(record.poolId ?? "")) {
					hostMeshAddress.set(host.id, host.meshAddress);
				}
				// The registry keeps each host's pool too, for what runs on the hosts (the mesh): told where it differs.
				if (record.poolId !== undefined && host.poolId !== record.poolId) {
					tellPool(record.id, record.poolId, host.poolId !== undefined);
				}
			}
			return answer;
		})().finally(() => {
			hostsReady = undefined;
		});
		return hostsReady;
	};

	/** The join token a host spent, where this store minted it: the account and pool it joined the host to. */
	async function enrolmentOf(hostId: string): Promise<StoredJoinToken | undefined> {
		const [token] = await store.joinTokens.list({ hostId });
		return token;
	}

	// The hosts whose registry is being told their pool (`tellPool`), and the pool told to each that keeps none.
	const telling = new Set<string>();
	const toldUnkept = new Map<string, string>();

	/**
	 * Tells the backend's registry the pool a host is in, in the background, one call at a time per host. A registry that
	 * keeps a pool (`kept`) and has another is told whenever it is read so, from any gateway, so it is put right after a
	 * move whose call to it failed; one that keeps none (a routed backend's other side) is told once per pool from this
	 * gateway, not on every read.
	 */
	function tellPool(hostId: string, poolId: string, kept: boolean): void {
		const updateHost = backend.updateHost?.bind(backend);
		if (updateHost === undefined || telling.has(hostId) || (!kept && toldUnkept.get(hostId) === poolId)) return;
		telling.add(hostId);
		keepGoing(
			updateHost(hostId, { poolId })
				.then(() => {
					if (!kept) toldUnkept.set(hostId, poolId);
				})
				.finally(() => telling.delete(hostId)),
			"host-pool",
		);
	}

	/**
	 * Whether a host holds a sandbox. Its backend's scheduler says first where it can (`hostHolds`: a placement, one
	 * being made included, which a drained host takes no more of). Then the records here: a create, fork or upgrade that
	 * doesn't name the host yet (starting, or `error` from a call never answered, which the host may still have made),
	 * found by where its backend placed it, as `strandOn` finds them; and one whose record names the host, in any state
	 * but `deleted`. Read in that order, so one that comes to name it between the reads is found by the last.
	 */
	async function holdsSandboxes(hostId: string): Promise<boolean> {
		if ((await backend.hostHolds?.(hostId)) === true) return true;
		if (backend.placedOn !== undefined) {
			const unnamed = (
				await Promise.all([store.sandboxes.list({ state: "starting" }), store.sandboxes.list({ state: "error" })])
			)
				.flat()
				.filter((sandbox) => sandbox.hostId === undefined);
			for (const sandbox of unnamed) {
				if ((await backend.placedOn(sandbox.id)) === hostId) return true;
			}
		}
		// Only the states it asks about, so a host's deleted sandboxes (a runner pool's host has thousands) aren't read.
		const named = await store.sandboxes.list({ hostId }, { state: NOT_DELETED });
		return named.some((sandbox) => NOT_DELETED.includes(sandbox.state));
	}

	/**
	 * Moves a drained host with no sandboxes to another of its owner's pools: one conditional write, made only while the
	 * host is still draining and in the pool it was read in, so a host undrained or moved meanwhile isn't moved. A draining
	 * host takes no new sandbox (here or in the registry, whose scheduler refuses one too), so none can land after the
	 * check. Then the registry is told, which a later read tells again should that fail (`tellPool`). It stays draining:
	 * whoever moved it undrains it.
	 */
	async function moveHost(host: StoredHost, into: StoredPool): Promise<StoredHost> {
		if (into.id === host.poolId) return host;
		if (host.state !== "draining") {
			throw new KantelError(
				"conflict",
				"Drain the host before moving it to another pool, and move it once it has no sandboxes",
			);
		}
		if (await holdsSandboxes(host.id)) {
			throw new KantelError("conflict", "The host still has sandboxes: move it once they are deleted");
		}
		const from = host.poolId;
		const drain = host.drainEpoch;
		let refused: string | undefined;
		const moved = await store.hosts.update(host.id, (current) => {
			refused =
				current.state === "revoked"
					? "The host is revoked"
					: current.state !== "draining" || current.drainEpoch !== drain
						? "The host was undrained meanwhile: drain it again to move it"
						: current.poolId !== from
							? "The host was moved meanwhile"
							: undefined;
			return refused === undefined ? { ...current, poolId: into.id, poolSince: now() } : undefined;
		});
		if (refused !== undefined) throw new KantelError("conflict", refused);
		if (moved === undefined) throw new KantelError("not_found", "No such host");
		templates.markDirty();
		await backend.updateHost?.(host.id, { poolId: into.id }).catch(() => undefined);
		return moved;
	}

	/**
	 * Whether the deployment puts no new microVM on `host`: with `requireConfinedVms`, a host several accounts share that
	 * doesn't say its VMs are confined, one that says nothing (from before it could) included. What has its disk there
	 * still starts, resumes and forks there, so turning it on strands nothing. An account's own host is its own to trust.
	 */
	const refusesNewVms = (host: StoredHost): boolean =>
		options.requireConfinedVms === true &&
		host.accountId === undefined &&
		host.vmsConfined !== true &&
		host.tiers.includes("microvm");

	/**
	 * The hosts of `hosts` (`ensureHosts`'s answer) an account's sandbox of `type` may go on: online, running the type
	 * and carrying every label; `unavailable` when none does. An account with hosts of its own (account hosts) that
	 * qualify uses only those; otherwise the deployment's shared hosts. Another account's hosts never qualify.
	 *
	 * `affine`: for a machine or snapshot that already has a disk somewhere (start, resume, recover, fork, a create from
	 * a snapshot), every qualifying host the account may use, its own and shared alike, draining ones too (a drain stops
	 * new sandboxes, not what a host already holds). The backend boots it where its disk is, only if that host is in the
	 * list; preferring the account's hosts there would leave a disk on a shared host with nowhere eligible to boot.
	 * Where it may also go on a host that would first be sent a copy (a move, a create from a saved snapshot), the hosts
	 * that have it: any other is new to it, so must be one that takes new VMs (`refusesNewVms`).
	 *
	 * `shared`: whether the caller may use the shared hosts at all (`ComputeServiceOptions.sharedHosts`); without, only
	 * the account's own.
	 *
	 * `pin`: the one host it was asked to go on (`CreateSandboxBody.host`), whether or not the account has hosts of its
	 * own; `host_unavailable` when that host can't take it now.
	 *
	 * `pool`: the pools it may go in (`PoolChoice`), before its labels choose among their hosts; absent, any.
	 */
	function requireHosts(
		hosts: readonly StoredHost[],
		accountId: string,
		type: SandboxType,
		labels: { readonly [key: string]: string },
		affine: boolean | readonly string[],
		shared: boolean,
		pin?: string,
		pool?: PoolChoice,
	): string[] {
		if (pin !== undefined) {
			const pinned = hosts.find((host) => host.id === pin);
			const eligible =
				pinned === undefined ? [] : requireHostsOrNone([pinned], accountId, type, labels, affine, shared, false, pool);
			if (eligible.length === 0) {
				if (type === "microvm" && affine !== true && pinned?.state === "online" && refusesNewVms(pinned)) {
					throw placementError("unavailable", "host_unavailable", `The host ${pinned.name} ${UNCONFINED}`);
				}
				throw placementError(
					"unavailable",
					"host_unavailable",
					`The host ${pinned?.name ?? pin} can't run ${article(type)} ${type} sandbox now: it is offline, draining, doesn't run ${type} sandboxes or lacks the host labels asked for`,
				);
			}
			return eligible;
		}
		return requireHostsOrNone(hosts, accountId, type, labels, affine, shared, true, pool);
	}

	/** `requireHosts` without a pin: the eligible hosts, or with `refuse` an `unavailable` error when there are none. */
	function requireHostsOrNone(
		hosts: readonly StoredHost[],
		accountId: string,
		type: SandboxType,
		labels: { readonly [key: string]: string },
		affine: boolean | readonly string[],
		shared: boolean,
		refuse = false,
		pool?: PoolChoice,
	): string[] {
		// The hosts it may use, narrowed a check at a time, so a refusal says which check left none: its pool first.
		const up = hosts
			.filter((host) => host.accountId === accountId || (shared && host.accountId === undefined))
			.filter(
				(host) =>
					pool === undefined || (host.accountId === undefined ? host.poolId === pool.shared : host.poolId === pool.own),
			)
			.filter((host) => host.state === "online" || (affine !== false && host.state === "draining"));
		const typed = up.filter((host) => host.tiers.includes(type));
		const qualifying = typed.filter((host) =>
			Object.entries(labels).every(([key, value]) => host.labels[key] === value),
		);
		const own = qualifying.filter((host) => host.accountId === accountId);
		const holds = (host: StoredHost) => (typeof affine === "boolean" ? affine : affine.includes(host.id));
		const common = qualifying.filter(
			(host) => host.accountId === undefined && (type !== "microvm" || holds(host) || !refusesNewVms(host)),
		);
		const eligible = (affine !== false ? [...own, ...common] : own.length > 0 ? own : common).map((host) => host.id);
		if (eligible.length === 0 && refuse) {
			if (qualifying.length > 0) {
				throw placementError(
					"unavailable",
					affine === false ? "no_host_for_type" : "host_unavailable",
					`Every host that could run it ${UNCONFINED}`,
				);
			}
			// Bound to its disk or snapshot, it can go only on that one host, whatever else the fleet has: that host is the
			// reason, as it is when the boot finds it gone with other hosts up.
			const reason: PlacementReason =
				affine !== false
					? "host_unavailable"
					: up.length === 0
						? "no_host"
						: typed.length === 0
							? "no_host_for_type"
							: "no_host_with_labels";
			const what = `${article(type)} ${type} sandbox${reason === "no_host_with_labels" ? " with those host labels" : ""}`;
			throw placementError(
				"unavailable",
				reason,
				pool?.name !== undefined
					? `No host in pool ${pool.name} can run ${what} now`
					: shared
						? `No host can run ${what} now`
						: `No host of this account's own can run ${what} now. Add one with kantel hosts add, or under Hosts in the console`,
			);
		}
		return eligible;
	}

	/**
	 * The pools a new sandbox may go in. Named (`CreateSandboxBody.pool`), one of the account's pools, else (where the
	 * caller may use shared hosts) one of the deployment's: that pool only. Not named, the account's default pool for its
	 * own hosts (where it has any) and the deployment's default for the shared ones, so it goes as before pools: on its
	 * own hosts where one qualifies, else a shared one.
	 */
	async function placementPool(
		accountId: string,
		ref: string | undefined,
		hosts: readonly StoredHost[],
		shared: boolean,
	): Promise<PoolChoice> {
		// An owner's pools as the hosts' read had them, else read (and its default made) now.
		const poolsOf = async (owner: string) => {
			const read = poolsRead.filter((pool) => pool.owner === owner);
			return read.length > 0 ? read : pools.poolsOf(owner);
		};
		const named = (list: readonly StoredPool[], name: string) =>
			list.find((pool) => pool.id === name) ?? list.find((pool) => pool.name === name);
		if (ref !== undefined) {
			// The account's pools as the hosts' read had them, else read again (one made since): none made by naming one.
			const mine =
				named(
					poolsRead.filter((pool) => pool.owner === accountId),
					ref,
				) ?? named(await store.pools.list({ owner: accountId }), ref);
			if (mine !== undefined) return { own: mine.id, name: mine.name };
			if (shared) {
				const theirs =
					named(await poolsOf(OPERATOR_POOLS), ref) ?? named(await store.pools.list({ owner: OPERATOR_POOLS }), ref);
				if (theirs !== undefined) return { shared: theirs.id, name: theirs.name };
			}
			throw new KantelError("not_found", `No pool named ${ref}`);
		}
		const hasOwn = hosts.some((host) => host.accountId === accountId && host.state !== "revoked");
		const [own, common] = await Promise.all([
			hasOwn ? poolsOf(accountId).then(defaultPoolOf) : undefined,
			shared ? poolsOf(OPERATOR_POOLS).then(defaultPoolOf) : undefined,
		]);
		return { ...(own === undefined ? {} : { own: own.id }), ...(common === undefined ? {} : { shared: common.id }) };
	}

	/**
	 * The hosts a new sandbox naming a host, pool or labels may go on, for each type: what `getSandboxShapes` says may be
	 * asked of them, and what one of type `auto` is made by. Pinned to a host and naming no pool, it goes wherever that is.
	 */
	async function hostsAskedFor(
		principal: Principal,
		accountId: string,
		asked: Pick<computeSchema.CreateSandboxBody, "host" | "pool" | "hostLabels">,
		hosts: readonly StoredHost[],
		shared: boolean,
	): Promise<(type: SandboxType) => string[]> {
		const pinned = asked.host === undefined ? undefined : pinnableHost(principal, accountId, hosts, asked.host);
		const pool =
			pinned !== undefined && asked.pool === undefined
				? undefined
				: await placementPool(accountId, asked.pool, hosts, shared);
		const among = pinned === undefined ? hosts : [pinned];
		return (type) => requireHostsOrNone(among, accountId, type, asked.hostLabels ?? {}, false, shared, false, pool);
	}

	/**
	 * The pools a sandbox placed before may be placed in again: its own (`poolId`) only; any, for one from before pools;
	 * none, where its pool has gone (it isn't placed elsewhere).
	 */
	async function poolOfSandbox(sandbox: StoredSandbox): Promise<PoolChoice | undefined> {
		return sandbox.poolId === undefined ? undefined : poolChoiceOf(sandbox.poolId);
	}

	/** The pool `poolId` as a placement's choice: that pool only; none, where it has gone. */
	async function poolChoiceOf(poolId: string): Promise<PoolChoice> {
		const pool = await store.pools.get(poolId);
		if (pool === undefined) return { name: poolId };
		return pool.owner === OPERATOR_POOLS ? { shared: pool.id, name: pool.name } : { own: pool.id, name: pool.name };
	}

	/**
	 * `poolId` where that pool is still there (as the hosts' read had the pools, else read now), else undefined: data
	 * whose pool was deleted under it (a delete racing its create) is taken to have none, so it isn't left unusable.
	 */
	async function livePool(poolId: string | undefined): Promise<string | undefined> {
		if (poolId === undefined) return undefined;
		if (poolsRead.some((pool) => pool.id === poolId)) return poolId;
		return (await store.pools.get(poolId)) === undefined ? undefined : poolId;
	}

	/** A pool's name for a message, or its ID where it has gone; "no pool" for none. */
	async function poolName(poolId: string | undefined): Promise<string> {
		if (poolId === undefined) return "no pool";
		return (await store.pools.get(poolId))?.name ?? poolId;
	}

	/** The pool a sandbox is kept to (a `PoolChoice`), as `poolOfSnapshot` takes it: none for one kept to none. */
	function keptPool(pool: PoolChoice | undefined, instead: string) {
		const id = pool?.own ?? pool?.shared;
		return id === undefined || pool?.name === undefined ? undefined : { id, name: pool.name, instead };
	}

	/**
	 * Whether `principal` may use the deployment's shared hosts (`ComputeServiceOptions.sharedHosts`). A super-admin
	 * always may.
	 */
	async function mayShare(principal: Principal): Promise<boolean> {
		if (options.sharedHosts === undefined || principal.superAdmin) return true;
		return options.sharedHosts(principal.userId);
	}

	/**
	 * Whether `principal` may be told that `host` exists, and which of an account's sandboxes run on it: a super-admin any
	 * host, anyone else only a host of the account the sandbox is in (account hosts).
	 */
	const mayKnowHost = (principal: Principal, host: StoredHost, accountId: string): boolean =>
		principal.superAdmin || (host.accountId !== undefined && host.accountId === accountId);

	/**
	 * The host `ref` (an ID or a name) names, for a sandbox of `accountId` to be pinned to (or, with `revoked`, for its
	 * sandboxes to be listed by): one of the account's own hosts, or for a super-admin a shared one. Another account's host, and for anyone else a shared host, is `not_found`,
	 * as `accountHostFor` answers, so a host's existence isn't given away.
	 */
	function pinnableHost(
		principal: Principal,
		accountId: string,
		hosts: readonly StoredHost[],
		ref: string,
		{ revoked = false }: { readonly revoked?: boolean } = {},
	): StoredHost {
		const known = hosts.filter(
			(host) =>
				(revoked || host.state !== "revoked") &&
				(host.accountId === undefined ? principal.superAdmin : host.accountId === accountId),
		);
		const byId = known.find((host) => host.id === ref);
		if (byId !== undefined) return byId;
		const named = known.filter((host) => host.name === ref);
		if (named.length > 1) throw new KantelError("invalid", `${named.length} hosts are named ${ref}: give its ID`);
		const [host] = named;
		if (host === undefined) throw notFound("host");
		return host;
	}

	/**
	 * The host a sandbox is on, as `principal` may be told it (`mayKnowHost`): its ID and name, or nothing. `hosts` keeps
	 * the host records read for one answer, so a page of sandboxes on a few hosts reads each once.
	 */
	async function hostOfView(
		sandbox: ListedSandbox,
		principal: Principal,
		hosts: Map<string, Promise<StoredHost | undefined>> = new Map(),
	): Promise<Pick<Sandbox, "hostId" | "hostName">> {
		const id = sandbox.hostId;
		if (id === undefined) return {};
		let read = hosts.get(id);
		if (read === undefined) {
			read = store.hosts.get(id);
			hosts.set(id, read);
		}
		const host = await read;
		// A super-admin is shown the ID of a host it has no record of, as before hosts were recorded.
		if (host === undefined) return principal.superAdmin ? { hostId: id } : {};
		return mayKnowHost(principal, host, sandbox.accountId) ? { hostId: id, hostName: host.name } : {};
	}

	/**
	 * Whether the host a sandbox is placed on is connected now (`Sandbox.hostReachable`), told to anyone who sees the
	 * sandbox, whether or not they may know which host it is; absent until it's placed. A host the backend has no word on
	 * (the stub's) is. `reach` keeps the answers for one response, so a page of sandboxes asks once per host.
	 */
	async function hostReachableOf(
		sandbox: ListedSandbox,
		reach: Map<string, Promise<boolean | undefined>> = new Map(),
	): Promise<Pick<Sandbox, "hostReachable">> {
		const id = sandbox.hostId;
		if (id === undefined) return {};
		if (backend.hostConnected === undefined) return { hostReachable: true };
		let read = reach.get(id);
		if (read === undefined) {
			// One that can't be read says nothing: it's left as reachable rather than failing the answer.
			read = backend.hostConnected(id).catch(() => undefined);
			reach.set(id, read);
		}
		return { hostReachable: (await read) ?? true };
	}

	/** Whether a host is connected now, or is back within moments of its connection dropping (`hostReached`). */
	const hostBack = async (hostId: string): Promise<boolean> =>
		(await backend.hostReached?.(hostId).catch(() => undefined)) ?? false;

	/**
	 * Whether a call that needs the sandbox's machine can reach it: refused while its host isn't connected, once a host
	 * that has only just gone has had its moment to come back.
	 */
	async function requireHostReachable(sandbox: StoredSandbox): Promise<void> {
		if ((await hostReachableOf(sandbox)).hostReachable !== false) return;
		if (sandbox.hostId === undefined || !(await hostBack(sandbox.hostId))) throw hostNotConnected();
	}

	/** A host's memory, as it last reported it, when it is connected. */
	function hostMemoryOf(hostId: string): { memory?: computeSchema.HostMemory } {
		const memory = hostMemory.get(hostId);
		return memory === undefined ? {} : { memory: { ...memory } };
	}

	/** How a host reaches its mesh peers, as it last reported it, when it is connected and has a mesh. */
	function hostMeshOf(hostId: string): { mesh?: computeSchema.HostMesh } {
		const mesh = hostMesh.get(hostId);
		return mesh === undefined
			? {}
			: { mesh: { address: mesh.address, peers: mesh.peers.map((peer) => ({ ...peer })) } };
	}

	/** The backend's connected hosts now: the stub's always are. */
	async function connectedHosts(): Promise<Set<string>> {
		const { hosts } = await backend.capabilities();
		return new Set(hosts.filter((host) => host.connected !== false).map((host) => host.id));
	}

	async function hostFor(principal: Principal, hostId: string): Promise<StoredHost> {
		requireScope(principal, "hosts:admin");
		const host = (await ensureHosts()).find((known) => known.id === hostId);
		if (host === undefined) throw notFound("host");
		return host;
	}

	const requireAccountHosts = () => {
		if (options.accountHosts !== true) {
			throw new KantelError("not_supported", "Account hosts are off on this deployment (KANTEL_ACCOUNT_HOSTS)");
		}
	};

	/**
	 * One of an account's own hosts, for a caller in that account with `scope`. A host of an account the caller isn't
	 * in, and a shared host, are `not_found`, so a host's existence isn't given away.
	 */
	async function accountHostFor(
		principal: Principal,
		hostId: string,
		scope: "account:read" | "account:admin",
	): Promise<{ host: StoredHost; acting: Acting }> {
		requireAccountHosts();
		const host = (await ensureHosts()).find((known) => known.id === hostId);
		if (host?.accountId === undefined) throw notFound("host");
		const acting = await accountById(store, principal, host.accountId).catch(() => {
			throw notFound("host");
		});
		requireScope(principal, scope, acting.role);
		return { host, acting };
	}

	async function buildHosts(
		accountId: string,
		userId: string,
	): Promise<readonly { readonly id: string; readonly poolId?: string }[]> {
		const shared = options.sharedHosts === undefined || (await options.sharedHosts(userId));
		const known = await ensureHosts();
		try {
			return requireHosts(known, accountId, "microvm", {}, false, shared).map((id) => ({
				id,
				...pooled(known.find((host) => host.id === id)?.poolId),
			}));
		} catch {
			return [];
		}
	}

	return {
		ensureHosts,
		moveHost,
		refusesNewVms,
		requireHosts,
		requireHostsOrNone,
		placementPool,
		hostsAskedFor,
		buildHosts,
		poolOfSandbox,
		poolChoiceOf,
		livePool,
		poolName,
		keptPool,
		mayShare,
		requireAccountHosts,
		hostFor,
		accountHostFor,
		mayKnowHost,
		pinnableHost,
		hostOfView,
		hostReachableOf,
		hostBack,
		requireHostReachable,
		connectedHosts,
		hostMemoryOf,
		hostMeshOf,
		hostMeshAddress,
	};
}
