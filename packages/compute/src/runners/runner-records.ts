/**
 * What the GitHub runner broker (`github-runners.ts`) keeps, and what its records say on their own: an integration with
 * its runner kinds, the jobs it was told of and the runners it made; which kind takes a job, and whose a repository or a
 * runner is. Also the few names and times more than one part of the broker goes by. It needs nothing.
 */
import type { computeSchema } from "@kantel/api";
import type { SealedValue } from "../secrets.ts";
import type { Collection } from "../store.ts";
import { randomId } from "../util.ts";
import type { RunnerScope } from "./github-app.ts";
import type { StoredWait, Turn } from "./runner-room.ts";

/** The sandbox label that marks a runner, with its integration's ID as the value. */
export const RUNNER_LABEL = "kantel.dev/github-runners";
/** The sandbox label with the pool's label. */
export const RUNNER_POOL_LABEL = "kantel.dev/github-runner-pool";
export const DEFAULT_MAX_RUNNERS = 20;
/** How often a busy runner's job is asked of GitHub, for a `completed` webhook that never came. */
export const JOB_CHECK_EVERY_MS = 5 * 60_000;
/** How long a queued job is kept waiting: GitHub cancels one that waits a day. */
export const QUEUED_JOB_TTL_MS = 24 * 3_600_000;
/** Job states a live runner pass or reconcile acts on: ended jobs (`completed`, `ignored`) are never scanned per pass. */
export const ACTIVE_JOB_STATES: readonly computeSchema.GithubRunnerJobState[] = ["queued", "in_progress"];
/** How often a pass runs while a pool has work (queued jobs, runners booting): the deployment is woken for it. */
export const ACTIVE_TICK_MS = 5_000;
/** How long a pass leaves between them when nothing is waiting: runners running jobs are checked on this often. */
export const IDLE_TICK_MS = 60_000;
/** The labels a runner always has besides its pool's: GitHub's default self-hosted labels. */
const DEFAULT_RUNNER_LABELS = ["self-hosted", "linux", "x64"] as const;

/**
 * A runner kind as it is kept and read: `computeSchema.GithubRunnerPool` (the API's runner pool, its name before kinds
 * lived in pools), with the pool it is in, read-only through and through.
 */
export interface RunnerPool {
	/**
	 * The pool its runners are made in: an account's pool, or for an account on the deployment's shared hosts one of
	 * the deployment's. Absent from one kept before kinds were in pools, until it is placed (`GithubRunnersOptions.place`).
	 */
	readonly poolId?: string;
	readonly label: string;
	readonly template: string;
	readonly resources: { readonly vcpus: number; readonly memoryMb: number; readonly diskGb?: number };
	readonly hostLabels?: { readonly [key: string]: string };
	readonly environments?: readonly string[];
	readonly maxRunners?: number;
	readonly timeoutMinutes?: number;
	readonly runnerCommand?: string;
	readonly stickyDisks?: readonly RunnerStickyDisk[];
	/** Only jobs of these repositories (`owner/name`) get its runners. Absent: any the integration serves. */
	readonly repositories?: readonly string[];
}

/** A pool's sticky disk, and when a runner's copy of it is committed. */
export interface RunnerStickyDisk {
	readonly disk: string;
	readonly path: string;
	readonly commit?: { readonly branches: readonly string[]; readonly beforeCommit?: string };
}

