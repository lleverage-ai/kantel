/**
 * Runner integrations as the API answers them: their kinds, each kind's queue and runners and why its jobs wait, and the
 * jobs shown. It needs the records, and whether an integration's key is live, and keeps nothing.
 */
import type { computeSchema } from "@kantel/api";
import type { KeyPrincipal } from "../auth.ts";
import type { ComputeStore } from "../store.ts";
import {
	DEFAULT_MAX_RUNNERS,
	type RunnerPool,
	type StoredGithubRunnerJob,
	type StoredGithubRunners,
} from "./runner-records.ts";
import { held, hostsKey } from "./runner-room.ts";

/** How many ended jobs the list answers alongside every waiting and running job (matching the Runners page). */
export const ENDED_JOBS_SHOWN = 20;
/** Cap on the recent-jobs query so an unusually deep active queue stays bounded. */
const JOBS_LISTED = 200;

/** A kind as the integration's `pools` answer it: as a runner pool was answered, without its pool. */
export const poolView = (pool: RunnerPool): computeSchema.GithubRunnerPool => ({
	label: pool.label,
	template: pool.template,
	resources: { ...pool.resources },
	...(pool.hostLabels === undefined ? {} : { hostLabels: { ...pool.hostLabels } }),
	...(pool.environments === undefined ? {} : { environments: [...pool.environments] }),
	...(pool.maxRunners === undefined ? {} : { maxRunners: pool.maxRunners }),
	...(pool.timeoutMinutes === undefined ? {} : { timeoutMinutes: pool.timeoutMinutes }),
	...(pool.runnerCommand === undefined ? {} : { runnerCommand: pool.runnerCommand }),
	...(pool.repositories === undefined ? {} : { repositories: [...pool.repositories] }),
	...(pool.stickyDisks === undefined
		? {}
		: {
				stickyDisks: pool.stickyDisks.map((sticky) => ({
					disk: sticky.disk,
					path: sticky.path,
					...(sticky.commit === undefined
						? {}
						: {
								commit: {
									branches: [...sticky.commit.branches],
									...(sticky.commit.beforeCommit === undefined ? {} : { beforeCommit: sticky.commit.beforeCommit }),
								},
							}),
				})),
			}),
});

/** A kind of `integrationId` as its pool's `runners` answer it. */
export const kindView = (integrationId: string, kind: RunnerPool): computeSchema.GithubRunnerKind => ({
	integration: integrationId,
	...poolView(kind),
});

/** Why a kind's oldest queued job has no runner yet, in the order a pass comes to each reason. */
function whyWaiting(
	record: StoredGithubRunners,
	kind: RunnerPool,
	now: { readonly live: boolean; readonly runners: number; readonly starting: number },
): string | undefined {
	if (!record.enabled) return "Runners are paused";
	if (!now.live) return "The API key its runners act through was revoked: disconnect GitHub and connect it again";
	if (record.installationId === undefined) return `The App isn't installed on ${record.owner} yet`;
	const hosts = record.backoff?.[hostsKey(kind)];
	const wait =
		Object.entries(record.backoff ?? {}).find(([key]) => key === kind.label || key.startsWith(`${kind.label} `))?.[1] ??
		(held(hosts, kind, record.pools) ? hosts : undefined);
	if (wait !== undefined) return wait.reason;
	const most = kind.maxRunners ?? DEFAULT_MAX_RUNNERS;
	if (now.runners >= most) return `All ${most} of its runners are in use`;
	return now.starting > 0 ? "A runner is starting" : undefined;
}

export interface RunnerViewsOptions {
	readonly store: Pick<ComputeStore, "githubRunnerJobs" | "githubRunnerMachines" | "listRecentGithubRunnerJobs">;
	/** The key's principal while it is live (`liveKeyPrincipal`): what makes runners. */
	readonly principalOf: (keyId: string) => Promise<KeyPrincipal | undefined>;
}

export interface RunnerViews {
	/** The integration's view, with its pools' queues and runners (`status`) and optionally its shown jobs (`jobs`). */
	view(
		record: StoredGithubRunners,
		webhookUrl: string,
		status: boolean,
		includeJobs?: boolean,
	): Promise<computeSchema.GithubRunners>;
	jobs(integrationId: string): Promise<computeSchema.GithubRunnerJob[]>;
}

