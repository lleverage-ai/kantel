/**
 * Which pools a sandbox may be placed in: the one a create names or its account's default, and the one it is kept to
 * after. Only reads the store, but for an owner's default pool, made when it has none.
 */
import { KantelError } from "@kantel/contracts";
import { type ComputeStore, OPERATOR_POOLS, type StoredHost, type StoredPool, type StoredSandbox } from "../store.ts";
import type { HostRefresh } from "./host-refresh.ts";
import { defaultPoolOf, type PoolChoice, type PoolRecords } from "./pools.ts";

export interface PlacementPoolsOptions {
	readonly store: Pick<ComputeStore, "pools">;
	readonly pools: Pick<PoolRecords, "poolsOf">;
	readonly poolsRead: HostRefresh["poolsRead"];
}

export interface PlacementPools {
	placementPool(
		accountId: string,
		ref: string | undefined,
		hosts: readonly StoredHost[],
		shared: boolean,
	): Promise<PoolChoice>;
	poolOfSandbox(sandbox: StoredSandbox): Promise<PoolChoice | undefined>;
	poolChoiceOf(poolId: string): Promise<PoolChoice>;
	livePool(poolId: string | undefined): Promise<string | undefined>;
	poolName(poolId: string | undefined): Promise<string>;
	keptPool(
		pool: PoolChoice | undefined,
		instead: string,
	): { readonly id: string; readonly name: string; readonly instead: string } | undefined;
}

export function createPlacementPools(options: PlacementPoolsOptions): PlacementPools {
	const { store, pools, poolsRead } = options;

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
			const read = poolsRead().filter((pool) => pool.owner === owner);
			return read.length > 0 ? read : pools.poolsOf(owner);
		};
		const named = (list: readonly StoredPool[], name: string) =>
			list.find((pool) => pool.id === name) ?? list.find((pool) => pool.name === name);
		if (ref !== undefined) {
			// The account's pools as the hosts' read had them, else read again (one made since): none made by naming one.
			const mine =
				named(
					poolsRead().filter((pool) => pool.owner === accountId),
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
		if (poolsRead().some((pool) => pool.id === poolId)) return poolId;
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

	return { placementPool, poolOfSandbox, poolChoiceOf, livePool, poolName, keptPool };
}
