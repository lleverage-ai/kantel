/**
 * A runner's life up to its end (`runner-ends.ts`): made for a queued job, registered on GitHub and started once its
 * sandbox runs, and looked at by every pass until it is done, times out or can't work. It needs the jobs' and runners'
 * records, the pass's lease, the integration's App and the sandbox calls that make and watch one, and keeps nothing: what
 * a pass learns of its runners it answers (`Tended`).
 */
import { isKantelError, placementReasonOf } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import type { KeyPrincipal } from "../auth.ts";
import type { ComputeStore } from "../store.ts";
import { messageOf } from "../util.ts";
import type { RunnerScope } from "./github-app.ts";
import type { RunnerApps } from "./runner-apps.ts";
import type { RunnerEnds } from "./runner-ends.ts";
import type { RunnerJobs } from "./runner-jobs.ts";
import { type Lease, LeaseLost, type RunnerLeases, withWait } from "./runner-lease.ts";
import { type Queue, queuedFor } from "./runner-plan.ts";
import {
	demandKey,
	JOB_CHECK_EVERY_MS,
	jobRecordId,
	RUNNER_LABEL,
	RUNNER_POOL_LABEL,
	type RunnerPool,
	runnerLabels,
	type StoredGithubRunnerMachine,
	type StoredGithubRunners,
} from "./runner-records.ts";
import { hostsKey, ran, spent, type Turn } from "./runner-room.ts";
import type { RunnerSandboxes } from "./runner-sandboxes.ts";

export const DEFAULT_TIMEOUT_MINUTES = 360;
/**
 * Commands run as the sandbox's default user (`user`, with passwordless sudo on Kantel's images), not root, and
 * `runuser` needs root, so `sudo` comes first. `sudo` resets the environment, and a sandbox reaches the internet only
 * through its egress proxy (`HTTPS_PROXY` and the rest; it has no DNS of its own), so those are kept: without them the
 * runner can't resolve GitHub's hosts and never connects.
 */
export const DEFAULT_RUNNER_COMMAND =
	"sudo -n --preserve-env=HTTP_PROXY,HTTPS_PROXY,NO_PROXY,http_proxy,https_proxy,no_proxy,NODE_USE_ENV_PROXY " +
	'runuser -u runner -- /home/runner/actions-runner/run.sh --jitconfig "$KANTEL_RUNNER_JITCONFIG"';

/** How long a runner may take from its create to running before it is given up on. */
export const BOOT_TIMEOUT_MS = 15 * 60_000;
/** How long a registration may stay unfinished before the runner is ended (its gateway died part-way). */
export const REGISTER_TIMEOUT_MS = 2 * 60_000;
/** How long a runner waits for a job it was made for before, with nothing queued that it could take, it is removed. */
export const IDLE_GRACE_MS = 2 * 60_000;
/** Placement reasons that mean "no room now": the job waits, as does every kind that needs as much of those hosts. */
export const WAITING_REASONS: ReadonlySet<string> = new Set([
	"insufficient_capacity",
	"account_limit",
	"no_host",
	"no_host_with_labels",
	"host_unavailable",
]);

/** Why an idle runner whose command is over is ended. */
const COMMAND_ENDED = "its runner's command ended";

export interface RunnerLifeOptions {
	readonly store: Pick<ComputeStore, "githubRunnerJobs" | "githubRunnerMachines">;
	readonly now: () => number;
	readonly log: (message: string) => void;
	readonly sandboxes: Pick<RunnerSandboxes, "commandRunning" | "create" | "get" | "run">;
	readonly apps: Pick<RunnerApps, "appOf">;
	readonly leases: Pick<RunnerLeases, "failed" | "hold" | "noRoom" | "noteError">;
	readonly jobs: Pick<RunnerJobs, "completeJob">;
	readonly ends: Pick<RunnerEnds, "end">;
}

/** What a pass learned as it looked at each runner (`tend`). */
export interface Tended {
	/** Something is under way, or didn't finish: the next pass is soon. */
	readonly active: boolean;
	/** External async I/O ran after `lease.record` was last read/written from the store. */
	readonly recordStale: boolean;
	/** The hosts (`hostsKey`) runners are being started on, which may yet be refused there. */
	readonly starting: Set<string>;
}

