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
	/**
	 * One account's hosts (and shared hosts with `includeShared`), reconciled without blocking on or writing unrelated
	 * accounts' hosts, and reading only the pools of the owners in scope.
	 */
	ensureAccountHosts(
		accountId: string,
		options?: { readonly includeShared?: boolean; readonly read?: Promise<BackendCapabilities> },
	): Promise<StoredHost[]>;
	/** One host by ID, reconciled on its own without reading or writing other hosts. */
	ensureHost(hostId: string): Promise<StoredHost | undefined>;
	hostMemoryOf(hostId: string): { memory?: computeSchema.HostMemory };
	hostMeshOf(hostId: string): { mesh?: computeSchema.HostMesh };
	/** Each host's mesh address, as the last `ensureHosts` read it, for those in a pool with sync on. */
	readonly hostMeshAddress: ReadonlyMap<string, string>;
	/** The pools as the last `ensureHosts` read them. */
	poolsRead(): readonly StoredPool[];
}

type RefreshScope =
	| { readonly kind: "all" }
	| {
			readonly kind: "account";
			readonly accountId: string;
			readonly includeShared: boolean;
			readonly owners: readonly string[];
	  }
	| {
			readonly kind: "host";
			readonly owners: readonly string[];
			readonly enrolments: ReadonlyMap<string, StoredJoinToken>;
	  };

const matchesAccountScope = (
	accountId: string | undefined,
	scope: Extract<RefreshScope, { readonly kind: "account" }>,
): boolean => accountId === scope.accountId || (scope.includeShared && accountId === undefined);

