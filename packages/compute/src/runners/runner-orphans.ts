/**
 * Runner sandboxes with no record: a create whose record was never written, as its gateway died or its lease lapsed. It
 * needs the runners' records, the pass's lease, and the sandbox calls that find and delete one, and remembers when each
 * integration was last swept here.
 */
import { isKantelError } from "@kantel/contracts";
import type { KeyPrincipal } from "../auth.ts";
import type { ComputeStore } from "../store.ts";
import { messageOf } from "../util.ts";
import type { Lease, RunnerLeases } from "./runner-lease.ts";
import { IDLE_TICK_MS, RUNNER_LABEL, type StoredGithubRunners } from "./runner-records.ts";
import type { RunnerSandboxes } from "./runner-sandboxes.ts";

/**
 * How often a pass scans the account's undeleted sandboxes for orphaned runner sandboxes (a create whose machine record
 * was never written). Retiring integrations always sweep unconditionally with `minAgeMs = 0`.
 */
export const ORPHAN_SWEEP_EVERY_MS = 5 * 60_000;
/** How old an unrecorded runner sandbox must be before a live integration's orphan sweep deletes it. */
export const ORPHAN_MIN_AGE_MS = 60_000;

export interface RunnerOrphansOptions {
	readonly store: Pick<ComputeStore, "githubRunnerMachines">;
	readonly now: () => number;
	readonly log: (message: string) => void;
	readonly sandboxes: Pick<RunnerSandboxes, "delete" | "listMadeBy">;
	/** The key's principal revoked or not, while its record exists: what ends runners. */
	readonly cleanupPrincipalOf: (keyId: string) => Promise<KeyPrincipal | undefined>;
	readonly leases: Pick<RunnerLeases, "hold">;
}

export interface RunnerOrphans {
	/** Whether an integration with no runners and no jobs has any, when a sweep is due at `t`: read without a lease. */
	hasOrphan(current: StoredGithubRunners, t: number): Promise<boolean>;
	/** Sweeps for them when that is due at `t`, leaving the `known` runners. */
	sweepWhenDue(
		lease: Lease,
		record: StoredGithubRunners,
		known: ReadonlySet<string>,
		principal: KeyPrincipal | undefined,
		t: number,
	): Promise<void>;
	/** Deletes those older than `minAgeMs`; answers how many are left, a listing that failed counting as one. */
	sweepOrphans(
		lease: Lease,
		record: StoredGithubRunners,
		minAgeMs: number,
		known: ReadonlySet<string>,
		principal?: KeyPrincipal,
	): Promise<number>;
	forget(integrationId: string): void;
}

export function createRunnerOrphans(options: RunnerOrphansOptions): RunnerOrphans {
	const { store, now, log } = options;
	const { hold } = options.leases;
	/** When each integration last ran an orphan sandbox sweep (`sweepOrphans`). */
	const sweptOrphansAt = new Map<string, number>();

	async function hasOrphan(current: StoredGithubRunners, t: number): Promise<boolean> {
		let found = false;
		if (t - (sweptOrphansAt.get(current.id) ?? Number.NEGATIVE_INFINITY) >= ORPHAN_SWEEP_EVERY_MS) {
			const cleanup = await options.cleanupPrincipalOf(current.keyId);
			if (cleanup === undefined) {
				sweptOrphansAt.set(current.id, t);
			} else {
				try {
					const labelled = await options.sandboxes.listMadeBy(current.accountId, current.keyId, {
						[RUNNER_LABEL]: current.id,
					});
					found = labelled.some((sandbox) => t - sandbox.createdAt >= ORPHAN_MIN_AGE_MS);
					if (!found) sweptOrphansAt.set(current.id, t);
				} catch (error) {
					log(`[github-runners] listing runner sandboxes failed: ${messageOf(error)}`);
					sweptOrphansAt.set(current.id, t - ORPHAN_SWEEP_EVERY_MS + IDLE_TICK_MS);
				}
			}
		}
		return found;
	}

	/**
	 * Deletes sandboxes labelled as the integration's runners that have no record (a create whose record was never
	 * written), once older than `minAgeMs`; answers how many are left, a listing that failed counting as one.
	 *
	 * Guarantee: every unrecorded sandbox made by the integration's key with `RUNNER_LABEL: record.id` is deleted once
	 * older than `ORPHAN_MIN_AGE_MS` on the next periodic orphan sweep (at least every `ORPHAN_SWEEP_EVERY_MS` + idle
	 * tick), and unconditionally with `minAgeMs = 0` before a retiring integration is forgotten. Reuses `known` from the
	 * pass's single machine listing and confirms against the store before deleting any candidate orphan.
	 */
	async function sweepOrphans(
		lease: Lease,
		record: StoredGithubRunners,
		minAgeMs: number,
		known: ReadonlySet<string>,
		principal?: KeyPrincipal,
	): Promise<number> {
		const cleanup = principal ?? (await options.cleanupPrincipalOf(record.keyId));
		if (cleanup === undefined) return 0;
		const t = now();
		let labelled: readonly { readonly id: string; readonly createdAt: number }[];
		try {
			labelled = await options.sandboxes.listMadeBy(record.accountId, record.keyId, { [RUNNER_LABEL]: record.id });
		} catch (error) {
			log(`[github-runners] listing runner sandboxes failed: ${messageOf(error)}`);
			return 1;
		}
		let left = 0;
		for (const sandbox of labelled) {
			if (known.has(sandbox.id) || t - sandbox.createdAt < minAgeMs) continue;
			await hold(lease);
			// Confirm the sandbox still has no machine record before deleting it (guards a slow create from a lapsed lease).
			if (minAgeMs > 0 && (await store.githubRunnerMachines.get(sandbox.id)) !== undefined) continue;
			log(`[github-runners] deleting orphaned runner sandbox ${sandbox.id}`);
			try {
				await options.sandboxes.delete(cleanup, sandbox.id);
			} catch (error) {
				if (!isKantelError(error, "not_found")) left++;
			}
		}
		return left;
	}

	return {
		hasOrphan,
		async sweepWhenDue(lease, record, known, principal, t) {
			if (t - (sweptOrphansAt.get(record.id) ?? Number.NEGATIVE_INFINITY) >= ORPHAN_SWEEP_EVERY_MS) {
				const left = await sweepOrphans(lease, record, ORPHAN_MIN_AGE_MS, known, principal);
				// On a failed listing or delete, retry after an idle tick rather than hammering `listMadeBy` every 5 s.
				sweptOrphansAt.set(record.id, left > 0 ? t - ORPHAN_SWEEP_EVERY_MS + IDLE_TICK_MS : t);
			}
		},
		sweepOrphans,
		forget(integrationId) {
			sweptOrphansAt.delete(integrationId);
		},
	};
}