export interface RunnerLife {
	/** Makes one runner, on its turn (`turnOf`); undefined when there was no room or the create failed (it now waits). */
	makeRunner(
		lease: Lease,
		pool: RunnerPool,
		repository: string | undefined,
		principal: KeyPrincipal,
		turn: Turn,
	): Promise<StoredGithubRunnerMachine | undefined>;
	/** Looks at each of the runners a pass at `t` listed: boot, register, time out, and notice ended jobs. */
	tend(
		lease: Lease,
		record: StoredGithubRunners,
		machines: readonly StoredGithubRunnerMachine[],
		queue: Queue,
		principal: KeyPrincipal | undefined,
		t: number,
	): Promise<Tended>;
}

const scopeOf = (record: StoredGithubRunners, repository: string | undefined): RunnerScope | undefined =>
	record.scope === "organization"
		? record.runnerGroupId === undefined
			? undefined
			: { kind: "organization", org: record.owner, runnerGroupId: record.runnerGroupId }
		: repository === undefined
			? undefined
			: { kind: "repository", repository };

export function createRunnerLife(options: RunnerLifeOptions): RunnerLife {
	const { store, now, log } = options;
	const { appOf } = options.apps;
	const { hold, noteError, noRoom, failed } = options.leases;
	const { completeJob } = options.jobs;
	const { end } = options.ends;

	/** Makes one runner, on its turn (`turnOf`); undefined when there was no room or the create failed (it now waits). */
	async function makeRunner(
		lease: Lease,
		pool: RunnerPool,
		repository: string | undefined,
		principal: KeyPrincipal,
		turn: Turn,
	): Promise<StoredGithubRunnerMachine | undefined> {
		const t = now();
		const record = await hold(lease, (current) => ({
			...withWait(current, hostsKey(pool), (wait) => spent(wait, turn, t)),
			making: true,
		}));
		if (!record.enabled || record.retiringAt !== undefined) return undefined;
		let sandbox: { readonly id: string; readonly state: string };
		try {
			sandbox = await options.sandboxes.create(principal, {
				name: `gh-${pool.label}`.slice(0, 63),
				type: "microvm",
				template: pool.template,
				// Its kind's pool, whose hosts alone it runs on; labels then choose among them.
				...(pool.poolId === undefined ? {} : { pool: pool.poolId }),
				resources: { ...pool.resources },
				...(pool.hostLabels === undefined ? {} : { hostLabels: { ...pool.hostLabels } }),
				...(pool.environments === undefined || pool.environments.length === 0
					? {}
					: { environments: [...pool.environments] }),
				labels: { [RUNNER_LABEL]: record.id, [RUNNER_POOL_LABEL]: pool.label },
				...(pool.stickyDisks === undefined || pool.stickyDisks.length === 0
					? {}
					: { stickyDisks: pool.stickyDisks.map((sticky) => ({ disk: sticky.disk, path: sticky.path })) }),
				autoStopMinutes: (pool.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) + 5,
			});
		} catch (error) {
			const reason = placementReasonOf(error);
			if (
				isKantelError(error) &&
				(error.code === "exhausted" || (reason !== undefined && WAITING_REASONS.has(reason)))
			) {
				await noRoom(lease, pool, { turn, createdAt: t }, messageOf(error), reason);
			} else {
				await noteError(record, `making a runner for ${pool.label}: ${messageOf(error)}`, lease);
				await failed(lease, demandKey(record, pool.label, repository), t, messageOf(error));
			}
			return undefined;
		}
		const machine: StoredGithubRunnerMachine = {
			id: sandbox.id,
			integrationId: record.id,
			accountId: record.accountId,
			pool: pool.label,
			poolConfig: pool,
			state: "booting",
			turn,
			...(repository === undefined ? {} : { repository }),
			createdAt: t,
			expiresAt: t + (pool.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000,
			updatedAt: t,
		};
		await store.githubRunnerMachines.put(machine);
		return machine;
	}

	/**
	 * Registers a running sandbox's runner on GitHub and starts it. It is `registering` (with where, so an end can find
	 * it) until the runner has started; only then `idle`, so a runner whose start never happened isn't counted as one
	 * waiting for a job, and a stalled registration is ended.
	 */
	async function register(
		lease: Lease,
		record: StoredGithubRunners,
		machine: StoredGithubRunnerMachine,
		principal: KeyPrincipal,
		pool: RunnerPool,
	): Promise<void> {
		const scope = scopeOf(record, machine.repository);
		const installationId = record.installationId;
		const key = demandKey(record, machine.pool, machine.repository);
		if (scope === undefined || installationId === undefined) {
			await failed(lease, key, machine.createdAt, "no installation, runner group or repository to register it in");
			await end(lease, record, machine, "no installation, runner group or repository to register it in", {
				principal,
			});
			return;
		}
		// It runs, so there was room for it.
		await hold(lease, (current) =>
			withWait(current, hostsKey(pool), (wait) =>
				wait === undefined || machine.turn === undefined ? wait : ran(wait, machine.turn),
			),
		);
		const t = now();
		const claimed = await store.githubRunnerMachines.update(
			machine.id,
			(current) =>
				current.state === "booting"
					? { ...current, state: "registering", claimedAt: t, registration: { installationId, scope }, updatedAt: t }
					: undefined,
			machine,
		);
		if (claimed === undefined) return;
		try {
			const jit = await (await appOf(record)).generateJitConfig(installationId, scope, {
				name: machine.id,
				labels: runnerLabels(pool),
			});
			// Kept whatever its state now, so an end (marked meanwhile) takes it off GitHub by its ID.
			const registered = await store.githubRunnerMachines.update(
				machine.id,
				(current) => ({
					...current,
					runnerId: jit.runnerId,
				}),
				claimed,
			);
			// Its record went while GitHub registered it (its account or integration was cleaned up): nothing would ever
			// take this registration off GitHub, so it goes now.
			if (registered === undefined) {
				await (await appOf(record))
					.removeRunner(installationId, scope, jit.runnerId)
					.catch(loggedAs("taking a runner off GitHub", machine.id));
				return;
			}
			// Still this pass's integration now its ID is kept? Cleanup takes the lease before it looks at any runner, so
			// either it sees the ID (and takes it off GitHub), or this finds the lease gone and takes it off itself.
			try {
				await hold(lease);
			} catch (error) {
				if (error instanceof LeaseLost) {
					await (await appOf(record))
						.removeRunner(installationId, scope, jit.runnerId)
						.catch(loggedAs("taking a runner off GitHub", machine.id));
				}
				throw error;
			}
			if (registered.state !== "registering") return;
			const commandId = await options.sandboxes.run(
				principal,
				machine.id,
				pool.runnerCommand ?? DEFAULT_RUNNER_COMMAND,
				{
					KANTEL_RUNNER_JITCONFIG: jit.encodedJitConfig,
				},
			);
			await store.githubRunnerMachines.update(
				machine.id,
				(current) =>
					current.state === "registering"
						? { ...current, state: "idle", commandId, readyAt: now(), updatedAt: now() }
						: { ...current, commandId },
				registered,
			);
		} catch (error) {
			if (error instanceof LeaseLost) throw error;
			await failed(lease, key, machine.createdAt, `its registration failed: ${messageOf(error)}`);
			await noteError(record, `registering runner ${machine.id}: ${messageOf(error)}`, lease);
			const current = await store.githubRunnerMachines.get(machine.id);
			if (current !== undefined) await end(lease, record, current, "its registration failed", { principal });
		}
	}

	/** Looks at each of the runners a pass at `t` listed. */
	async function tend(
		lease: Lease,
		record: StoredGithubRunners,
		machines: readonly StoredGithubRunnerMachine[],
		queue: Queue,
		principal: KeyPrincipal | undefined,
		t: number,
	): Promise<Tended> {
		let active = false;
		// Track whether external async I/O ran in the machine loop after `lease.record` was last read/written from the store.
		let recordStale = false;
		const endWith = async (
			machine: StoredGithubRunnerMachine,
			why: string,
			endOptions: { readonly unused?: boolean } = {},
		) => {
			const gone = await end(lease, lease.record, machine, why, {
				...endOptions,
				...(principal === undefined ? {} : { principal }),
			});
			recordStale = false;
			return gone;
		};

		/** The hosts (`hostsKey`) runners are being started on, which may yet be refused there. */
		const starting = new Set<string>();

		// Runners: boot, register, time out, and notice ended jobs whose webhook never came.
		for (const machine of machines) {
			// Its own pool as it was made (one from before runners kept it: the pool of that label now).
			const pool = machine.poolConfig ?? record.pools.find((candidate) => candidate.label === machine.pool);
			if (machine.state === "ending") {
				// Waiting out a failed step: the idle pass tries it again once it is due, without keeping passes frequent.
				if (machine.endRetryAt !== undefined && machine.endRetryAt > t) continue;
				if (!(await endWith(machine, machine.endReason ?? "ending"))) active = true;
				continue;
			}
			if (t >= machine.expiresAt) {
				await endWith(machine, "timed out");
				continue;
			}
			if (principal === undefined) {
				await endWith(machine, "its key is revoked");
				continue;
			}
			if (pool === undefined) {
				// Made before runners kept their pool, and that pool is gone: it can't register, but a running one finishes.
				if (machine.state === "booting" || machine.state === "registering") {
					await endWith(machine, "its pool is gone");
				}
				continue;
			}
			if (machine.state === "registering") {
				// A registration whose gateway died part-way: the runner may be on GitHub, which the end looks for by name.
				if (t - (machine.claimedAt ?? t) > REGISTER_TIMEOUT_MS) {
					const key = demandKey(record, machine.pool, machine.repository);
					await failed(lease, key, machine.createdAt, "its registration stalled");
					await endWith(machine, "its registration stalled");
				} else active = true;
				continue;
			}
			if (machine.state === "booting") {
				active = true;
				let sandbox: Awaited<ReturnType<RunnerSandboxes["get"]>>;
				try {
					sandbox = await options.sandboxes.get(principal, machine.id);
					recordStale = true;
				} catch (error) {
					// Not known to be gone: looked at again next pass.
					log(`[github-runners] reading runner ${machine.id} failed: ${messageOf(error)}`);
					starting.add(hostsKey(pool));
					continue;
				}
				if (sandbox === undefined || sandbox.state === "deleted" || sandbox.state === "deleting") {
					await endWith(machine, "its sandbox is gone");
				} else if (sandbox.state === "running") {
					await register(lease, lease.record, machine, principal, pool);
					recordStale = false;
				} else if (sandbox.state === "error") {
					const why = sandbox.reason ?? "its sandbox is in error";
					const waiting = sandbox.placementReason !== undefined && WAITING_REASONS.has(sandbox.placementReason);
					if (waiting) await noRoom(lease, pool, machine, why, sandbox.placementReason);
					else {
						await noteError(record, `runner ${machine.id} failed: ${why}`, lease);
						await failed(lease, demandKey(record, machine.pool, machine.repository), machine.createdAt, why);
					}
					await endWith(machine, waiting ? "no room" : "its sandbox failed");
				} else if (sandbox.state !== "starting" || t - machine.createdAt > BOOT_TIMEOUT_MS) {
					await endWith(machine, sandbox.state === "starting" ? "boot timed out" : `its sandbox is ${sandbox.state}`);
				} else starting.add(hostsKey(pool));
				continue;
			}
			if (machine.state === "idle") {
				// A runner that can't take a job (its sandbox stopped or gone, its runner's command ended) isn't supply.
				const dead = await deadRunner(principal, machine);
				recordStale = true;
				if (dead !== undefined) {
					// One that starts only to end would be made again and again. (Or its job is done, and its webhooks are late.)
					if (dead === COMMAND_ENDED) {
						await failed(lease, demandKey(record, machine.pool, machine.repository), machine.createdAt, dead);
					}
					await endWith(machine, dead);
					continue;
				}
				const waiting = queuedFor(queue, demandKey(record, machine.pool, machine.repository)).length > 0;
				if (!waiting && t - (machine.readyAt ?? machine.createdAt) > IDLE_GRACE_MS) {
					await endWith(machine, "no job came for it", { unused: true });
				}
				continue;
			}
			if (machine.state === "busy" && t - (machine.checkedAt ?? machine.busyAt ?? t) > JOB_CHECK_EVERY_MS) {
				const job =
					queue.activeJobs.find((candidate) => candidate.jobId === machine.jobId) ??
					(machine.jobId === undefined
						? undefined
						: await store.githubRunnerJobs.get(jobRecordId(record.id, machine.jobId)));
				const checked = await store.githubRunnerMachines.update(
					machine.id,
					(current) => ({ ...current, checkedAt: t }),
					machine,
				);
				const currentMachine = checked ?? machine;
				// Its sandbox failed under its job (its host lost it, say): its runner can't finish the job, and the sandbox is
				// deleted now rather than left in error until GitHub gives up on the job.
				const failed = await failedSandbox(principal, currentMachine);
				recordStale = true;
				if (failed !== undefined) {
					await noteError(record, `runner ${machine.id} failed while busy: ${failed}`, lease);
					await endWith(currentMachine, failed);
					continue;
				}
				// The installation it was registered with: the integration's may have moved to another owner since.
				const installationId = currentMachine.registration?.installationId ?? record.installationId;
				if (job !== undefined && installationId !== undefined) {
					try {
						const status = await (await appOf(record)).getJob(installationId, job.repository, job.jobId);
						recordStale = true;
						if (status === undefined || status.status === "completed") {
							// As its webhook would: the job's run, and GitHub's word on the runner that took it.
							const completed = await completeJob(
								record,
								job.jobId,
								status?.conclusion,
								machine.id,
								undefined,
								status === undefined
									? undefined
									: {
											runId: status.runId ?? job.runId,
											repository: job.repository,
											...(status.runnerId === undefined ? {} : { runnerId: status.runnerId }),
										},
								undefined,
								currentMachine,
							);
							if (completed.machine !== undefined) active = true;
						}
					} catch (error) {
						log(`[github-runners] checking job ${job.jobId} failed: ${messageOf(error)}`);
					}
				}
			}
		}
		return { active, recordStale, starting };
	}

	/**
	 * Why an idle runner can't take a job, when it is known that it can't: its sandbox isn't running, or its runner's
	 * command has ended. A read that fails says nothing, and it is looked at again next pass.
	 */
	async function deadRunner(principal: KeyPrincipal, machine: StoredGithubRunnerMachine): Promise<string | undefined> {
		try {
			const sandbox = await options.sandboxes.get(principal, machine.id);
			if (sandbox === undefined) return "its sandbox is gone";
			if (sandbox.state !== "running") return `its sandbox is ${sandbox.state}`;
			if (machine.commandId === undefined) return undefined;
			const running = await options.sandboxes.commandRunning(principal, machine.id, machine.commandId);
			return running === false ? COMMAND_ENDED : undefined;
		} catch (error) {
			log(`[github-runners] reading runner ${machine.id} failed: ${messageOf(error)}`);
			return undefined;
		}
	}

	/**
	 * Why a busy runner's sandbox can't run its job, when it is known that it can't: it is gone, or in error. A read that
	 * fails says nothing, and it is looked at again at the next check.
	 */
	async function failedSandbox(
		principal: KeyPrincipal,
		machine: StoredGithubRunnerMachine,
	): Promise<string | undefined> {
		try {
			const sandbox = await options.sandboxes.get(principal, machine.id);
			if (sandbox === undefined || sandbox.state === "deleted") return "its sandbox is gone";
			if (sandbox.state === "error")
				return `its sandbox is in error${sandbox.reason === undefined ? "" : `: ${sandbox.reason}`}`;
			// Its host was lost with it: it never finishes, and its machine is deleted when the host is back.
			if (sandbox.state === "lost")
				return `its sandbox was lost${sandbox.reason === undefined ? "" : `: ${sandbox.reason}`}`;
			return undefined;
		} catch (error) {
			log(`[github-runners] reading runner ${machine.id} failed: ${messageOf(error)}`);
			return undefined;
		}
	}

	return { makeRunner, tend };
}
