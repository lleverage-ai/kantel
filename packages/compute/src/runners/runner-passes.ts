/**
 * A runner integration's passes: when one runs, one at a time and merged, and what each does under its lease, in order.
 * It ends what has ended, makes the runners the queue wants (`runner-plan.ts`), sweeps, and answers when the next is due.
 * It needs the records, the lease and each part it drives, and keeps what only the passes on this gateway know: which
 * run, each integration as last read, and what was refused meanwhile.
 */
import { loggedAs } from "@kantel/contracts/failure-log";
import type { KeyPrincipal } from "../auth.ts";
import { leaseLapsed } from "../claims.ts";
import { bounded } from "../due.ts";
import type { ComputeStore } from "../store.ts";
import { inTurns, messageOf } from "../util.ts";
import type { RunnerApps } from "./runner-apps.ts";
import type { RunnerEnds } from "./runner-ends.ts";
import { type Lease, LeaseLost, type RunnerLeases } from "./runner-lease.ts";
import type { RunnerLife } from "./runner-life.ts";
import type { RunnerOrphans } from "./runner-orphans.ts";
import { demandsOf, NOTHING_WANTED, nextRunner, type Plan, waitsLeft } from "./runner-plan.ts";
import type { RunnerReconcile } from "./runner-reconcile.ts";
import {
	ACTIVE_JOB_STATES,
	ACTIVE_TICK_MS,
	IDLE_TICK_MS,
	QUEUED_JOB_TTL_MS,
	type StoredGithubRunnerJob,
	type StoredGithubRunnerMachine,
	type StoredGithubRunners,
} from "./runner-records.ts";
import { hostsKey } from "./runner-room.ts";

/** How long an ended job's record is kept, for the list. */
export const ENDED_JOB_TTL_MS = 3 * 24 * 3_600_000;
/** How often expired ended jobs are pruned per integration, and how many each pass deletes at most. */
const JOB_PRUNE_EVERY_MS = 5 * 60_000;
const JOB_PRUNE_BATCH = 500;
const pruneFailed = (error: unknown): number => {
	loggedAs("pruning a runner queue's jobs")(error);
	return 0;
};
/** How many integrations' passes a tick runs at a time. */
const PASSES_AT_ONCE = 4;
/**
 * The longest a tick waits for one integration's pass (one ending a runner may wait on its `beforeCommit` for minutes).
 * It goes on by itself, and the tick on to the others.
 */
export const PASS_TURN_MS = 5_000;
/** How often a waiting queue is logged (`logQueue`). */
export const QUEUE_LOG_EVERY_MS = 60_000;

export interface RunnerPassesOptions {
	readonly store: Pick<
		ComputeStore,
		"githubRunners" | "githubRunnerJobs" | "githubRunnerMachines" | "pruneGithubRunnerJobs" | "deleteGithubRunnerJobs"
	>;
	readonly now: () => number;
	readonly log: (message: string) => void;
	/** Takes the queue's JSON lines (`logQueue`). Default `console.log`, as request timings go. */
	readonly logLine?: (line: string) => void;
	/**
	 * Puts the integration's kinds that have no pool (kept before kinds were in pools, or whose pool has gone) in one,
	 * and answers the record as it is then. Absent, they stay without one, and their runners go where a create naming no
	 * pool goes.
	 */
	readonly place?: (record: StoredGithubRunners) => Promise<StoredGithubRunners>;
	/** The key's principal while it is live (`liveKeyPrincipal`): what makes runners. */
	readonly principalOf: (keyId: string) => Promise<KeyPrincipal | undefined>;
	/** Asks the deployment to run a pass at `at` (`ComputeServiceOptions.wakeAt`). */
	readonly wakeAt?: (at: number) => Promise<void> | void;
	readonly background: (work: Promise<unknown>) => void;
	readonly apps: Pick<RunnerApps, "forget">;
	readonly leases: Pick<RunnerLeases, "hold" | "noteError" | "release" | "takeLease">;
	readonly life: RunnerLife;
	readonly ends: Pick<RunnerEnds, "end">;
	readonly orphans: RunnerOrphans;
	readonly reconcile: RunnerReconcile;
}

