/**
 * Which pool a GitHub runner kind is in, for the broker's passes and the integrations' routes alike. It needs the hosts,
 * their pools and the sticky disks, and keeps nothing.
 */
import { KantelError } from "@kantel/contracts";
import { keyPrincipal } from "../auth.ts";
import type { StickyDisks } from "../disks/sticky-disks.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import type { PoolRecords } from "../hosts/pools.ts";
import type { ComputeStore } from "../store.ts";
import { unique } from "../util.ts";
import type { RunnerPool, StoredGithubRunners } from "./github-runners.ts";
import type { GithubRunnersSettings } from "./runner-integrations.ts";

export interface RunnerPlacingOptions {
	readonly store: ComputeStore;
	readonly runnerSettings?: Pick<GithubRunnersSettings, "log">;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "mayShare" | "placementPool" | "poolName">;
	readonly pools: Pick<PoolRecords, "defaultPool">;
	readonly stickyDisks: Pick<StickyDisks, "poolOfStickyDisks" | "stickyDisksFor">;
}

export interface RunnerPlacing {
	placedKinds(
		accountId: string,
		shared: boolean,
		kinds: readonly RunnerPool[],
		current: readonly RunnerPool[],
		integration: string,
	): Promise<RunnerPool[]>;
	placeRunnerKinds(record: StoredGithubRunners): Promise<StoredGithubRunners>;
}

export function createRunnerPlacing(options: RunnerPlacingOptions): RunnerPlacing {
	const { store, runnerSettings, pools } = options;
	const { ensureHosts, mayShare, placementPool, poolName } = options.hosts;
	const { poolOfStickyDisks, stickyDisksFor } = options.stickyDisks;

	/** What the broker logs: the deployment's runner log, else the process's. */
	const runnerLog = (message: string): void => (runnerSettings?.log ?? console.log)(`[github-runners] ${message}`);
	/**
	 * The pool a runner kind with none goes in, and why. The pool its sticky disks are in, where its runners went before
	 * kinds were in pools; else the one pool whose hosts its `hostLabels` select, of the hosts that could run its runners
	 * (microVM hosts its integration's runners may use, the account's own first, as placement prefers them); else, with
	 * no labels or labels that select hosts in several pools or none, the default pool its runners went to before: the
	 * account's own default where one of its hosts there could run them, else the deployment's where it may use that.
	 * Judged on the hosts as they are, not whether each is online now, so a host away for a moment doesn't move it. A
	 * failed read rejects, so the kind is placed on a later try rather than from what couldn't be read.
	 */
	async function kindPool(
		accountId: string,
		/** Whether its runners may run on the deployment's shared hosts (`mayShare` of its integration's key). */
		shared: boolean,
		kind: RunnerPool,
	): Promise<{ readonly poolId: string; readonly why: string }> {
		const hosts = await ensureHosts();
		if ((kind.stickyDisks?.length ?? 0) > 0) {
			// A disk gone, or two in different pools, says nothing of a pool; any other failure is thrown.
			const settled = (error: unknown) => {
				if (error instanceof KantelError && (error.code === "not_found" || error.code === "invalid")) return undefined;
				throw error;
			};
			const attached = await stickyDisksFor(accountId, kind.stickyDisks ?? []).catch(settled);
			const held = attached === undefined ? undefined : await poolOfStickyDisks(attached, hosts).catch(settled);
			if (held !== undefined) return { poolId: held.poolId, why: `its sticky disk ${held.disk} is there` };
		}
		const labels = Object.entries(kind.hostLabels ?? {});
		const could = hosts.filter(
			(host) =>
				host.state !== "revoked" &&
				host.tiers.includes("microvm") &&
				(host.accountId === accountId || (shared && host.accountId === undefined)) &&
				labels.every(([name, value]) => host.labels[name] === value),
		);
		const fallback = async (why: string) => {
			const choice = await placementPool(accountId, undefined, hosts, shared);
			const ran = (poolId: string | undefined) => poolId !== undefined && could.some((host) => host.poolId === poolId);
			const poolId = ran(choice.own) ? choice.own : ran(choice.shared) ? choice.shared : (choice.own ?? choice.shared);
			return { poolId: poolId ?? (await pools.defaultPool(accountId)).id, why };
		};
		if (labels.length === 0) return fallback("it has no host labels, so it went in the default pool");
		const own = could.filter((host) => host.accountId === accountId);
		const selected = unique((own.length > 0 ? own : could).flatMap((host) => host.poolId ?? []));
		const [only] = selected;
		if (selected.length === 1 && only !== undefined) return { poolId: only, why: "its host labels select hosts there" };
		return fallback(
			selected.length === 0
				? "its host labels select no host, so it went in the default pool"
				: "its host labels select hosts in several pools, so it went in the default pool",
		);
	}
	/**
	 * `kinds` each in a pool: one already in one stays there, one `current` has (by label) stays in that one's, and a new
	 * one goes where `kindPool` says.
	 */
	async function placedKinds(
		accountId: string,
		shared: boolean,
		kinds: readonly RunnerPool[],
		current: readonly RunnerPool[],
		/** The integration, by ID or name, for the log. */
		integration: string,
	): Promise<RunnerPool[]> {
		const placed: RunnerPool[] = [];
		for (const kind of kinds) {
			const kept = kind.poolId ?? current.find((other) => other.label === kind.label)?.poolId;
			if (kept !== undefined && (await store.pools.get(kept)) !== undefined) {
				placed.push({ ...kind, poolId: kept });
				continue;
			}
			const { poolId, why } = await kindPool(accountId, shared, kind);
			runnerLog(`${integration}: runner kind ${kind.label} is in pool ${await poolName(poolId)}: ${why}`);
			placed.push({ ...kind, poolId });
		}
		return placed;
	}
	/**
	 * Puts an integration's kinds that have no pool (kept before kinds were in pools, or whose pool went) in one, once:
	 * a kind given a pool meanwhile keeps it. Answers the record as it is then; one that couldn't be placed now is
	 * answered as it was, and placed on a later read.
	 */
	async function placeRunnerKinds(record: StoredGithubRunners): Promise<StoredGithubRunners> {
		const live = await Promise.all(
			record.pools.map(async (kind) => kind.poolId !== undefined && (await store.pools.get(kind.poolId)) !== undefined),
		);
		if (live.every(Boolean)) return record;
		try {
			const lacking = record.pools.filter((_kind, at) => live[at] !== true).map(({ poolId: _pool, ...kind }) => kind);
			const key = await store.apiKeys.get(record.keyId);
			const shared = key === undefined || (await mayShare(keyPrincipal(key)));
			const placed = await placedKinds(record.accountId, shared, lacking, [], record.id);
			// Only a kind still as it was read: one placed or moved meanwhile keeps that.
			const seen = new Map(record.pools.map((kind) => [kind.label, kind.poolId]));
			const updated = await store.githubRunners.update(record.id, (current) => {
				let changed = false;
				const kinds = current.pools.map((kind) => {
					const into = placed.find((other) => other.label === kind.label)?.poolId;
					if (into === undefined || !seen.has(kind.label) || seen.get(kind.label) !== kind.poolId) return kind;
					changed = true;
					return { ...kind, poolId: into };
				});
				return changed ? { ...current, pools: kinds } : undefined;
			});
			return updated ?? (await store.githubRunners.get(record.id)) ?? record;
		} catch (error) {
			runnerLog(
				`${record.id}: its runner kinds couldn't be put in pools yet: ${error instanceof Error ? error.message : String(error)}`,
			);
			return record;
		}
	}

	return { placedKinds, placeRunnerKinds };
}
