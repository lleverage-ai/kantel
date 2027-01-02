/**
 * Pools: an account's hosts, or the deployment's shared hosts, in sets, each host in exactly one (`StoredHost.poolId`).
 * A pool is the boundary the mesh, sync and data keep to (docs/design/disk-store.md, "Pools"). Every owner (an account,
 * or the deployment for its shared hosts) has a default pool, made the first time it needs one, named `default`: where
 * a host joins, and a sandbox goes, naming no pool. The pools' routes, and what the rest of the service asks of them.
 */

import type { accountHostRoutes, computeSchema, hostRoutes, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { actingAccount, type Principal, requireScope } from "../auth.ts";
import type { RunnerPool } from "../runners/github-runners.ts";
import { type ComputeStore, OPERATOR_POOLS, type StoredHost, type StoredPool, UniqueViolation } from "../store.ts";
import { randomId } from "../util.ts";

/** The name of the pool an owner starts with. */
export const DEFAULT_POOL_NAME = "default";

/** The ID of an owner's first default pool: one ID, so gateways making it at once make one pool. */
export const firstPoolId = (owner: string): string => `pool_${owner}`;

/** Whose pools a host is in: its account's, or the deployment's for a shared host. */
export const poolOwnerOf = (host: { readonly accountId?: string }): string => host.accountId ?? OPERATOR_POOLS;

/** Of an owner's pools, its default: the one made so latest, else the oldest. */
export function defaultPoolOf(pools: readonly StoredPool[]): StoredPool | undefined {
	let chosen: StoredPool | undefined;
	for (const pool of pools) {
		if (chosen === undefined || (pool.defaultAt ?? -1) > (chosen.defaultAt ?? -1)) chosen = pool;
	}
	return chosen;
}

type PoolRoutes = Pick<
	typeof hostRoutes & typeof accountHostRoutes,
	| "listPools"
	| "createPool"
	| "updatePool"
	| "deletePool"
	| "listAccountPools"
	| "createAccountPool"
	| "updateAccountPool"
	| "deleteAccountPool"
>;

/** The handlers of the pool routes. */
export type PoolHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, keyof PoolRoutes>;

export interface PoolServiceOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly pools: Pick<PoolRecords, "poolIn" | "poolsOf">;
	/** Every host as it is now (`host-registry.ts`), for how many each pool holds and what may be deleted. */
	readonly hosts: () => Promise<readonly StoredHost[]>;
	/**
	 * A call set a pool's sync, on or off, changed or not: its hosts are brought into its mesh or taken out
	 * (`BackendDiskSync.poolChanged`). A rejection is answered `unavailable`, the sync kept. Absent, nothing is told.
	 */
	readonly syncChanged?: (poolId: string, sync: boolean) => Promise<void>;
	/** An account's pools' GitHub runner kinds, where the deployment runs GitHub runners. */
	readonly runners?: PoolRunners;
	/** Refuses with `not_supported` while account hosts are off (`KANTEL_ACCOUNT_HOSTS`). */
	readonly requireAccountHosts: () => void;
	/** Does `work` once for the call's `Idempotency-Key` and request, answering a retry the first answer (`idempotency.ts`). */
	readonly once: <T>(
		principal: Principal,
		operation: string,
		input: { readonly params?: unknown; readonly body?: unknown; readonly idempotencyKey?: string },
		work: () => Promise<T>,
	) => Promise<T>;
}

/** A runner kind as a pool's `runners` are given it: `computeSchema.GithubRunnerKind`, read-only through and through. */
export type RunnerKindInput = Omit<RunnerPool, "poolId"> & { readonly integration: string };

/** The GitHub runner kinds in an account's pools (`StoredGithubRunners.pools`, each kind naming its pool). */
export interface PoolRunners {
	/** The kinds in each of an account's `pools`, by pool ID. */
	of(owner: string, pools: readonly StoredPool[]): Promise<ReadonlyMap<string, computeSchema.GithubRunnerKind[]>>;
	/** The labels of the live runner kinds in `pool`, whichever account's integrations they are (a deployment's pool's too). */
	in(pool: StoredPool): Promise<readonly string[]>;
	/** Makes `kinds` the account pool's own, for a caller who may administer its account. */
	set(principal: Principal, pool: StoredPool, kinds: readonly RunnerKindInput[]): Promise<void>;
}

