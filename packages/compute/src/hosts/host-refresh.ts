/**
 * The hosts' records kept in step with what the backend says of them (`ensureHosts`), and the registry told the pool each
 * is in. It keeps what the last read said that no record does: each host's memory and mesh, and the pools there were.
 */
import type { computeSchema } from "@kantel/api";
import type { BackendCapabilities, BackendHost, SandboxBackend } from "../backend.ts";
import { type ComputeStore, OPERATOR_POOLS, type StoredHost, type StoredJoinToken, type StoredPool } from "../store.ts";
import type { TemplateChanges } from "../templates/template-changes.ts";
import type { GatewayWork } from "../work.ts";
import { hostChanged, hostTemplateChanged, hostVersions, isUpdating, saidOf } from "./host-records.ts";
import { defaultPoolOf, type PoolRecords, pooled, poolOwnerOf } from "./pools.ts";

export interface HostRefreshOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly pools: Pick<PoolRecords, "poolsOf">;
	/** Told as hosts change: templates' snapshots are reconciled against them. */
	readonly templates: Pick<TemplateChanges, "markDirty">;
}

export interface HostRefresh {
	/** Every host as it is now, oldest first, its record brought up to date. */
	ensureHosts(read?: Promise<BackendCapabilities>): Promise<StoredHost[]>;
	hostMemoryOf(hostId: string): { memory?: computeSchema.HostMemory };
	hostMeshOf(hostId: string): { mesh?: computeSchema.HostMesh };
	/** Each host's mesh address, as the last `ensureHosts` read it, for those in a pool with sync on. */
	readonly hostMeshAddress: ReadonlyMap<string, string>;
	/** The pools as the last `ensureHosts` read them. */
	poolsRead(): readonly StoredPool[];
}

/**
 * The account a host is of; undefined for a shared one. One enrolled into an account stays that account's: the registry
 * says so, or the enrolment it spent does (looked up once, when the host is first seen). Once private, never shared again.
 */
const ownerOf = (
	host: BackendHost,
	known: StoredHost | undefined,
	enrolment: StoredJoinToken | undefined,
): string | undefined => known?.accountId ?? host.accountId ?? enrolment?.accountId;

export function createHostRefresh(options: HostRefreshOptions): HostRefresh {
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
			// Waited for together at the end, other reads awaited meanwhile: one that fails before that is no failure nobody
			// handles, which ends a gateway's process.
			const write = (written: Promise<void>): void => {
				written.catch(() => undefined);
				writes.push(written);
			};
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
			/** An owner's pools, its default made where it has none. */
			const poolsFor = (owner: string): Promise<StoredPool[]> => {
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
					// Waited for by whoever asks, perhaps once another read has failed, and then by nobody (`write`).
					read.catch(() => undefined);
					ownerPools.set(owner, read);
				}
				return read;
			};
			/**
			 * The pool a host is in: `wanted` where it is one of the owner's pools, else the owner's default. So a host is in
			 * a pool that exists whatever raced: one from before pools, one joined with a token whose pool was deleted
			 * meanwhile, and one in a pool deleted as it was moved or joined there all go to the default. None where the
			 * owner's pools can't be made (an account closing, whose hosts are being revoked).
			 */
			const poolFor = async (owner: string, wanted: string | undefined): Promise<string | undefined> => {
				const known = await poolsFor(owner);
				if (wanted === undefined) return defaultPoolOf(known)?.id;
				if (known.some((pool) => pool.id === wanted)) return wanted;
				// Not in the pools read: made since (a move into it read after them) unless it has gone.
				const since = await store.pools.get(wanted);
				if (since !== undefined && since.owner === owner) return wanted;
				return defaultPoolOf(known)?.id ?? wanted;
			};
			// What hosts seen for the first time spent to join, and the pools of owners with none, are read for all of them at
			// once: a fleet that joins together would hold up whoever reads the hosts, host by host.
			const enrolments = await enrolmentsOf(capabilities.hosts.flatMap(({ id }) => (byId.has(id) ? [] : [id])));
			for (const host of capabilities.hosts) {
				const known = byId.get(host.id);
				if (known?.state !== "revoked") void poolsFor(ownerOf(host, known, enrolments.get(host.id)) ?? OPERATOR_POOLS);
			}
			for (const host of capabilities.hosts) {
				if (host.memory !== undefined) hostMemory.set(host.id, host.memory);
				if (host.mesh !== undefined) hostMesh.set(host.id, host.mesh);
				const known = byId.get(host.id);
				const reachable = host.connected !== false;
				const enrolment = enrolments.get(host.id);
				const accountId = ownerOf(host, known, enrolment);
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
						write(store.hosts.update(host.id, refresh, known).then(kept));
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
					...(enrolment === undefined ? {} : { joinTokenId: enrolment.id }),
					joinedAt: now(),
					lastSeenAt: now(),
				};
				byId.set(host.id, joined);
				// Another gateway saw it first: refresh what that one wrote.
				write(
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
					write(
						store.hosts
							.update(
								record.id,
								(current) => (current.poolId === record.poolId ? { ...current, poolId } : undefined),
								record,
							)
							.then(() => undefined),
					);
				}
				if (advertised.has(record.id) || record.state !== "online") continue;
				templateInputsChanged = true;
				byId.set(record.id, { ...(byId.get(record.id) ?? record), state: "unreachable" });
				write(
					store.hosts
						.update(
							record.id,
							(current) => (current.state === "online" ? { ...current, state: "unreachable" } : undefined),
							record,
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

	/** The join token each host spent, where this store minted it: the account and pool it joined the host to. */
	async function enrolmentsOf(hostIds: readonly string[]): Promise<ReadonlyMap<string, StoredJoinToken>> {
		const spent = new Map<string, StoredJoinToken>();
		if (hostIds.length === 0) return spent;
		for (const token of await store.joinTokens.list(undefined, { hostId: hostIds })) {
			if (token.hostId !== undefined && !spent.has(token.hostId)) spent.set(token.hostId, token);
		}
		return spent;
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
		const joined = backend.joinedHosts;
		if (joined === undefined || telling.has(hostId) || (!kept && toldUnkept.get(hostId) === poolId)) return;
		telling.add(hostId);
		keepGoing(
			joined
				.update(hostId, { poolId })
				.then(() => {
					if (!kept) toldUnkept.set(hostId, poolId);
				})
				.finally(() => telling.delete(hostId)),
			"host-pool",
		);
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

	return { ensureHosts, hostMemoryOf, hostMeshOf, hostMeshAddress, poolsRead: () => poolsRead };
}
