/**
 * An integration's runner kinds: each checked as a create of its runners would be, the scopes its key needs for them, and
 * a change of them written only over the kinds it was made from. Which pool each is in is `runner-placing.ts`'s; nothing
 * is kept here.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { keyPrincipal, type Principal, requireGrantable } from "../auth.ts";
import type { SandboxBackend } from "../backend.ts";
import type { StickyDisks } from "../disks/sticky-disks.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import { checkDisk, checkShape } from "../shapes.ts";
import type { ComputeStore } from "../store.ts";
import type { TemplateService } from "../templates/templates.ts";
import type { RunnerPool, StoredGithubRunners } from "./github-runners.ts";
import type { RunnerPlacing } from "./runner-placing.ts";

/** What an integration's own key may do: make, run commands in and delete its runners' sandboxes. */
const GITHUB_RUNNER_SCOPES: readonly computeSchema.ApiKeyScope[] = [
	"sandboxes:read",
	"sandboxes:write",
	"sandboxes:delete",
	"exec",
];
/** What a broker key needs as well while one of its integration's pools commits sticky disks. */
const GITHUB_RUNNER_COMMIT_SCOPE: computeSchema.ApiKeyScope = "snapshots:write";
/** The most runner kinds an integration has, across its pools: as many as its `pools` take. */
export const MAX_RUNNER_KINDS = 20;
/** How often a change of an integration's kinds is made again because they changed meanwhile, before it is refused. */
const KIND_CHANGE_ATTEMPTS = 50;
/** Whether one of `pools` commits its runners' copies of its sticky disks. */
export const poolsCommit = (pools: readonly RunnerPool[]): boolean =>
	pools.some((pool) => pool.stickyDisks?.some((sticky) => sticky.commit !== undefined) === true);
/** The scopes a broker key needs for `pools`. */
export const githubRunnerScopes = (pools: readonly RunnerPool[]): computeSchema.ApiKeyScope[] => [
	...GITHUB_RUNNER_SCOPES,
	...(poolsCommit(pools) ? [GITHUB_RUNNER_COMMIT_SCOPE] : []),
];

export interface RunnerKindsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "mayShare" | "poolName">;
	readonly placing: RunnerPlacing;
	readonly templates: Pick<TemplateService, "templateIn">;
	readonly stickyDisks: Pick<StickyDisks, "poolOfStickyDisks" | "requireSticky" | "stickyDisksFor">;
}

export interface RunnerKinds {
	checkPools(accountId: string, pools: readonly RunnerPool[]): Promise<void>;
	grantRunnerCommits(principal: Principal, keyId: string): Promise<void>;
	changeKinds(
		principal: Principal,
		found: StoredGithubRunners,
		change: (kinds: readonly RunnerPool[]) => readonly RunnerPool[],
		also?: (current: StoredGithubRunners) => StoredGithubRunners,
	): Promise<StoredGithubRunners>;
}