export function createRunnerViews(options: RunnerViewsOptions): RunnerViews {
	const { store } = options;

	/** Every waiting and running job, plus at most `ENDED_JOBS_SHOWN` newest ended jobs, newest first. */
	async function shownJobsFor(
		integrationId: string,
		knownActive?: readonly StoredGithubRunnerJob[],
	): Promise<computeSchema.GithubRunnerJob[]> {
		const active =
			knownActive ?? (await store.githubRunnerJobs.list({ integrationId }, { state: ["queued", "in_progress"] }));
		// Fetch only enough recent rows to cover any active jobs at the head plus the `ENDED_JOBS_SHOWN` ended ones.
		const recent = await store.listRecentGithubRunnerJobs(
			integrationId,
			Math.min(JOBS_LISTED, active.length + ENDED_JOBS_SHOWN),
		);
		const byId = new Map<string, StoredGithubRunnerJob>();
		for (const job of active) byId.set(job.id, job);
		let ended = 0;
		for (const job of recent) {
			if (job.state === "queued" || job.state === "in_progress") {
				byId.set(job.id, job);
			} else if (ended < ENDED_JOBS_SHOWN && !byId.has(job.id)) {
				byId.set(job.id, job);
				ended += 1;
			}
		}
		return [...byId.values()]
			.sort((a, b) => b.queuedAt - a.queuedAt || b.jobId - a.jobId)
			.map((job) => ({
				id: String(job.jobId),
				runId: job.runId,
				repository: job.repository,
				name: job.name,
				labels: [...job.labels],
				...(job.pool === undefined ? {} : { pool: job.pool }),
				state: job.state,
				...(job.conclusion === undefined ? {} : { conclusion: job.conclusion }),
				...(job.sandboxId === undefined ? {} : { sandboxId: job.sandboxId }),
				queuedAt: job.queuedAt,
				...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
				...(job.completedAt === undefined ? {} : { completedAt: job.completedAt }),
				...(job.reason === undefined ? {} : { reason: job.reason }),
			}));
	}

	return {
		async view(record, webhookUrl, status, includeJobs = false) {
			const needActive = status || includeJobs;
			const [activeJobs, machines, key] = needActive
				? await Promise.all([
						status && !includeJobs
							? store.githubRunnerJobs.list({ integrationId: record.id, state: "queued" })
							: store.githubRunnerJobs.list({ integrationId: record.id }, { state: ["queued", "in_progress"] }),
						status ? store.githubRunnerMachines.list({ integrationId: record.id }) : Promise.resolve([]),
						status ? options.principalOf(record.keyId) : Promise.resolve(undefined),
					])
				: [[], [], undefined];
			const pools = status
				? record.pools.map((pool) => {
						const queued = activeJobs
							.filter((job) => job.state === "queued" && job.pool === pool.label)
							.sort((a, b) => a.queuedAt - b.queuedAt);
						const mine = machines.filter((machine) => machine.pool === pool.label);
						const starting = mine.filter(
							(machine) => machine.state === "booting" || machine.state === "registering",
						).length;
						const oldest = queued[0];
						const waitingFor =
							oldest === undefined
								? undefined
								: whyWaiting(record, pool, {
										live: key !== undefined,
										runners: mine.filter((machine) => machine.state !== "ending").length,
										starting,
									});
						return {
							label: pool.label,
							...(pool.poolId === undefined ? {} : { poolId: pool.poolId }),
							queued: queued.length,
							starting,
							idle: mine.filter((machine) => machine.state === "idle").length,
							busy: mine.filter((machine) => machine.state === "busy").length,
							...(oldest === undefined ? {} : { waitingSince: oldest.queuedAt }),
							...(waitingFor === undefined ? {} : { waitingFor }),
						};
					})
				: undefined;
			const jobs = includeJobs ? await shownJobsFor(record.id, activeJobs) : undefined;
			return {
				id: record.id,
				accountId: record.accountId,
				name: record.name,
				appId: record.appId,
				owner: record.owner,
				scope: record.scope,
				...(record.runnerGroupId === undefined ? {} : { runnerGroupId: record.runnerGroupId }),
				...(record.repositories === undefined ? {} : { repositories: [...record.repositories] }),
				pools: record.pools.map(poolView),
				enabled: record.enabled,
				webhookUrl,
				...(record.installationId === undefined ? {} : { installationId: record.installationId }),
				...(record.lastWebhookAt === undefined ? {} : { lastWebhookAt: record.lastWebhookAt }),
				...(record.lastError === undefined ? {} : { lastError: record.lastError }),
				...(pools === undefined ? {} : { status: pools }),
				...(jobs === undefined ? {} : { jobs }),
				createdAt: record.createdAt,
				updatedAt: record.updatedAt,
			};
		},

		async jobs(integrationId) {
			return shownJobsFor(integrationId);
		},
	};
}
