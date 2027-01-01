/**
 * The runner integrations' queues compared with GitHub's, for webhooks that never came: jobs queued there that aren't
 * known here, jobs known here that have moved on there, and failed deliveries to be sent again. It needs the records, the
 * integration's App, and what a job's end does (`runner-jobs.ts`), and remembers which integrations it is at here. The
 * pass that starts one hands it the pass to run after (`again`): it holds no lease and never delays a pass.
 */

import type { ComputeStore } from "../store.ts";
import { messageOf } from "../util.ts";
import type { GithubApp } from "./github-app.ts";
import type { RunnerApps } from "./runner-apps.ts";
import type { RunnerJobs } from "./runner-jobs.ts";
import {
	ACTIVE_JOB_STATES,
	ACTIVE_TICK_MS,
	isKantelRunner,
	JOB_CHECK_EVERY_MS,
	jobRecordId,
	ownedBy,
	poolFor,
	poolServes,
	QUEUED_JOB_TTL_MS,
	registeredBy,
	type StoredGithubRunnerJob,
	type StoredGithubRunners,
} from "./runner-records.ts";

/** How often a pass reconciles the integration's queue with GitHub's (`reconcile`). */
export const RECONCILE_EVERY_MS = 5 * 60_000;
/** How old a stored `queued` job must be before reconciling checks GitHub when it is absent from the queued list. */
export const STALE_QUEUED_CHECK_MS = 2 * 60_000;
/** The most missing `queued` jobs one reconcile checks individually against GitHub. */
const STALE_QUEUED_CHECKS_PER_RECONCILE = 25;
/** The most failed deliveries one reconcile asks GitHub to send again. */
const REDELIVERIES_PER_RECONCILE = 20;

export interface RunnerReconcileOptions {
	readonly store: Pick<ComputeStore, "githubRunners" | "githubRunnerJobs" | "githubRunnerMachines">;
	readonly now: () => number;
	readonly log: (message: string) => void;
	readonly wakeAt?: (at: number) => Promise<void> | void;
	readonly background: (work: Promise<unknown>) => void;
	readonly apps: Pick<RunnerApps, "appOf">;
	readonly jobs: Pick<RunnerJobs, "completeJob" | "markMachineBusy">;
}

export interface RunnerReconcile {
	/** Whether one is due at `t`, and none is under way here. */
	reconcileDue(current: StoredGithubRunners, t: number): boolean;
	/** Starts one in the background, when it is due; `again` runs a pass, once it has recorded anything. */
	startReconcile(record: StoredGithubRunners, again: () => Promise<unknown>): Promise<void>;
}

