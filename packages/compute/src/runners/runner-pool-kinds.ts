/**
 * GitHub runner kinds by the pool they are in, as the account pools' `runners` read and write them (`hosts/pools.ts`):
 * kept with their integrations, whose own routes change them too. Nothing is kept here.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { PoolRunners } from "../hosts/pools.ts";
import { type ComputeStore, OPERATOR_POOLS } from "../store.ts";
import { unique } from "../util.ts";
import { kindView, type RunnerPool, type StoredGithubRunners } from "./github-runners.ts";
import type { RunnerAccess } from "./runner-access.ts";
import { MAX_RUNNER_KINDS, poolsCommit, type RunnerKinds } from "./runner-kinds.ts";
import type { RunnerPlacing } from "./runner-placing.ts";

export interface PoolRunnersOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly access: Pick<RunnerAccess, "requireGithubRunners">;
	readonly placing: Pick<RunnerPlacing, "placeRunnerKinds">;
	readonly kinds: Pick<RunnerKinds, "checkPools" | "grantRunnerCommits">;
}

export function createPoolRunners(options: PoolRunnersOptions): PoolRunners {
	const { store, now } = options;
	const { requireGithubRunners } = options.access;
	const { placeRunnerKinds } = options.placing;
	const { checkPools, grantRunnerCommits } = options.kinds;

	return {
		async of(owner, list) {
			const byPool = new Map<string, computeSchema.GithubRunnerKind[]>();
			for (const found of await store.githubRunners.list({ accountId: owner })) {
				if (found.retiringAt !== undefined) continue;
				const record = await placeRunnerKinds(found);
				for (const kind of record.pools) {
					if (kind.poolId === undefined || !list.some((pool) => pool.id === kind.poolId)) continue;
					byPool.set(kind.poolId, [...(byPool.get(kind.poolId) ?? []), kindView(record.id, kind)]);
				}
			}
			return byPool;
		},
		async in(pool) {
			const labels: string[] = [];
			const integrations =
				pool.owner === OPERATOR_POOLS
					? await store.githubRunners.list()
					: await store.githubRunners.list({ accountId: pool.owner });
			for (const found of integrations) {
				if (found.retiringAt !== undefined) continue;
				const record = await placeRunnerKinds(found);
				for (const kind of record.pools) if (kind.poolId === pool.id) labels.push(kind.label);
			}
			return labels;
		},
		async set(principal, pool, kinds) {
			requireGithubRunners();
			const accountId = pool.owner;
			// The integrations the call names, each the account's, and those with kinds in the pool now, which it replaces.
			const records = new Map<string, StoredGithubRunners>();
			for (const id of unique(kinds.map((kind) => kind.integration))) {
				const found = await store.githubRunners.get(id);
				if (found === undefined || found.retiringAt !== undefined || found.accountId !== accountId) {
					throw new KantelError("not_found", `No GitHub runner integration ${id} in the pool's account`);
				}
				records.set(id, await placeRunnerKinds(found));
			}
			for (const found of await store.githubRunners.list({ accountId })) {
				if (found.retiringAt !== undefined || records.has(found.id)) continue;
				const record = await placeRunnerKinds(found);
				if (record.pools.some((kind) => kind.poolId === pool.id)) records.set(found.id, record);
			}
			/** Each integration's kinds in the pool from now: the call's, a label it has in another pool moving here. */
			const mine = (id: string): RunnerPool[] =>
				kinds
					.filter((kind) => kind.integration === id)
					.map(({ integration: _integration, ...kind }) => ({ ...kind, poolId: pool.id }));
			const merged = (id: string, current: readonly RunnerPool[]): RunnerPool[] => {
				const here = mine(id);
				const labels = new Set(here.map((kind) => kind.label));
				return [...current.filter((kind) => kind.poolId !== pool.id && !labels.has(kind.label)), ...here];
			};
			// Every integration's kinds checked as they would be, before any is written.
			for (const [id, record] of records) {
				const next = merged(id, record.pools);
				if (next.length > MAX_RUNNER_KINDS) {
					throw new KantelError("invalid", `${record.name} would have more than ${MAX_RUNNER_KINDS} runner kinds`);
				}
				await checkPools(accountId, next);
				// Kinds that commit need the key to commit, given it first, as the integration's own update does.
				if (poolsCommit(next)) await grantRunnerCommits(principal, record.keyId);
			}
			// Each integration's write merges into its kinds as they are then, held to the limit again. Each is atomic; a call
			// changing several integrations writes them one after another.
			for (const id of records.keys()) {
				await store.githubRunners.update(id, (current) => {
					if (current.retiringAt !== undefined) return undefined;
					const next = merged(id, current.pools);
					if (next.length > MAX_RUNNER_KINDS) {
						throw new KantelError("invalid", `${current.name} would have more than ${MAX_RUNNER_KINDS} runner kinds`);
					}
					return { ...current, pools: next, updatedAt: now() };
				});
			}
		},
	};
}