export interface PoolRecords {
	/** An owner's pools, oldest first, its default made first if it has none. */
	poolsOf(owner: string): Promise<StoredPool[]>;
	/** An owner's pool by ID or name; `not_found` for any other. */
	poolIn(owner: string, ref: string): Promise<StoredPool>;
	/** An owner's default pool, made if it has none. */
	defaultPool(owner: string): Promise<StoredPool>;
}

/** The pools themselves, which the hosts are kept in: apart from their routes, which need the hosts. */
export function createPoolRecords(options: Pick<PoolServiceOptions, "now" | "store">): PoolRecords {
	const { store, now } = options;

	async function poolsOf(owner: string): Promise<StoredPool[]> {
		const pools = await store.pools.list({ owner });
		if (pools.length > 0) return pools;
		// Its first pool, the default: an insert of the one ID, which another gateway making it at once also tries. A pool
		// named `default` made meanwhile (a create, which makes this one first) is as good.
		const at = now();
		await store.pools
			.insert({ id: firstPoolId(owner), owner, name: DEFAULT_POOL_NAME, createdAt: at, defaultAt: at })
			.catch((error: unknown) => {
				if (!(error instanceof UniqueViolation)) throw error;
			});
		return store.pools.list({ owner });
	}

	async function defaultPool(owner: string): Promise<StoredPool> {
		const chosen = defaultPoolOf(await poolsOf(owner));
		if (chosen === undefined) throw new KantelError("unavailable", "The default pool couldn't be made; try again");
		return chosen;
	}

	async function poolIn(owner: string, ref: string): Promise<StoredPool> {
		const pools = await poolsOf(owner);
		const pool = pools.find((candidate) => candidate.id === ref) ?? pools.find((candidate) => candidate.name === ref);
		if (pool === undefined) throw new KantelError("not_found", `No pool named ${ref}`);
		return pool;
	}

	return { poolsOf, poolIn, defaultPool };
}