export function createHostRefresh(options: HostRefreshOptions): HostRefresh {
	const { store, backend, now, pools, templates } = options;
	const { keepGoing } = options.work;

	// Hosts: the backend's, refreshed whenever they are needed (hosts join, connect and drop off at any time). The
	// super-admin's name, labels, drain and revocation are kept; what the host is and whether it's connected follow it.
	// Answers every host record as it is now, oldest first. The records are read in one statement, beside the backend's
	// hosts (or the caller's read of them), and one is written only when it changed (`hostChanged`): what moves on every
	// heartbeat is written once it is `HOST_SEEN_PRECISION_MS` stale, and the answer has it fresh.
	let hostsReady: Promise<StoredHost[]> | undefined;
	const accountHostsReady = new Map<string, Promise<StoredHost[]>>();
	const hostReady = new Map<string, Promise<StoredHost | undefined>>();
	// The pools as the latest read of the hosts read them, keyed by owner (`placementPool`'s, saving a read a create).
	const poolsReadByOwner = new Map<string, StoredPool[]>();
	// Each host's memory as the backend last said, answered with it (`hostView`) but never stored: it moves on every
	// heartbeat.
	const hostMemory = new Map<string, computeSchema.HostMemory>();
	// Each host's mesh address as the backend last said, for `disk.locate`'s answers; not stored either.
	const hostMeshAddress = new Map<string, string>();
	// Each host's mesh health as the backend last said, kept as its memory is: it moves on every heartbeat too.
	const hostMesh = new Map<string, computeSchema.HostMesh>();
	// Per-host freshness and publication serialisation across overlapping refresh scopes (`ensureHosts`,
	// `ensureAccountHosts`, `ensureHost`): disjoint hosts run independently, while overlapping scopes never let an
	// older backend observation overwrite a newer one in the store or caches.
	let nextObservationSeq = 0;
	let publishTick = 0;
	const hostPublishedSeq = new Map<string, number>();
	const hostPublishedTick = new Map<string, number>();
	const hostPublishedRecord = new Map<string, StoredHost>();
	const hostLocks = new Map<string, Promise<void>>();

	function withHostLock<T>(hostId: string, work: () => Promise<T>): Promise<T> {
		const previous = hostLocks.get(hostId) ?? Promise.resolve();
		const run = previous.then(work, work);
		const tail = run.then(
			() => undefined,
			() => undefined,
		);
		hostLocks.set(hostId, tail);
		void tail.then(() => {
			if (hostLocks.get(hostId) === tail) hostLocks.delete(hostId);
		});
		return run;
	}

	/** Batched join-token lookup for all unseen host IDs in one store read (oldest token per host). */
	async function enrolmentsOf(unseenIds: readonly string[]): Promise<Map<string, StoredJoinToken>> {
		const enrolments = new Map<string, StoredJoinToken>();
		if (unseenIds.length === 0) return enrolments;
		const tokens = await store.joinTokens.list(undefined, { hostId: [...new Set(unseenIds)] });
		for (const token of tokens) {
			if (token.hostId !== undefined && !enrolments.has(token.hostId)) enrolments.set(token.hostId, token);
		}
		return enrolments;
	}

	/**
	 * Resolves every `(owner, wanted)` pool needed for one refresh pass in batched reads rather than serial per-host
	 * awaits: missing owner accounts in one `accounts.list`, default pools in parallel `pools.poolsOf`, and missing
	 * `wanted` pools in one `pools.list`.
	 */
	async function resolvePools(
		listedPools: readonly StoredPool[],
		needs: readonly { readonly owner: string; readonly wanted: string | undefined }[],
	): Promise<{
		readonly poolFor: (owner: string, wanted: string | undefined) => string | undefined;
		readonly ownerPools: Map<string, StoredPool[]>;
	}> {
		const ownerPools = new Map<string, StoredPool[]>();
		for (const pool of listedPools) {
			const owned = ownerPools.get(pool.owner);
			if (owned === undefined) ownerPools.set(pool.owner, [pool]);
			else owned.push(pool);
		}
		const missingOwners = [...new Set(needs.map((need) => need.owner).filter((owner) => !ownerPools.has(owner)))];
		if (missingOwners.length > 0) {
			const missingAccounts = missingOwners.filter((owner) => owner !== OPERATOR_POOLS);
			const openAccounts = new Set<string>();
			if (missingAccounts.length > 0) {
				for (const account of await store.accounts.list(undefined, { id: missingAccounts })) {
					if (account.closedAt === undefined) openAccounts.add(account.id);
				}
			}
			const toEnsure = missingOwners.filter((owner) => owner === OPERATOR_POOLS || openAccounts.has(owner));
			const ensured = await Promise.all(
				toEnsure.map(async (owner) => [owner, await pools.poolsOf(owner).catch(() => [])] as const),
			);
			for (const owner of missingOwners) ownerPools.set(owner, []);
			for (const [owner, owned] of ensured) ownerPools.set(owner, owned);
		}
		const missingWanted = [
			...new Set(
				needs.flatMap(({ owner, wanted }) =>
					wanted !== undefined && !(ownerPools.get(owner)?.some((pool) => pool.id === wanted) ?? false) ? [wanted] : [],
				),
			),
		];
		const sinceById = new Map<string, StoredPool>();
		if (missingWanted.length === 1) {
			const since = await store.pools.get(missingWanted[0]!);
			if (since !== undefined) sinceById.set(since.id, since);
		} else if (missingWanted.length > 1) {
			for (const pool of await store.pools.list(undefined, { id: missingWanted })) {
				sinceById.set(pool.id, pool);
			}
		}
		const poolFor = (owner: string, wanted: string | undefined): string | undefined => {
			const known = ownerPools.get(owner) ?? [];
			if (wanted === undefined) return defaultPoolOf(known)?.id;
			if (known.some((pool) => pool.id === wanted)) return wanted;
			const since = sinceById.get(wanted);
			if (since !== undefined && since.owner === owner) return wanted;
			return defaultPoolOf(known)?.id ?? wanted;
		};
		return { poolFor, ownerPools };
	}

	async function reconcile(
		capabilities: BackendCapabilities,
		records: readonly StoredHost[],
		listedPools: readonly StoredPool[],
		scope: RefreshScope,
		observationSeq: number,
		tickAtStart: number,
	): Promise<StoredHost[]> {
		const allById = new Map(records.map((record) => [record.id, record]));
		const candidateHosts =
			scope.kind !== "account"
				? capabilities.hosts
				: capabilities.hosts.filter((host) => {
						const known = allById.get(host.id);
						if (known !== undefined) return matchesAccountScope(known.accountId, scope);
						return host.accountId === undefined || matchesAccountScope(host.accountId, scope);
					});
		const unseenIds = candidateHosts.filter((host) => !allById.has(host.id)).map((host) => host.id);
		const enrolments = scope.kind === "host" ? scope.enrolments : await enrolmentsOf(unseenIds);

		const scopedHosts: {
			readonly host: BackendHost;
			readonly known: StoredHost | undefined;
			readonly enrolment: StoredJoinToken | undefined;
			readonly accountId: string | undefined;
		}[] = [];
		for (const host of candidateHosts) {
			const known = allById.get(host.id);
			const enrolment = known === undefined ? enrolments.get(host.id) : undefined;
			const accountId = known?.accountId ?? host.accountId ?? enrolment?.accountId;
			if (scope.kind === "account" && !matchesAccountScope(accountId, scope)) continue;
			scopedHosts.push({ host, known, enrolment, accountId });
		}

		const scopedRecords =
			scope.kind !== "account" ? records : records.filter((record) => matchesAccountScope(record.accountId, scope));
		const advertised = new Set(capabilities.hosts.map((host) => host.id));

		const poolNeeds: { readonly owner: string; readonly wanted: string | undefined }[] = [];
		for (const { host, known, enrolment, accountId } of scopedHosts) {
			if (known?.state !== "revoked") {
				poolNeeds.push({
					owner: accountId ?? OPERATOR_POOLS,
					wanted: known?.poolId ?? host.poolId ?? enrolment?.poolId,
				});
			}
		}
		for (const record of scopedRecords) {
			if (!advertised.has(record.id) && record.state !== "revoked") {
				poolNeeds.push({ owner: poolOwnerOf(record), wanted: record.poolId });
			}
		}
		const { poolFor, ownerPools } = await resolvePools(listedPools, poolNeeds);

		const byId = new Map(scopedRecords.map((record) => [record.id, record]));
		const writes: Promise<void>[] = [];
		// Waited for together at the end, other reads awaited meanwhile: one that fails before that is no failure nobody
		// handles, which ends a gateway's process.
		const write = (written: Promise<void>): void => {
			written.catch(() => undefined);
			writes.push(written);
		};
		let templateInputsChanged = false;
		if (scope.kind === "all") {
			poolsReadByOwner.clear();
			for (const [owner, owned] of ownerPools) poolsReadByOwner.set(owner, owned);
		} else {
			for (const owner of scope.owners) poolsReadByOwner.set(owner, ownerPools.get(owner) ?? []);
		}
		// Mesh addresses are up only in pools with sync on: a host in another is no holder to fetch from (taken below).
		const syncing = new Set<string>();
		for (const owned of ownerPools.values()) {
			for (const pool of owned) if (pool.sync === true) syncing.add(pool.id);
		}

		for (const { host, known, enrolment, accountId } of scopedHosts) {
			const reachable = host.connected !== false;
			// Its pool: the one it is in; else, first seen, the one its join token named; else (one from before pools, or
			// a pool that has gone) its owner's default (`poolFor`). A revoked host's is left.
			const poolId =
				known?.state === "revoked"
					? known.poolId
					: poolFor(accountId ?? OPERATOR_POOLS, known?.poolId ?? host.poolId ?? enrolment?.poolId);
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

			write(
				withHostLock(host.id, async () => {
					if ((hostPublishedSeq.get(host.id) ?? 0) > observationSeq) {
						const fresher = hostPublishedRecord.get(host.id);
						if (fresher !== undefined) byId.set(host.id, fresher);
						return;
					}
					const overlapped = (hostPublishedTick.get(host.id) ?? 0) > tickAtStart;
					let published: StoredHost;
					if (known !== undefined) {
						const next = refresh(known);
						published = next;
						if (hostChanged(known, next)) {
							if (hostTemplateChanged(known, next)) templateInputsChanged = true;
							const written = await store.hosts.update(host.id, refresh, overlapped ? undefined : known);
							if (written !== undefined) published = written;
						} else if (overlapped) {
							const written = await store.hosts.update(host.id, (current) => {
								const updated = refresh(current);
								if (!hostChanged(current, updated)) return undefined;
								if (hostTemplateChanged(current, updated)) templateInputsChanged = true;
								return updated;
							});
							if (written !== undefined) published = written;
						}
					} else {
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
						published = joined;
						// Another gateway saw it first: refresh what that one wrote.
						const inserted = await store.hosts.insert(joined);
						if (!inserted) {
							const written = await store.hosts.update(host.id, refresh);
							if (written !== undefined) published = written;
						}
					}
					byId.set(host.id, published);
					hostPublishedSeq.set(host.id, observationSeq);
					hostPublishedTick.set(host.id, ++publishTick);
					hostPublishedRecord.set(host.id, published);
					if (host.memory !== undefined) hostMemory.set(host.id, host.memory);
					else hostMemory.delete(host.id);
					if (host.mesh !== undefined) hostMesh.set(host.id, host.mesh);
					else hostMesh.delete(host.id);
					if (published.state === "revoked") {
						hostMeshAddress.delete(host.id);
					} else {
						// Its mesh address, given in the registry's pool: only while that is the pool here too (a move the
						// registry hasn't taken yet has an address in the pool it left) and it has sync on.
						if (
							host.meshAddress !== undefined &&
							host.poolId === published.poolId &&
							syncing.has(published.poolId ?? "")
						) {
							hostMeshAddress.set(host.id, host.meshAddress);
						} else {
							hostMeshAddress.delete(host.id);
						}
						// The registry keeps each host's pool too, for what runs on the hosts (the mesh): told where it differs.
						if (published.poolId !== undefined && host.poolId !== published.poolId) {
							tellPool(published.id, published.poolId, host.poolId !== undefined);
						}
					}
				}),
			);
		}
		// A host the backend no longer has (account hosts switched off, say) can't take sandboxes: it is unreachable,
		// so placement passes it over, its record (owner, revocation, sandboxes) kept for when the backend has it again.
		for (const record of scopedRecords) {
			if (advertised.has(record.id)) continue;
			// One that isn't here now goes into a pool that exists too.
			const poolId = record.state === "revoked" ? record.poolId : poolFor(poolOwnerOf(record), record.poolId);
			write(
				withHostLock(record.id, async () => {
					if ((hostPublishedSeq.get(record.id) ?? 0) > observationSeq) {
						const fresher = hostPublishedRecord.get(record.id);
						if (fresher !== undefined) byId.set(record.id, fresher);
						return;
					}
					const overlapped = (hostPublishedTick.get(record.id) ?? 0) > tickAtStart;
					let published = byId.get(record.id) ?? record;
					if (poolId !== undefined && poolId !== record.poolId) {
						templateInputsChanged = true;
						published = { ...published, poolId };
						const written = await store.hosts.update(
							record.id,
							(current) => (current.poolId === record.poolId ? { ...current, poolId } : undefined),
							overlapped ? undefined : record,
						);
						if (written !== undefined) published = written;
					}
					if (record.state === "online" || overlapped) {
						const written = await store.hosts.update(
							record.id,
							(current) => {
								if (current.state !== "online") return undefined;
								templateInputsChanged = true;
								return { ...current, state: "unreachable" };
							},
							overlapped ? undefined : record,
						);
						if (written !== undefined) published = written;
						else if (record.state === "online") {
							templateInputsChanged = true;
							published = { ...published, state: "unreachable" };
						}
					}
					byId.set(record.id, published);
					hostPublishedSeq.set(record.id, observationSeq);
					hostPublishedTick.set(record.id, ++publishTick);
					hostPublishedRecord.set(record.id, published);
					hostMemory.delete(record.id);
					hostMesh.delete(record.id);
					hostMeshAddress.delete(record.id);
				}),
			);
		}
		if (scope.kind === "all") {
			// Drop transient caches for hosts no longer advertised, without clobbering any host already refreshed by a newer pass.
			for (const id of new Set([...hostMemory.keys(), ...hostMesh.keys(), ...hostMeshAddress.keys()])) {
				if (advertised.has(id)) continue;
				write(
					withHostLock(id, async () => {
						if ((hostPublishedSeq.get(id) ?? 0) > observationSeq) return;
						hostMemory.delete(id);
						hostMesh.delete(id);
						hostMeshAddress.delete(id);
					}),
				);
			}
		}
		await Promise.all(writes);
		if (templateInputsChanged) templates.markDirty();
		return [...byId.values()];
	}

	const ensureHosts = (read?: Promise<BackendCapabilities>): Promise<StoredHost[]> => {
		hostsReady ??= (async () => {
			const observationSeq = ++nextObservationSeq;
			const tickAtStart = publishTick;
			const [capabilities, records, allPools] = await Promise.all([
				read ?? backend.capabilities(),
				store.hosts.list(),
				store.pools.list(),
			]);
			return reconcile(capabilities, records, allPools, { kind: "all" }, observationSeq, tickAtStart);
		})().finally(() => {
			hostsReady = undefined;
		});
		return hostsReady;
	};

	const ensureAccountHosts = (
		accountId: string,
		{
			includeShared = false,
			read,
		}: { readonly includeShared?: boolean; readonly read?: Promise<BackendCapabilities> } = {},
	): Promise<StoredHost[]> => {
		const key = `${accountId}:${includeShared ? "1" : "0"}`;
		let pending = accountHostsReady.get(key);
		if (pending === undefined) {
			const owners = includeShared ? [accountId, OPERATOR_POOLS] : [accountId];
			pending = (async () => {
				const observationSeq = ++nextObservationSeq;
				const tickAtStart = publishTick;
				const [capabilities, records, ownedPools] = await Promise.all([
					read ?? backend.capabilities(),
					store.hosts.list(),
					owners.length === 1
						? store.pools.list({ owner: owners[0]! })
						: store.pools.list(undefined, { owner: owners }),
				]);
				return reconcile(
					capabilities,
					records,
					ownedPools,
					{ kind: "account", accountId, includeShared, owners },
					observationSeq,
					tickAtStart,
				);
			})().finally(() => {
				accountHostsReady.delete(key);
			});
			accountHostsReady.set(key, pending);
		}
		return pending;
	};

	const ensureHost = (hostId: string): Promise<StoredHost | undefined> => {
		let pending = hostReady.get(hostId);
		if (pending === undefined) {
			pending = (async () => {
				const observationSeq = ++nextObservationSeq;
				const tickAtStart = publishTick;
				const [capabilities, record] = await Promise.all([backend.capabilities(), store.hosts.get(hostId)]);
				const host = capabilities.hosts.find((known) => known.id === hostId);
				if (host === undefined && record === undefined) return undefined;
				const enrolments =
					record === undefined && host !== undefined
						? await enrolmentsOf([hostId])
						: new Map<string, StoredJoinToken>();
				const enrolment = enrolments.get(hostId);
				const accountId = record?.accountId ?? host?.accountId ?? enrolment?.accountId;
				const owner = accountId ?? OPERATOR_POOLS;
				const ownedPools = await store.pools.list({ owner });
				const singleCapabilities: BackendCapabilities = {
					...capabilities,
					hosts: host === undefined ? [] : [host],
				};
				const reconciled = await reconcile(
					singleCapabilities,
					record === undefined ? [] : [record],
					ownedPools,
					{ kind: "host", owners: [owner], enrolments },
					observationSeq,
					tickAtStart,
				);
				return reconciled.find((known) => known.id === hostId);
			})().finally(() => {
				hostReady.delete(hostId);
			});
			hostReady.set(hostId, pending);
		}
		return pending;
	};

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

	return {
		ensureHosts,
		ensureAccountHosts,
		ensureHost,
		hostMemoryOf,
		hostMeshOf,
		hostMeshAddress,
		poolsRead: () => [...poolsReadByOwner.values()].flat(),
	};
}
