/**
 * What GitHub's word on a job does to its record and to the runner that took it, whoever heard it: a webhook, a pass that
 * asked, or a reconcile. Only marks: a runner marked to end is ended by the pass that holds the integration's lease
 * (`runner-ends.ts`). It needs the jobs' and runners' records and the clock, and keeps nothing.
 */

import type { ComputeStore } from "../store.ts";
import { jobRecordId, type StoredGithubRunnerMachine, type StoredGithubRunners } from "./runner-records.ts";

export interface RunnerJobsOptions {
	readonly store: Pick<ComputeStore, "githubRunnerJobs" | "githubRunnerMachines">;
	readonly now: () => number;
}

/** The run of a job that completed, and GitHub's ID of the runner that ran it. */
interface JobRun {
	readonly runId: number;
	readonly repository: string;
	readonly runnerId?: number;
}

export interface RunnerJobs {
	/** Marks a runner to end, once. Answers its record when it changed anything. */
	markEnding(
		machineId: string,
		why: string,
		extra?: {
			readonly tookJob?: boolean;
			readonly unused?: boolean;
			readonly commit?: StoredGithubRunnerMachine["commit"];
		},
		from?: StoredGithubRunnerMachine["state"],
		expected?: StoredGithubRunnerMachine,
	): Promise<StoredGithubRunnerMachine | undefined>;
	/** Marks a registered runner busy with `jobId`. Answers whether its record changed. */
	markMachineBusy(machineId: string, jobId: number, at: number, expected?: StoredGithubRunnerMachine): Promise<boolean>;
	/** Marks a runner of `record` to end because its job completed. Answers its record when it changed. */
	endMachineForJob(
		record: StoredGithubRunners,
		machine: StoredGithubRunnerMachine,
		conclusion: string | undefined,
		run?: JobRun,
	): Promise<StoredGithubRunnerMachine | undefined>;
	/** Marks a job ended, and its runner to end. */
	completeJob(
		record: StoredGithubRunners,
		jobId: number,
		conclusion: string | undefined,
		runnerName: string | undefined,
		installationId?: number,
		run?: JobRun,
		reason?: string,
		knownMachine?: StoredGithubRunnerMachine,
	): Promise<{ readonly updated: boolean; readonly machine?: StoredGithubRunnerMachine }>;
}

/** A runner without the wait of an end it is no longer in: a new end starts with its first try. */
function withoutEndWait(machine: StoredGithubRunnerMachine): StoredGithubRunnerMachine {
	const { endFailures: _failures, endRetryAt: _retry, ...rest } = machine;
	return rest;
}