export function createRunnerReconcile(options: RunnerReconcileOptions): RunnerReconcile {
	const { store, now, log, background } = options;
	const { appOf } = options.apps;
	const { completeJob, markMachineBusy } = options.jobs;
	/** Integrations whose reconcile with GitHub runs on this gateway now (`startReconcile`). */
	const reconciling = new Set<string>();

	const reconcileDue = (current: StoredGithubRunners, t: number): boolean =>
		current.enabled && current.pools.length > 0 && !reconciling.has(current.id) && (current.reconcileAt ?? 0) <= t;

	/**
	 * Starts a reconcile of the integration's queue with GitHub's (`reconcileNow`) in the background, when one is due: at
	 * most one every `RECONCILE_EVERY_MS` across gateways (claimed on the record, `reconcileAt`), and one at a time here.
	 * It holds no lease and never delays a pass: it only records jobs, as a webhook does, then asks for a pass.
	 */
	async function startReconcile(record: StoredGithubRunners, again: () => Promise<unknown>): Promise<void> {
		if (!record.enabled || record.retiringAt !== undefined || record.pools.length === 0) return;
		if (reconciling.has(record.id)) return;
		const t = now();
		if ((record.reconcileAt ?? 0) > t) return;
		// Due again in `RECONCILE_EVERY_MS` however this one ends, so a failing one isn't tried on every pass.
		const claimed = await store.githubRunners
			.update(record.id, (current) =>
				(current.reconcileAt ?? 0) > t ? undefined : { ...current, reconcileAt: t + RECONCILE_EVERY_MS },
			)
			.catch(() => undefined);
		if (claimed === undefined) return;
		reconciling.add(record.id);
		background(
			reconcileNow(claimed)
				.then(async (recorded) => {
					if (recorded === 0) return;
					await options.wakeAt?.(now() + ACTIVE_TICK_MS);
					await again();
				})
				.catch((error: unknown) =>
					log(`[github-runners] ${record.id}: reconciling with GitHub failed: ${messageOf(error)}`),
				)
				.finally(() => reconciling.delete(record.id)),
		);
	}

	/**
	 * Reconciles the integration's queue with GitHub's: records each job GitHub has queued in a repository it serves, that
	 * one of its kinds takes, and that it has no record of, as the job's `queued` webhook would have; then asks GitHub to
	 * send again the App's failed `workflow_job` deliveries of its installation, each once. The installation, until a
	 * webhook has bound it, is the configured owner's, as GitHub's App API says. Answers how many jobs it recorded. A
	 * failure (GitHub away, its rate limit low) is logged, and waits for the next.
	 */
	async function reconcileNow(record: StoredGithubRunners): Promise<number> {
		const app = await appOf(record);
		let installationId = record.installationId;
		if (installationId === undefined) {
			const found = await app.findInstallation(record.owner);
			if (found === undefined) return 0;
			// Bound as the owner's own delivery binds it, unless one did meanwhile, and only while the App and owner are
			// still those it was found through: changing either clears the installation, and this one isn't theirs.
			const unchanged = (current: StoredGithubRunners) =>
				current.retiringAt === undefined &&
				current.appId === record.appId &&
				current.owner.toLowerCase() === record.owner.toLowerCase();
			const bound = await store.githubRunners.update(record.id, (current) =>
				current.installationId === undefined && unchanged(current) ? { ...current, installationId: found } : undefined,
			);
			const latest = bound ?? (await store.githubRunners.get(record.id));
			if (latest === undefined || !unchanged(latest) || latest.installationId === undefined) return 0;
			installationId = latest.installationId;
			log(`[github-runners] ${record.id}: its App's installation on ${record.owner} is ${installationId}`);
		}
		const installation = installationId;
		let recorded = 0;
		const queuedByRepo = new Map<string, Set<number>>();
		try {
			const served = (repository: string) =>
				ownedBy(record, repository) &&
				(record.repositories === undefined ||
					record.repositories.some((name) => name.toLowerCase() === repository.toLowerCase())) &&
				record.pools.some((kind) => poolServes(kind, repository));
			const repositories = (record.repositories ?? (await app.listRepositories(installation))).filter(served);
			for (const repository of repositories) {
				const githubQueued = await app.queuedJobs(installation, repository);
				const githubQueuedIds = new Set<number>();
				for (const job of githubQueued) {
					githubQueuedIds.add(job.id);
					// As a `queued` delivery is judged: a kind with its labels that serves its repository.
					const kind = poolFor(record.pools, job.labels);
					if (kind === undefined || !poolServes(kind, repository)) continue;
					const id = jobRecordId(record.id, job.id);
					if ((await store.githubRunnerJobs.get(id)) !== undefined) continue;
					const at = now();
					const inserted = await store.githubRunnerJobs.insert({
						id,
						integrationId: record.id,
						accountId: record.accountId,
						jobId: job.id,
						runId: job.runId,
						repository,
						name: job.name,
						labels: job.labels,
						pool: kind.label,
						installationId: installation,
						state: "queued",
						reason: "No webhook told of it: found queued on GitHub",
						// When GitHub queued it, so it is served in its turn and given up on when GitHub gives up on it.
						queuedAt: Math.min(at, job.createdAt ?? at),
						updatedAt: at,
					});
					if (!inserted) continue;
					// Retired while it was recorded: its retirement may have deleted the jobs before this one landed.
					const after = await store.githubRunners.get(record.id);
					if (after === undefined || after.retiringAt !== undefined) {
						await store.githubRunnerJobs.delete(id);
						return recorded;
					}
					recorded++;
					log(
						`[github-runners] ${record.id}: job ${job.id} of ${repository} is queued on GitHub with no webhook; recorded`,
					);
				}
				queuedByRepo.set(repository.toLowerCase(), githubQueuedIds);
			}
		} catch (error) {
			log(`[github-runners] ${record.id}: reconciling with GitHub stopped: ${messageOf(error)}`);
		}
		// Verify stored `queued` jobs absent from GitHub's queued list (e.g. missed `in_progress`/`completed` webhooks) and
		// `in_progress` jobs with no busy Kantel machine across all served repositories that were read cleanly, ordered
		// globally by least-recently checked (`reconciledAt`) so no repository can starve another of the shared budget.
		if (queuedByRepo.size > 0) recorded += await checkStale(record, app, installation, queuedByRepo);
		await redeliverFailed(record, app, installation);
		return recorded;
	}

	/** Moves on the jobs known here that GitHub's word shows have moved on there; answers how many. */
	async function checkStale(
		record: StoredGithubRunners,
		app: GithubApp,
		installation: number,
		queuedByRepo: ReadonlyMap<string, ReadonlySet<number>>,
	): Promise<number> {
		let recorded = 0;
		try {
			const [allJobs, allMachines] = await Promise.all([
				store.githubRunnerJobs.list({ integrationId: record.id }, { state: ACTIVE_JOB_STATES }),
				store.githubRunnerMachines.list({ integrationId: record.id }),
			]);
			const busyMachines = new Set(
				allMachines.filter((machine) => machine.state === "busy").map((machine) => machine.id),
			);
			const checkAt = now();
			const checkedAt = (job: StoredGithubRunnerJob) =>
				job.reconciledAt ?? (job.state === "in_progress" ? job.updatedAt : job.queuedAt);
			const candidates = allJobs
				.filter((job) => {
					const githubQueuedIds = queuedByRepo.get(job.repository.toLowerCase());
					if (githubQueuedIds === undefined) return false;
					if (job.installationId !== undefined && job.installationId !== installation) return false;
					if (job.state === "queued") {
						return !githubQueuedIds.has(job.jobId) && checkAt - job.queuedAt >= STALE_QUEUED_CHECK_MS;
					}
					if (job.state === "in_progress") {
						return (
							(job.sandboxId === undefined || !busyMachines.has(job.sandboxId)) &&
							checkAt - (job.reconciledAt ?? job.updatedAt) >= JOB_CHECK_EVERY_MS
						);
					}
					return false;
				})
				.sort((a, b) => checkedAt(a) - checkedAt(b) || a.jobId - b.jobId)
				.slice(0, STALE_QUEUED_CHECKS_PER_RECONCILE);
			for (const candidate of candidates) {
				const status = await app.getJob(installation, candidate.repository, candidate.jobId);
				const at = now();
				if (status !== undefined && status.status === "queued") {
					await store.githubRunnerJobs.update(candidate.id, (current) =>
						current.state === "queued" ? { ...current, reconciledAt: at } : undefined,
					);
					continue;
				}
				const found = isKantelRunner(status?.runnerName)
					? await store.githubRunnerMachines.get(status.runnerName)
					: undefined;
				const machine =
					found !== undefined &&
					registeredBy(found, record.id, installation, candidate.repository) &&
					(status?.runnerId === undefined || found.runnerId === undefined || status.runnerId === found.runnerId)
						? found
						: undefined;
				if (status === undefined || status.status === "completed") {
					const completed = await completeJob(
						record,
						candidate.jobId,
						status?.conclusion,
						machine?.id,
						installation,
						status === undefined
							? undefined
							: {
									runId: status.runId ?? candidate.runId,
									repository: candidate.repository,
									...(status.runnerId === undefined ? {} : { runnerId: status.runnerId }),
								},
						status === undefined
							? "No longer exists on GitHub (missed webhook)"
							: "Completed on GitHub (missed webhook)",
					);
					if (completed.updated) {
						recorded++;
						log(
							`[github-runners] ${record.id}: stale ${candidate.state} job ${candidate.jobId} of ${candidate.repository} is ${status?.status ?? "gone"} on GitHub; marked completed`,
						);
					}
				} else if (status.status === "in_progress") {
					const updated = await store.githubRunnerJobs.update(candidate.id, (current) => {
						if (current.installationId !== undefined && current.installationId !== installation) return undefined;
						if (current.state === "queued") {
							return {
								...current,
								state: "in_progress",
								...(machine === undefined ? {} : { sandboxId: machine.id }),
								startedAt: at,
								reconciledAt: at,
								reason: "Started on GitHub (missed webhook)",
								updatedAt: at,
							};
						}
						if (current.state === "in_progress") {
							return {
								...current,
								...(machine !== undefined && current.sandboxId === undefined ? { sandboxId: machine.id } : {}),
								reconciledAt: at,
								updatedAt: at,
							};
						}
						return undefined;
					});
					if (machine !== undefined && updated?.state === "in_progress") {
						await markMachineBusy(machine.id, candidate.jobId, at);
						busyMachines.add(machine.id);
					}
					if (updated !== undefined && (candidate.state === "queued" || machine !== undefined)) {
						recorded++;
						log(
							`[github-runners] ${record.id}: stale ${candidate.state} job ${candidate.jobId} of ${candidate.repository} is in_progress on GitHub${machine === undefined ? "" : ` (runner ${machine.id})`}`,
						);
					}
				} else {
					await store.githubRunnerJobs.update(candidate.id, (current) =>
						current.state === candidate.state ? { ...current, reconciledAt: at } : undefined,
					);
				}
			}
		} catch (error) {
			log(`[github-runners] ${record.id}: reconciling stale jobs stopped: ${messageOf(error)}`);
		}
		return recorded;
	}

	/** Asks GitHub to send the App's failed `workflow_job` deliveries of the installation again, each once. */
	async function redeliverFailed(record: StoredGithubRunners, app: GithubApp, installation: number): Promise<void> {
		try {
			const t = now();
			const asked = record.redelivered ?? {};
			const failed = (await app.failedDeliveries(t - QUEUED_JOB_TTL_MS))
				.filter(
					(delivery) =>
						delivery.event === "workflow_job" &&
						delivery.installationId === installation &&
						asked[delivery.guid] === undefined,
				)
				.slice(0, REDELIVERIES_PER_RECONCILE);
			if (failed.length > 0) {
				for (const delivery of failed) {
					// Noted just before it is asked, so each is sent again once (a redelivery that fails too is left, and its job
					// is found queued on GitHub instead), and one never asked, as an earlier ask failed, stays due.
					await store.githubRunners.update(record.id, (current) => {
						const kept = Object.fromEntries(
							Object.entries(current.redelivered ?? {}).filter(([, at]) => t - at < QUEUED_JOB_TTL_MS),
						);
						kept[delivery.guid] = t;
						return { ...current, redelivered: kept };
					});
					await app.redeliver(delivery.id);
					log(`[github-runners] ${record.id}: asked GitHub to send failed delivery ${delivery.guid} again`);
				}
			}
		} catch (error) {
			log(`[github-runners] ${record.id}: sending failed deliveries again stopped: ${messageOf(error)}`);
		}
	}

	return { reconcileDue, startReconcile };
}