export interface RunnerPasses {
	/** Each integration as this gateway last read it. */
	readonly seen: ReadonlyMap<string, StoredGithubRunners>;
	/** A pass over the integration, one at a time on this gateway, merged with those asked for while one runs. */
	serialPass(integrationId: string, prefetched?: StoredGithubRunners): Promise<number>;
	/** A pass in the background, for what no webhook tells of; the deployment is woken for the next, if that is soon. */
	kick(integrationId: string): void;
	/** Drops what this gateway keeps of an integration that has gone. */
	forgetCaches(integrationId: string): void;
	/**
	 * A sandbox made by `keyId` for an integration runs, or failed to start (`refused`: for want of room). A pass starts
	 * at once, so the runner is registered, or no more are made that would be refused too.
	 */
	moved(integrationId: string, keyId: string, sandboxId: string, refused: boolean): void;
	/** One pass over every integration, a few at a time; answers when the next is due, waiting for no slow one. */
	tick(): Promise<number | undefined>;
	/**
	 * Retires the integration: hidden and disabled at once, its runners ended, then its records gone. Answers whether it
	 * finished; when not, passes carry on until it has.
	 */
	retire(integrationId: string): Promise<boolean>;
}

export function createRunnerPasses(options: RunnerPassesOptions): RunnerPasses {
	const { store, now, log, background } = options;
	const { hold, noteError, release, takeLease } = options.leases;
	const { makeRunner, tend } = options.life;
	const { end } = options.ends;
	const { hasOrphan, sweepOrphans, sweepWhenDue } = options.orphans;
	const { reconcileDue } = options.reconcile;
	/**
	 * Each integration's passes on this gateway: the one running, and at most one waiting for it to finish. Every caller
	 * while one waits joins it, as it starts after their work was recorded and so does it too (`serialPass`).
	 */
	const passing = new Map<string, { running: Promise<number>; queued?: Promise<number> }>();
	/** The integrations whose pass outlasted its turn in a tick and is still going: later ticks leave them to it. */
	const outlasting = new Set<string>();
	/** When each integration last finished pruning expired ended jobs (`pruneEndedJobs`). */
	const prunedJobsAt = new Map<string, number>();
	/** When each integration's queue was last logged (`logQueue`). */
	const loggedQueueAt = new Map<string, number>();
	/** Each integration as this gateway last read it, refreshed by every tick: whom a sign of room may concern. */
	const seen = new Map<string, StoredGithubRunners>();
	/** The sandboxes refused for want of room since each integration's pass on this gateway began. */
	const refusals = new Map<string, Set<string>>();

	/**
	 * One JSON line a minute while jobs wait, beside `api.request`'s (`timing.ts`): what an operator alerts on for a
	 * stuck queue.
	 */
	function logQueue(integrationId: string, queued: readonly StoredGithubRunnerJob[]): void {
		const [oldest] = queued;
		if (oldest === undefined || now() - (loggedQueueAt.get(integrationId) ?? 0) < QUEUE_LOG_EVERY_MS) return;
		loggedQueueAt.set(integrationId, now());
		const waitedMs = Math.max(0, now() - oldest.queuedAt);
		const line = { event: "github_runners.queue", integration: integrationId, queued: queued.length, waitedMs };
		(options.logLine ?? console.log)(JSON.stringify(line));
	}

	function forgetCaches(integrationId: string): void {
		loggedQueueAt.delete(integrationId);
		options.apps.forget(integrationId);
		prunedJobsAt.delete(integrationId);
		options.orphans.forget(integrationId);
		seen.delete(integrationId);
	}

	/** Starts a reconcile when one is due, and a pass once it has recorded anything. */
	const startReconcile = (record: StoredGithubRunners) =>
		options.reconcile.startReconcile(record, () => serialPass(record.id));

	/** One pass over one integration, holding its lease only when work is due; answers when it wants the next. */
	async function pass(integrationId: string, prefetched?: StoredGithubRunners): Promise<number> {
		const t = now();
		const current = prefetched ?? (await store.githubRunners.get(integrationId));
		if (current === undefined) return t + IDLE_TICK_MS;
		seen.set(integrationId, current);
		// Another pass is under way: it does this one's work, and this one looks again soon.
		if (!leaseLapsed(current.lease, t)) return t + ACTIVE_TICK_MS;
		// When nothing on the record demands the lease, check active machines and jobs first so an idle integration
		// neither writes a lease nor reads pools/keys every minute. A second gateway still competes on `takeLease` the
		// moment anything is queued, running, retiring, unplaced, or found orphaned.
		const needsLeaseForRecord =
			current.retiringAt !== undefined ||
			current.making === true ||
			(current.backoff !== undefined && Object.keys(current.backoff).length > 0) ||
			(options.place !== undefined && current.pools.some((pool) => pool.poolId === undefined));
		if (!needsLeaseForRecord) {
			const [machines, jobs] = await Promise.all([
				store.githubRunnerMachines.list({ integrationId: current.id }),
				store.githubRunnerJobs.list({ integrationId: current.id }, { state: ACTIVE_JOB_STATES }),
			]);
			if (machines.length === 0 && jobs.length === 0) {
				if (t - (prunedJobsAt.get(current.id) ?? Number.NEGATIVE_INFINITY) >= JOB_PRUNE_EVERY_MS) {
					const removed = await store
						.pruneGithubRunnerJobs(current.id, t - ENDED_JOB_TTL_MS, JOB_PRUNE_BATCH)
						.catch(pruneFailed);
					if (removed < JOB_PRUNE_BATCH) prunedJobsAt.set(current.id, t);
				}
				const orphaned = await hasOrphan(current, t);
				if (reconcileDue(current, t)) {
					const principal = await options.principalOf(current.keyId);
					if (principal !== undefined) await startReconcile(current);
				}
				if (!orphaned) return now() + IDLE_TICK_MS;
			}
		}
		const taken = await takeLease(integrationId);
		// Another pass is under way: it does this one's work, and this one looks again soon.
		if (taken === undefined) {
			return now() + ((await store.githubRunners.get(integrationId)) === undefined ? IDLE_TICK_MS : ACTIVE_TICK_MS);
		}
		seen.set(integrationId, taken.record);
		refusals.set(integrationId, new Set());
		try {
			return await passHolding(taken.lease, taken.record);
		} catch (error) {
			if (!(error instanceof LeaseLost)) throw error;
			log(`[github-runners] ${error.message}; its pass stopped`);
			return now() + ACTIVE_TICK_MS;
		} finally {
			await release(taken.lease);
			seen.set(integrationId, taken.lease.record);
			if (taken.lease.signed === true) kick(integrationId);
		}
	}

	async function passHolding(lease: Lease, taken: StoredGithubRunners): Promise<number> {
		// Its kinds with no pool (kept before kinds were in pools, or whose pool went) are put in one first, so their
		// runners are made there.
		const record = taken.retiringAt === undefined && options.place !== undefined ? await options.place(taken) : taken;
		lease.record = record;
		const machines = await store.githubRunnerMachines.list({ integrationId: record.id });
		const t = now();

		// Retiring: end every runner, and every sandbox labelled as one (its record never written), then forget it.
		if (record.retiringAt !== undefined) {
			const remaining = new Set<string>();
			for (const machine of machines) {
				if (!(await end(lease, record, machine, "its integration was deleted"))) remaining.add(machine.id);
			}
			// Always sweep orphans unconditionally with `minAgeMs = 0` before forgetting a retiring integration.
			const orphansLeft = await sweepOrphans(lease, record, 0, remaining);
			if (remaining.size > 0 || orphansLeft > 0) return now() + ACTIVE_TICK_MS;
			await hold(lease);
			while ((await store.deleteGithubRunnerJobs({ integrationId: record.id }, JOB_PRUNE_BATCH)) >= JOB_PRUNE_BATCH) {
				await hold(lease);
			}
			await store.githubRunners.delete(record.id);
			forgetCaches(record.id);
			return now() + IDLE_TICK_MS;
		}

		const principal = await options.principalOf(record.keyId);
		const jobs = await store.githubRunnerJobs.list({ integrationId: record.id }, { state: ACTIVE_JOB_STATES });

		// Jobs: give up on queued ones GitHub has cancelled by now, and prune expired ended ones periodically in SQL.
		const activeJobs: StoredGithubRunnerJob[] = [];
		for (const job of jobs) {
			if (job.state === "queued" && t - job.queuedAt > QUEUED_JOB_TTL_MS) {
				const expired = await store.githubRunnerJobs.update(
					job.id,
					(current) =>
						current.state === "queued"
							? {
									...current,
									state: "completed",
									reason: "GitHub cancels a job queued a day",
									completedAt: t,
									updatedAt: t,
								}
							: undefined,
					job,
				);
				if (expired !== undefined) continue;
			}
			activeJobs.push(job);
		}
		if (t - (prunedJobsAt.get(record.id) ?? Number.NEGATIVE_INFINITY) >= JOB_PRUNE_EVERY_MS) {
			const cutoff = t - ENDED_JOB_TTL_MS;
			const removed = await store.pruneGithubRunnerJobs(record.id, cutoff, JOB_PRUNE_BATCH).catch(pruneFailed);
			if (removed < JOB_PRUNE_BATCH) prunedJobsAt.set(record.id, t);
		}
		activeJobs.sort((a, b) => a.queuedAt - b.queuedAt || a.jobId - b.jobId);
		logQueue(
			record.id,
			activeJobs.filter((job) => job.state === "queued" && job.pool !== undefined),
		);
		const queue = { record, activeJobs };

		// Runners: boot, register, time out, and notice ended jobs whose webhook never came.
		const tended = await tend(lease, record, machines, queue, principal, t);
		let { active } = tended;
		const { recordStale, starting } = tended;

		// Demand: a runner starting or waiting for each queued job, within the pool's limit, unless it waits for room.
		const hasQueued = activeJobs.some((job) => job.state === "queued");
		let fresh: StoredGithubRunners | undefined = lease.record;
		/** The runners this pass knows of, for the orphan sweep: those it listed, and those it makes. */
		const known = new Set(machines.map((machine) => machine.id));
		let live: StoredGithubRunnerMachine[] = machines;
		let plan: Plan = NOTHING_WANTED;
		if (hasQueued && principal !== undefined) {
			if (recordStale) {
				fresh = await store.githubRunners.get(record.id);
				if (fresh !== undefined) lease.record = fresh;
			}
			if (fresh?.enabled && fresh.retiringAt === undefined && fresh.installationId === undefined) active = true;
			else if (fresh?.enabled && fresh.retiringAt === undefined) {
				// Read again, now this pass has ended, registered and waited on some: a webhook may have moved any of them since
				// they were listed (a job given to one being ended, say), and each one not ending takes room in its pool.
				live = await store.githubRunnerMachines.list({ integrationId: record.id });
				const { pools } = fresh;
				const demands = demandsOf(fresh, activeJobs);
				const made = new Map<string, number>();
				/** Those whose create was refused or failed: not tried again this pass, should their wait not be written. */
				const gaveUp = new Set<string>();
				const next = () => {
					plan = nextRunner(
						{ queue, record: lease.record, pools, demands, live, made, gaveUp, refusals: refusals.get(record.id) },
						now(),
					);
					if (plan.active) active = true;
					return plan.next;
				};
				for (let first = next(); first !== undefined; first = next()) {
					const demand = demands.get(first.key);
					if (demand === undefined) break;
					const runner = await makeRunner(lease, demand.pool, demand.repository, principal, first.turn);
					if (runner === undefined) {
						gaveUp.add(first.key);
						continue;
					}
					// Counted at once, so the next one's room is the pool's room less this one.
					live.push(runner);
					known.add(runner.id);
					starting.add(hostsKey(demand.pool));
					made.set(first.key, (made.get(first.key) ?? 0) + 1);
				}
			}
		}
		// Waits nobody is waiting on go, so the next job is tried at once; and a sign no kind left can use is spent. A sign
		// that came since the turns were judged is another pass's work, whichever gateway recorded it.
		const judged = lease.record.backoff;
		const { wanting, retryAt } = plan;
		lease.leave = (current) => {
			const { backoff } = lease.record;
			const left = waitsLeft(current, { queue, live, backoff, judged, wanting, starting });
			if (left.signed) lease.signed = true;
			return left.record;
		};

		await sweepWhenDue(lease, lease.record, known, principal, t);
		if (fresh !== undefined && principal !== undefined) await startReconcile(lease.record);
		return Math.min(now() + (active ? ACTIVE_TICK_MS : IDLE_TICK_MS), Math.max(now(), retryAt));
	}

	/**
	 * A pass over the integration, one at a time on this gateway, merged: with none running it starts at once; with one
	 * running, the caller gets the pass queued to start once that one ends, made by the first such caller and joined by
	 * the rest. A queued pass reads the jobs and runners when it starts, after every caller's work was recorded, so it
	 * does all of theirs: a burst of webhooks makes at most one pass running and one waiting, not one each.
	 */
	function serialPass(integrationId: string, prefetched?: StoredGithubRunners): Promise<number> {
		const slot = passing.get(integrationId);
		if (slot === undefined) {
			const fresh: { running: Promise<number>; queued?: Promise<number> } = { running: Promise.resolve(0) };
			passing.set(integrationId, fresh);
			return runIn(fresh, integrationId, prefetched);
		}
		slot.queued ??= slot.running
			.catch(() => 0)
			.then(() => {
				slot.queued = undefined;
				return runIn(slot, integrationId);
			});
		return slot.queued;
	}

	/** Starts a pass as `slot`'s running one, and forgets the slot once it ends with none queued after it. */
	function runIn(
		slot: { running: Promise<number>; queued?: Promise<number> },
		integrationId: string,
		prefetched?: StoredGithubRunners,
	) {
		const running = pass(integrationId, prefetched);
		slot.running = running;
		const settle = () => {
			if (slot.running === running && slot.queued === undefined && passing.get(integrationId) === slot) {
				passing.delete(integrationId);
			}
		};
		running.then(settle, settle);
		return running;
	}

	/** Has the deployment woken for an integration's next pass, if that is before the next tick. */
	const wakeIfSoon = (due: number) => (due < now() + IDLE_TICK_MS ? options.wakeAt?.(due) : undefined);

	/** A pass in the background, for what no webhook tells of; the deployment is woken for the next, if that is soon. */
	function kick(integrationId: string): void {
		background(
			serialPass(integrationId)
				.then(wakeIfSoon)
				.catch((error: unknown) => log(`[github-runners] ${integrationId}: a pass failed: ${messageOf(error)}`)),
		);
	}

	/** An integration's pass in a tick, waited for no longer than `PASS_TURN_MS`: when its next is due. */
	async function passInTurn(record: StoredGithubRunners): Promise<number> {
		if (outlasting.has(record.id)) return now() + IDLE_TICK_MS;
		const running = serialPass(record.id, record).catch(async (error: unknown) => {
			await noteError(record, `a pass failed: ${messageOf(error)}`);
			return now() + ACTIVE_TICK_MS;
		});
		const turn = await bounded(() => running, PASS_TURN_MS);
		if (!turn.timedOut) return turn.value;
		outlasting.add(record.id);
		background(
			running.then((due) => {
				outlasting.delete(record.id);
				return wakeIfSoon(due);
			}),
		);
		return now() + IDLE_TICK_MS;
	}

	/** Ends every runner of an integration once, and forgets it when they have all gone. */
	async function retireNow(integrationId: string): Promise<boolean> {
		await serialPass(integrationId).catch((error: unknown) => {
			log(`[github-runners] retiring ${integrationId}: ${messageOf(error)}`);
		});
		return (await store.githubRunners.get(integrationId)) === undefined;
	}

	return {
		seen,
		serialPass,
		kick,
		forgetCaches,

		moved(integrationId, keyId, sandboxId, refused) {
			// Its label alone proves nothing: anyone who may write a sandbox may set it.
			if (seen.get(integrationId)?.keyId !== keyId) return;
			if (refused) refusals.get(integrationId)?.add(sandboxId);
			kick(integrationId);
		},

		async tick() {
			const records = await store.githubRunners.list();
			seen.clear();
			for (const record of records) seen.set(record.id, record);
			const dues = await inTurns(records, PASSES_AT_ONCE, passInTurn);
			return records.length > 0 ? Math.min(now() + IDLE_TICK_MS, ...dues) : undefined;
		},

		async retire(integrationId) {
			const t = now();
			const marked = await store.githubRunners.update(integrationId, (current) =>
				current.retiringAt === undefined ? { ...current, enabled: false, retiringAt: t, updatedAt: t } : current,
			);
			if (marked === undefined) return true;
			const done = await retireNow(integrationId);
			if (!done) await options.wakeAt?.(now() + ACTIVE_TICK_MS);
			return done;
		},
	};
}