/** The pools' routes, over the hosts in them and their GitHub runner kinds. */
export function createPoolHandlers(options: PoolServiceOptions): PoolHandlers {
	const { store, now } = options;
	const { poolsOf, poolIn } = options.pools;

	const nameTaken = (owner: string, name: string) =>
		new KantelError(
			"conflict",
			owner === OPERATOR_POOLS ? `The deployment has a pool named ${name}` : `The account has a pool named ${name}`,
		);

	/** Makes a write that may give a pool `name`: the store refuses a second of an owner's pools with it. */
	async function naming<T>(owner: string, name: string, write: () => Promise<T>): Promise<T> {
		try {
			return await write();
		} catch (error) {
			if (error instanceof UniqueViolation) throw nameTaken(owner, name);
			throw error;
		}
	}

	/** Pools as the API answers them, with how many hosts each holds now. */
	async function viewsOf(pools: readonly StoredPool[]): Promise<computeSchema.Pool[]> {
		const hosts = await options.hosts();
		const chosen = defaultPoolOf(pools);
		const owner = pools[0]?.owner;
		// Runner kinds are an account's: the deployment's pools answer none.
		const runners =
			options.runners === undefined || owner === undefined || owner === OPERATOR_POOLS
				? undefined
				: await options.runners.of(owner, pools);
		return pools.map((pool) => ({
			id: pool.id,
			name: pool.name,
			...(pool.owner === OPERATOR_POOLS ? {} : { accountId: pool.owner }),
			default: pool.id === chosen?.id,
			hosts: hosts.filter((host) => host.poolId === pool.id && host.state !== "revoked").length,
			sync: pool.sync === true,
			...(pool.vcpusPerCpu === undefined ? {} : { vcpusPerCpu: pool.vcpusPerCpu }),
			placement: pool.placement ?? "warm",
			...(runners === undefined ? {} : { runners: runners.get(pool.id) ?? [] }),
			createdAt: pool.createdAt,
		}));
	}

	async function viewOf(pool: StoredPool): Promise<computeSchema.Pool> {
		const views = await viewsOf(await poolsOf(pool.owner));
		const view = views.find((candidate) => candidate.id === pool.id);
		if (view === undefined) throw new KantelError("not_found", "No such pool");
		return view;
	}

	async function create(
		owner: string,
		name: string,
		sync: boolean | undefined,
		vcpusPerCpu: number | null | undefined,
		placement: "warm" | "balanced" | undefined,
	): Promise<computeSchema.Pool> {
		// The default first, so an owner's first pool made by hand is never its default by accident.
		await poolsOf(owner);
		// A new pool has no hosts, so no mesh to tell of its sync.
		const pool: StoredPool = {
			id: randomId("pool"),
			owner,
			name,
			createdAt: now(),
			...(sync === true ? { sync } : {}),
			...(typeof vcpusPerCpu === "number" ? { vcpusPerCpu } : {}),
			...(placement === "balanced" ? { placement } : {}),
		};
		await naming(owner, name, () => store.pools.insert(pool));
		return viewOf(pool);
	}

	async function change(
		principal: Principal,
		pool: StoredPool,
		body: Readonly<Omit<computeSchema.UpdatePoolBody, "runners">> & {
			readonly runners?: readonly RunnerKindInput[];
		},
	): Promise<computeSchema.Pool> {
		// Its runner kinds first, checked whole: a call they refuse changes nothing. A name another pool has is refused
		// before them, so a call refused for it hasn't changed the kinds.
		if (body.runners !== undefined) {
			const name = body.name;
			if (
				name !== undefined &&
				(await poolsOf(pool.owner)).some((other) => other.id !== pool.id && other.name === name)
			) {
				throw nameTaken(pool.owner, name);
			}
			if (pool.owner === OPERATOR_POOLS) {
				throw new KantelError("invalid", "GitHub runner kinds are in an account's pools, not the deployment's");
			}
			if (options.runners === undefined) {
				throw new KantelError("not_supported", "This deployment doesn't run GitHub runners");
			}
			await options.runners.set(principal, pool, body.runners);
		}
		// Past every default the owner has had, so it is the default whatever the clocks of the gateways that made those.
		const latest = Math.max(now(), ...(await poolsOf(pool.owner)).map((other) => (other.defaultAt ?? 0) + 1));
		const changed = await naming(pool.owner, body.name ?? pool.name, () =>
			store.pools.update(pool.id, (current) => {
				const { sync: _was, vcpusPerCpu: _cap, placement: _placement, ...rest } = current;
				const placement = body.placement ?? current.placement ?? "warm";
				const sync = body.sync ?? current.sync === true;
				// null removes the cap; absent keeps it.
				const vcpusPerCpu = body.vcpusPerCpu === undefined ? current.vcpusPerCpu : (body.vcpusPerCpu ?? undefined);
				return {
					...rest,
					...(body.name === undefined ? {} : { name: body.name }),
					...(body.default === true ? { defaultAt: latest } : {}),
					...(sync ? { sync: true } : {}),
					...(vcpusPerCpu === undefined ? {} : { vcpusPerCpu }),
					...(placement === "balanced" ? { placement } : {}),
				};
			}),
		);
		if (changed === undefined) throw new KantelError("not_found", "No such pool");
		// Its hosts are told once it is written, each reading the pool's sync as it is then, whenever a call sets it, changed
		// or not: a call whose telling failed is answered so, and the same call again tells them again.
		if (body.sync !== undefined && options.syncChanged !== undefined) {
			try {
				await options.syncChanged(pool.id, changed.sync === true);
			} catch (error) {
				throw new KantelError(
					"unavailable",
					`The pool's sync is saved, but its hosts couldn't all be told (${error instanceof Error ? error.message : String(error)}): try again`,
				);
			}
		}
		return viewOf(changed);
	}

	/** Deletes an empty pool that isn't its owner's default: `conflict` otherwise. */
	async function remove(pool: StoredPool): Promise<undefined> {
		if (defaultPoolOf(await poolsOf(pool.owner))?.id === pool.id) {
			throw new KantelError("conflict", `${pool.name} is the default pool: make another the default first`);
		}
		const held = (await options.hosts()).filter((host) => host.state !== "revoked" && host.poolId === pool.id);
		if (held.length > 0) {
			throw new KantelError(
				"conflict",
				`${pool.name} still has ${held.length === 1 ? "a host" : `${held.length} hosts`} in it: move them to another pool first`,
			);
		}
		// Nor while data belongs to it: a snapshot (until it is deleted) or a sticky disk, which are used only in their pool.
		// Account pools only hold their owner's data, so scoping by `accountId` uses the existing account indexes.
		const scope = { poolId: pool.id, ...(pool.owner === OPERATOR_POOLS ? {} : { accountId: pool.owner }) };
		const [kept, live] = await Promise.all([
			store.snapshots.count(scope, { exclude: { state: ["deleting"] } }),
			store.stickyDisks.count(scope, { absent: ["deletedAt"] }),
		]);
		if (kept > 0 || live > 0) {
			const what = [
				...(kept === 0 ? [] : [kept === 1 ? "a snapshot" : `${kept} snapshots`]),
				...(live === 0 ? [] : [live === 1 ? "a sticky disk" : `${live} sticky disks`]),
			].join(" and ");
			throw new KantelError(
				"conflict",
				`${pool.name} still has ${what} in it, which are used only in their pool: delete them first`,
			);
		}
		// Nor while GitHub runner kinds are in it, whose runners are made only there: an account's integrations' kinds may
		// be in one of the deployment's pools too, where its runners use the shared hosts.
		const kinds = options.runners === undefined ? [] : await options.runners.in(pool);
		if (kinds.length > 0) {
			const which =
				pool.owner === OPERATOR_POOLS
					? kinds.length === 1
						? "a GitHub runner kind"
						: `${kinds.length} GitHub runner kinds`
					: `the GitHub runner ${kinds.length === 1 ? "kind" : "kinds"} ${kinds.join(", ")}`;
			throw new KantelError("conflict", `${pool.name} still has ${which} in it: move or remove them first`);
		}
		// A host another gateway joins or moves to it meanwhile is in its owner's default once it has gone, as the next
		// read of the hosts puts it (`ensureHosts`); a pool made the default meanwhile hands the default back to the one
		// that was. Either way every host is in a pool that exists, and its owner has a default. Data given it meanwhile
		// (a sticky disk made naming it) is taken to have no pool once it has gone, and gets one again where it is next
		// used: a snapshot its host's, a sticky disk its next sandbox's.
		await store.pools.delete(pool.id);
		return undefined;
	}

	/**
	 * One of an account's pools, for a caller who may act in the account with `scope`: by ID in any such account, by
	 * name in the caller's own. Another account's, and the deployment's, are `not_found`.
	 */
	async function accountPoolFor(
		principal: Principal,
		ref: string,
		scope: "account:read" | "account:admin",
	): Promise<StoredPool> {
		options.requireAccountHosts();
		const byId = await store.pools.get(ref);
		if (byId !== undefined && byId.owner !== OPERATOR_POOLS) {
			const acting = await actingAccount(store, principal, byId.owner).catch(() => undefined);
			if (acting !== undefined) {
				requireScope(principal, scope, acting.role);
				return byId;
			}
		}
		const { account, role } = await actingAccount(store, principal, undefined);
		requireScope(principal, scope, role);
		return poolIn(account.id, ref);
	}

	const handlers: PoolHandlers = {
		listPools: async (principal) => {
			requireScope(principal, "hosts:admin");
			return { items: await viewsOf(await poolsOf(OPERATOR_POOLS)) };
		},
		createPool: async (principal, { body, idempotencyKey }) => {
			requireScope(principal, "hosts:admin");
			return options.once(principal, "createPool", { body, idempotencyKey }, () =>
				create(OPERATOR_POOLS, body.name, body.sync, body.vcpusPerCpu, body.placement),
			);
		},
		updatePool: async (principal, { params, body }) => {
			requireScope(principal, "hosts:admin");
			return change(principal, await poolIn(OPERATOR_POOLS, params.poolId), body);
		},
		deletePool: async (principal, { params }) => {
			requireScope(principal, "hosts:admin");
			return remove(await poolIn(OPERATOR_POOLS, params.poolId));
		},
		listAccountPools: async (principal, { query }) => {
			options.requireAccountHosts();
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			return { items: await viewsOf(await poolsOf(account.id)) };
		},
		createAccountPool: async (principal, { body, idempotencyKey }) => {
			options.requireAccountHosts();
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			return options.once(principal, "createAccountPool", { body, idempotencyKey }, () =>
				create(account.id, body.name, body.sync, body.vcpusPerCpu, body.placement),
			);
		},
		updateAccountPool: async (principal, { params, body }) =>
			change(principal, await accountPoolFor(principal, params.poolId, "account:admin"), body),
		deleteAccountPool: async (principal, { params }) =>
			remove(await accountPoolFor(principal, params.poolId, "account:admin")),
	};

	return handlers;
}

/** A host's `poolId` field, where it has one. */
export const pooled = (poolId: string | undefined) => (poolId === undefined ? {} : { poolId });

/**
 * The pools a sandbox may be placed in, before its labels choose among their hosts: of the account's own hosts, those in
 * `own`, and of the shared hosts, those in `shared`; none of either where it is absent. `name`: the pool it named, which a
 * refusal says.
 */
export interface PoolChoice {
	readonly own?: string;
	readonly shared?: string;
	readonly name?: string;
}
