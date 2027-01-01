/**
 * The routes of one runner kind of an integration, by its label: put, changed and deleted, the integration's others left
 * as they are. Checking a kind and writing it are `runner-kinds.ts`'s; nothing is kept here.
 */
import type { RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Principal } from "../auth.ts";
import type { PoolRecords } from "../hosts/pools.ts";
import type { ComputeStore } from "../store.ts";
import type { GithubRunners, RunnerPool } from "./github-runners.ts";
import type { RunnerAccess } from "./runner-access.ts";
import { MAX_RUNNER_KINDS, type RunnerKinds } from "./runner-kinds.ts";

/** `kind` with each setting `change` names: `null` removes one. */
const changedKind = (kind: RunnerPool, change: object): RunnerPool =>
	Object.fromEntries(
		Object.entries({ ...kind, ...change }).filter(([, value]) => value !== null),
	) as unknown as RunnerPool;

type RunnerKindRoutes = "putGithubRunnerKind" | "updateGithubRunnerKind" | "deleteGithubRunnerKind";

export type RunnerKindHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, RunnerKindRoutes>;

export interface RunnerKindRoutesOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly githubRunners: Pick<GithubRunners, "view">;
	readonly pools: Pick<PoolRecords, "poolIn">;
	readonly access: Pick<RunnerAccess, "githubRunnersFor" | "githubWebhookUrl">;
	readonly kinds: Pick<RunnerKinds, "changeKinds">;
}

export function createRunnerKindHandlers(options: RunnerKindRoutesOptions): RunnerKindHandlers {
	const { store, now, githubRunners, pools } = options;
	const { githubRunnersFor, githubWebhookUrl } = options.access;
	const { changeKinds } = options.kinds;

	/** The pool a kind's call names, as the kind keeps it. */
	const inPool = async (accountId: string, pool: string | undefined): Promise<Pick<RunnerPool, "poolId">> =>
		pool === undefined ? {} : { poolId: (await pools.poolIn(accountId, pool)).id };

	return {
		putGithubRunnerKind: async (principal, { params, body }, request) => {
			const found = await githubRunnersFor(principal, params.githubRunnersId);
			const { label } = params;
			const { pool, ...settings } = body;
			const asked: RunnerPool = { label, ...settings, ...(await inPool(found.accountId, pool)) };
			const updated = await changeKinds(principal, found, (kinds) => {
				// In its place, so the list keeps its order.
				if (kinds.some((kind) => kind.label === label)) {
					return kinds.map((kind) => (kind.label === label ? asked : kind));
				}
				if (kinds.length >= MAX_RUNNER_KINDS) {
					throw new KantelError("invalid", `${found.name} has ${MAX_RUNNER_KINDS} runner kinds, the most it may`);
				}
				return [...kinds, asked];
			});
			return githubRunners.view(updated, await githubWebhookUrl(request, updated.id), true);
		},

		updateGithubRunnerKind: async (principal, { params, body }, request) => {
			const found = await githubRunnersFor(principal, params.githubRunnersId);
			const { label } = params;
			const { pool, ...settings } = body;
			const change = { ...settings, ...(await inPool(found.accountId, pool)) };
			const updated = await changeKinds(principal, found, (kinds) => {
				if (!kinds.some((kind) => kind.label === label)) {
					throw new KantelError("not_found", `No runner kind ${label}`);
				}
				return kinds.map((kind) => (kind.label === label ? changedKind(kind, change) : kind));
			});
			return githubRunners.view(updated, await githubWebhookUrl(request, updated.id), true);
		},

		deleteGithubRunnerKind: async (principal, { params }) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			if (!record.pools.some((kind) => kind.label === params.label)) {
				throw new KantelError("not_found", `No runner kind ${params.label}`);
			}
			await store.githubRunners.update(record.id, (current) => ({
				...current,
				pools: current.pools.filter((kind) => kind.label !== params.label),
				updatedAt: now(),
			}));
			return undefined;
		},
	};
}