export interface StoredGithubRunners {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly appId: number;
	readonly owner: string;
	readonly scope: computeSchema.GithubRunnersScope;
	readonly runnerGroupId?: number;
	readonly repositories?: readonly string[];
	/** Its runner kinds, in whichever of the account's pools each is. */
	readonly pools: readonly RunnerPool[];
	readonly enabled: boolean;
	/** The API key its runners act through. */
	readonly keyId: string;
	/** Sealed at `sealedAt("githubRunners", id, "privateKey")`. Never answered. */
	readonly privateKey: SealedValue;
	/** Sealed at `sealedAt("githubRunners", id, "webhookSecret")`. Answered once, as it is made. */
	readonly webhookSecret: SealedValue;
	/** SHA-256 of the code GitHub gave its App's key for, once: how a retry of that exchange is told (`finishGithubApp`). */
	readonly codeHash?: string;
	/** When `webhookSecret` last replaced another; absent, it is the first. */
	readonly webhookSecretAt?: number;
	readonly installationId?: number;
	readonly lastWebhookAt?: number;
	readonly lastError?: { readonly at: number; readonly message: string };
	/**
	 * What waits before a runner is made again, and why: the kinds of a set of hosts with no room (`hostsKey`, with
	 * `room`), and a kind that fails for a reason of its own (`demandKey`).
	 */
	readonly backoff?: { readonly [key: string]: StoredWait };
	/** Runners it made may not be placed yet: a sign of room now is kept, as one of them may yet be refused. */
	readonly making?: boolean;
	/** The gateway running its pass, until when. */
	readonly lease?: { readonly owner: string; readonly until: number };
	/** When its queue is next reconciled with GitHub's (`startReconcile`); absent, after the next pass. */
	readonly reconcileAt?: number;
	/** Failed deliveries a reconcile asked GitHub to send again, by GUID, with when: each is asked once. */
	readonly redelivered?: { readonly [guid: string]: number };
	/** When it was deleted: hidden from then, and kept until its runners have ended. */
	readonly retiringAt?: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

/** A job a webhook told of; its ID is `<integration>:<GitHub's job ID>`. */
export interface StoredGithubRunnerJob {
	readonly id: string;
	readonly integrationId: string;
	readonly accountId: string;
	readonly jobId: number;
	readonly runId: number;
	readonly repository: string;
	readonly name: string;
	readonly labels: readonly string[];
	readonly pool?: string;
	/** The App installation whose delivery recorded it: only that installation's deliveries move it on. */
	readonly installationId?: number;
	readonly state: computeSchema.GithubRunnerJobState;
	readonly conclusion?: string;
	readonly sandboxId?: string;
	readonly queuedAt: number;
	readonly startedAt?: number;
	readonly completedAt?: number;
	/** When reconciling last checked this job individually against GitHub (`app.getJob`), for fair scheduling across repos. */
	readonly reconciledAt?: number;
	readonly reason?: string;
	readonly updatedAt: number;
}

/**
 * A runner: its ID is its sandbox's. `booting` until its sandbox runs; `registering` while a pass asks GitHub for its
 * configuration and starts it; `idle` once started, until GitHub gives it a job (`busy`); `ending` while its sandbox and
 * its runner on GitHub are removed.
 */
export interface StoredGithubRunnerMachine {
	readonly id: string;
	readonly integrationId: string;
	readonly accountId: string;
	readonly pool: string;
	/**
	 * Its pool as it was made: what it registers and starts with, so changing or removing the pool changes new runners,
	 * never this one.
	 */
	readonly poolConfig?: RunnerPool;
	/** Its runner's command, once started: a runner whose command has ended is no longer waiting for a job. */
	readonly commandId?: string;
	/**
	 * Ending only because no job came: taking it off GitHub must come first, and if GitHub gave it a job meanwhile (its
	 * `in_progress`, or a refused removal) it isn't ended after all.
	 */
	readonly unused?: boolean;
	readonly state: "booting" | "registering" | "idle" | "busy" | "ending";
	readonly runnerId?: number;
	/**
	 * Where it was registered (or was being registered): kept with the runner, so taking it off GitHub goes there however
	 * the integration has changed since.
	 */
	readonly registration?: { readonly installationId: number; readonly scope: RunnerScope };
	/** What it was made on, as its hosts' room was then. */
	readonly turn?: Turn;
	/** The repository it is for, for a repository-scoped integration: chosen when it is made. */
	readonly repository?: string;
	readonly jobId?: number;
	readonly createdAt: number;
	readonly claimedAt?: number;
	readonly readyAt?: number;
	readonly busyAt?: number;
	readonly checkedAt?: number;
	/** It took a job: GitHub removes an ephemeral runner itself once its job ends. */
	readonly tookJob?: boolean;
	/**
	 * Its job succeeded on it (GitHub's runner ID for the job is `runnerId`) and its pool commits sticky disks: the run to
	 * check before its copies are committed, once.
	 */
	readonly commit?: { readonly runId: number; readonly repository: string; readonly done?: boolean };
	/** Ending: since when, why, and whether its runner is gone from GitHub. */
	readonly endingAt?: number;
	readonly endReason?: string;
	/**
	 * Ending, and a step of it failed (its sandbox on a host that can't be reached, say): how many times in a row, and
	 * when it is tried again. Passes leave it until then (`endRetryDelay`).
	 */
	readonly endFailures?: number;
	readonly endRetryAt?: number;
	readonly unregistered?: boolean;
	readonly expiresAt: number;
	readonly updatedAt: number;
}

export interface GithubRunnersStore {
	readonly githubRunners: Collection<StoredGithubRunners>;
	readonly githubRunnerJobs: Collection<StoredGithubRunnerJob>;
	readonly githubRunnerMachines: Collection<StoredGithubRunnerMachine>;
}

/** Whether a job's labels pick `pool`: they name its label, and the runner has every one of them. */
export function poolFor(pools: readonly RunnerPool[], labels: readonly string[]): RunnerPool | undefined {
	const asked = labels.map((label) => label.toLowerCase());
	return pools.find((pool) => {
		const has = new Set<string>([...DEFAULT_RUNNER_LABELS, pool.label]);
		return asked.includes(pool.label) && asked.every((label) => has.has(label));
	});
}

/**
 * Whether `pool` takes jobs of `repository` (`owner/name`): any, unless it names its repositories, compared without case
 * as GitHub compares them. A pool that is gone takes what it took before.
 */
export const poolServes = (pool: Pick<RunnerPool, "repositories"> | undefined, repository: string): boolean =>
	pool?.repositories === undefined || pool.repositories.some((name) => name.toLowerCase() === repository.toLowerCase());

/** The labels a pool's runner is registered with. */
export const runnerLabels = (pool: RunnerPool): string[] => [...DEFAULT_RUNNER_LABELS, pool.label];

export const jobRecordId = (integrationId: string, jobId: number) => `${integrationId}:${jobId}`;

/**
 * What a runner is counted against: its pool, and for a repository-scoped integration its repository too, as a runner
 * registered on one repository can't take another's job.
 */
export const demandKey = (record: StoredGithubRunners, pool: string, repository: string | undefined): string =>
	record.scope === "repository" && repository !== undefined ? `${pool} ${repository}` : pool;

/**
 * Whether a runner was registered by the integration through `installationId`, in a scope `repository` (`owner/name`) is
 * in: a delivery naming the runner speaks for it only then, as anyone may give their own runner its name.
 */
export function registeredBy(
	machine: StoredGithubRunnerMachine,
	integrationId: string,
	installationId: number,
	repository: string,
): boolean {
	const registration = machine.registration;
	if (machine.integrationId !== integrationId || registration?.installationId !== installationId) return false;
	return registration.scope.kind === "organization"
		? repository.split("/")[0]?.toLowerCase() === registration.scope.org.toLowerCase()
		: repository.toLowerCase() === registration.scope.repository.toLowerCase();
}

/** Whether `repository` (`owner/name`) is the integration's owner's, as GitHub compares logins: without case. */
export const ownedBy = (record: Pick<StoredGithubRunners, "owner">, repository: string): boolean =>
	repository.split("/")[0]?.toLowerCase() === record.owner.toLowerCase();

export const newGithubRunnersId = (): string => randomId("ghr");

/** Whether a runner may be one of Kantel's, each registered under its sandbox's ID: another's has no machine to look up. */
export const isKantelRunner = (name: string | undefined): name is string => name?.startsWith("sbx_") === true;