export function createRunnerKinds(options: RunnerKindsOptions): RunnerKinds {
	const { store, backend, now, templates } = options;
	const { ensureHosts, mayShare, poolName } = options.hosts;
	const { placedKinds, placeRunnerKinds } = options.placing;
	const { poolOfStickyDisks, requireSticky, stickyDisksFor } = options.stickyDisks;

	/** Checks a pool list: labels unique, and each template one the account has. */
	async function checkPools(accountId: string, pools: readonly RunnerPool[]): Promise<void> {
		const labels = new Set<string>();
		const capabilities = await backend.capabilities();
		const presets = [...capabilities.sizes, ...capabilities.hosts.flatMap((host) => host.sizes ?? [])];
		for (const pool of pools) {
			if (labels.has(pool.label)) throw new KantelError("invalid", `Two pools have the label ${pool.label}`);
			labels.add(pool.label);
			// The constraints a create holds the shape to, its hosts' preset sizes included, so a pool that can never make a
			// runner is refused now.
			checkShape("microvm", pool.resources, presets);
			checkDisk("microvm", pool.resources.diskGb);
			await templates.templateIn(accountId, pool.template);
			if ((pool.stickyDisks?.length ?? 0) > 0) {
				requireSticky();
				const attached = await stickyDisksFor(accountId, pool.stickyDisks ?? []);
				// A kind's runners are made in its pool, and a sticky disk is attached only in its own.
				const held = pool.poolId === undefined ? undefined : await poolOfStickyDisks(attached, await ensureHosts());
				if (held !== undefined && held.poolId !== pool.poolId) {
					throw new KantelError(
						"invalid",
						`The sticky disk ${held.disk} is in pool ${await poolName(held.poolId)}, not ${pool.label}'s pool ${await poolName(pool.poolId ?? "")}: a runner kind's sticky disks are in its pool`,
					);
				}
			}
		}
	}
	/**
	 * Gives an integration's broker key the scope its runners' sticky disk commits need, when it lacks it: only from a
	 * caller who may grant that scope, and never to a revoked key, which stays as it is.
	 */
	async function grantRunnerCommits(principal: Principal, keyId: string): Promise<void> {
		const key = await store.apiKeys.get(keyId);
		if (key === undefined || key.revokedAt !== undefined || key.scopes.includes(GITHUB_RUNNER_COMMIT_SCOPE)) return;
		requireGrantable(principal, [GITHUB_RUNNER_COMMIT_SCOPE]);
		await store.apiKeys.update(keyId, (current) =>
			current.revokedAt !== undefined || current.scopes.includes(GITHUB_RUNNER_COMMIT_SCOPE)
				? undefined
				: { ...current, scopes: [...current.scopes, GITHUB_RUNNER_COMMIT_SCOPE] },
		);
	}

	/**
	 * Changes an integration's kinds. `change` makes them from those it has now, answering each it leaves alone as it was
	 * given; the others are put in pools (`placedKinds`) and checked. Should any have changed by the time it is written
	 * (another call's setting, or a move between pools), it is all done again from them, so a call never undoes what it
	 * doesn't say. `also` changes the rest of the record in the same write.
	 */
	async function changeKinds(
		principal: Principal,
		found: StoredGithubRunners,
		change: (kinds: readonly RunnerPool[]) => readonly RunnerPool[],
		also: (current: StoredGithubRunners) => StoredGithubRunners = (current) => current,
	): Promise<StoredGithubRunners> {
		let latest: StoredGithubRunners | undefined = found;
		for (let attempt = 0; attempt < KIND_CHANGE_ATTEMPTS; attempt++) {
			if (latest === undefined || latest.retiringAt !== undefined) {
				throw new KantelError("not_found", "No such GitHub runner integration");
			}
			const record = await placeRunnerKinds(latest);
			const key = await store.apiKeys.get(record.keyId);
			const shared = key === undefined || (await mayShare(keyPrincipal(key)));
			const kinds = change(record.pools);
			const changed = kinds.filter((kind) => !record.pools.includes(kind));
			const placed = await placedKinds(record.accountId, shared, changed, record.pools, record.id);
			await checkPools(record.accountId, placed);
			// Kinds that commit need the key to commit: an integration made without that (or before it was granted) has its key
			// given it, by a caller who may grant it. Before the kinds change, so none commits with a key that can't.
			if (poolsCommit(placed)) await grantRunnerCommits(principal, record.keyId);
			const next = kinds.map((kind) => placed.find((other) => other.label === kind.label) ?? kind);
			const was = JSON.stringify(record.pools);
			const updated = await store.githubRunners.update(record.id, (current) =>
				current.retiringAt !== undefined || JSON.stringify(current.pools) !== was
					? undefined
					: also({ ...current, pools: next, updatedAt: now() }),
			);
			if (updated !== undefined) return updated;
			latest = await store.githubRunners.get(record.id);
		}
		throw new KantelError("conflict", "The integration's runner kinds kept changing: try again");
	}

	return { checkPools, grantRunnerCommits, changeKinds };
}