export function createRunnerJobs(options: RunnerJobsOptions): RunnerJobs {
	const { store, now } = options;

	/**
	 * Marks a runner to end, once: all a webhook does. The pass that holds the integration's lease does the ending (`end`),
	 * so a runner is never ended while that pass is registering it. Answers the updated record when it changed anything,
	 * or `undefined` when it was missing, moved out of `from`, or was already `ending` with nothing new to note.
	 */
	async function markEnding(
		machineId: string,
		why: string,
		extra: {
			readonly tookJob?: boolean;
			readonly unused?: boolean;
			readonly commit?: StoredGithubRunnerMachine["commit"];
		} = {},
		/** The state the decision to end it was made on: one that has moved on since is left as it is. */
		from?: StoredGithubRunnerMachine["state"],
		expected?: StoredGithubRunnerMachine,
	): Promise<StoredGithubRunnerMachine | undefined> {
		const t = now();
		return store.githubRunnerMachines.update(
			machineId,
			(current) => {
				if (from !== undefined && current.state !== from) return undefined;
				if (current.state === "ending") {
					// Its disks are committed only by an end that began with its job's success, never by one already under way.
					return extra.tookJob === true && current.tookJob !== true ? { ...current, tookJob: true } : undefined;
				}
				// For want of a job, only a runner still idle: one that took a job meanwhile is left be.
				if (extra.unused === true && current.state !== "idle") return undefined;
				return {
					...withoutEndWait(current),
					state: "ending",
					endingAt: t,
					endReason: why,
					...(extra.tookJob === true ? { tookJob: true } : {}),
					...(extra.unused === true ? { unused: true } : {}),
					...(extra.commit === undefined ? {} : { commit: extra.commit }),
					updatedAt: t,
				};
			},
			expected,
		);
	}

	/**
	 * Marks a registered runner busy with `jobId`, rescuing one being ended only for want of a job. Answers whether the
	 * machine record changed.
	 */
	async function markMachineBusy(
		machineId: string,
		jobId: number,
		at: number,
		expected?: StoredGithubRunnerMachine,
	): Promise<boolean> {
		const updated = await store.githubRunnerMachines.update(
			machineId,
			(current) => {
				const busy = { state: "busy" as const, tookJob: true, jobId, busyAt: at, updatedAt: at };
				if (current.state !== "ending") {
					if (current.state === "busy" && current.jobId === jobId && current.tookJob === true) return undefined;
					return { ...current, ...busy };
				}
				// Being ended only for want of a job, and not yet off GitHub: the job keeps it, and the end's waits go with it.
				if (current.unused === true && current.unregistered !== true) {
					const {
						unused: _unused,
						endingAt: _at,
						endReason: _why,
						endFailures: _failures,
						endRetryAt: _retry,
						...rest
					} = current;
					return { ...rest, ...busy };
				}
				if (current.tookJob === true) return undefined;
				return { ...current, tookJob: true };
			},
			expected,
		);
		return updated !== undefined;
	}

	/**
	 * Marks a runner of `record` to end because its job completed, noting sticky-disk commit eligibility only when
	 * GitHub's signed/API runner ID matches the runner it registered. Answers the updated machine if it changed.
	 */
	async function endMachineForJob(
		record: StoredGithubRunners,
		machine: StoredGithubRunnerMachine,
		conclusion: string | undefined,
		run?: JobRun,
	): Promise<StoredGithubRunnerMachine | undefined> {
		if (machine.integrationId !== record.id) return undefined;
		const pool = machine.poolConfig ?? record.pools.find((candidate) => candidate.label === machine.pool);
		const commits =
			conclusion === "success" &&
			run !== undefined &&
			run.runnerId !== undefined &&
			run.runnerId === machine.runnerId &&
			pool?.stickyDisks?.some((sticky) => sticky.commit !== undefined) === true;
		return markEnding(
			machine.id,
			"its job ended",
			{
				tookJob: true,
				...(commits ? { commit: { runId: run.runId, repository: run.repository } } : {}),
			},
			undefined,
			machine,
		);
	}

	/**
	 * Marks a job ended, and its runner to end (which the next pass does). Its sticky disks are to be committed only for
	 * a job that succeeded on that very runner: GitHub's ID for the runner that ran it (`run.runnerId`, from a signed
	 * delivery or GitHub's API) is the one it registered, since anyone able to register a runner where the job could run
	 * may give theirs the same name.
	 */
	async function completeJob(
		record: StoredGithubRunners,
		jobId: number,
		conclusion: string | undefined,
		runnerName: string | undefined,
		/** The installation a delivery came from: a job another installation recorded is left as it is. */
		installationId?: number,
		run?: JobRun,
		reason?: string,
		knownMachine?: StoredGithubRunnerMachine,
	): Promise<{ readonly updated: boolean; readonly machine?: StoredGithubRunnerMachine }> {
		const t = now();
		const updated = await store.githubRunnerJobs.update(jobRecordId(record.id, jobId), (current) =>
			current.state === "completed" ||
			(installationId !== undefined &&
				current.installationId !== undefined &&
				current.installationId !== installationId)
				? undefined
				: {
						...current,
						state: "completed",
						...(conclusion === undefined ? {} : { conclusion }),
						...(runnerName === undefined ? {} : { sandboxId: runnerName }),
						...(reason === undefined ? {} : { reason }),
						completedAt: t,
						updatedAt: t,
					},
		);
		if (runnerName === undefined) return { updated: updated !== undefined };
		const machine = knownMachine ?? (await store.githubRunnerMachines.get(runnerName));
		if (machine === undefined) return { updated: updated !== undefined };
		const ended = await endMachineForJob(record, machine, conclusion, run);
		return { updated: updated !== undefined, ...(ended === undefined ? {} : { machine: ended }) };
	}

	return { markEnding, markMachineBusy, endMachineForJob, completeJob };
}
