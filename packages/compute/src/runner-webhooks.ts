/**
 * The runner integrations' webhooks: a delivery checked against its integration's secret, judged by the installation that
 * sent it, and its job recorded, before anything is answered. It needs the records, the webhook's key, what a job does to
 * its runner (`runner-jobs.ts`) and the pass that acts on it, and keeps nothing.
 */
import type { computeSchema } from "@kantel/api";
import { verifyGithubSignatureWithKey } from "./github-app.ts";
import type { RunnerApps } from "./runner-apps.ts";
import type { RunnerJobs } from "./runner-jobs.ts";
import type { RunnerLeases } from "./runner-lease.ts";
import type { RunnerPasses } from "./runner-passes.ts";
import {
	ACTIVE_TICK_MS,
	jobRecordId,
	ownedBy,
	poolFor,
	poolServes,
	registeredBy,
	type StoredGithubRunnerJob,
	type StoredGithubRunnerMachine,
	type StoredGithubRunners,
} from "./runner-records.ts";
import type { ComputeStore } from "./store.ts";
import { messageOf } from "./util.ts";

/** How often a webhook delivery writes `lastWebhookAt` to the integration's record when nothing else on it changed. */
export const LAST_WEBHOOK_EVERY_MS = 60_000;
/** The largest webhook body read: a `workflow_job` delivery is a few kilobytes. */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
/** Shape of GitHub's `X-Hub-Signature-256` header (`sha256=` and 64 lower-case hex digits). */
const SIGNATURE_HEADER = /^sha256=[0-9a-f]{64}$/;
/** Every Kantel runner machine is registered under its sandbox's ID (`sbx_…`). */
const isKantelRunner = (name: string | undefined): name is string => name?.startsWith("sbx_") === true;
const JOB_ORDER: { readonly [state in computeSchema.GithubRunnerJobState]: number } = {
	ignored: 0,
	queued: 1,
	in_progress: 2,
	completed: 3,
};

interface WorkflowJobEvent {
	readonly action: string;
	readonly installationId?: number;
	readonly job: {
		readonly id: number;
		readonly runId: number;
		readonly name: string;
		readonly labels: readonly string[];
		readonly conclusion?: string;
		readonly runnerName?: string;
		/** GitHub's ID of the runner that took it: what binds it to one registered runner, which a name can't. */
		readonly runnerId?: number;
	};
	readonly repository: string;
}

/** A `workflow_job` delivery's fields, or undefined when it lacks one this needs. */
function parseWorkflowJob(body: unknown): WorkflowJobEvent | undefined {
	if (typeof body !== "object" || body === null) return undefined;
	const record = body as {
		action?: unknown;
		installation?: { id?: unknown };
		workflow_job?: {
			id?: unknown;
			run_id?: unknown;
			name?: unknown;
			labels?: unknown;
			conclusion?: unknown;
			runner_name?: unknown;
			runner_id?: unknown;
		};
		repository?: { full_name?: unknown };
	};
	const job = record.workflow_job;
	if (
		typeof record.action !== "string" ||
		job === undefined ||
		typeof job.id !== "number" ||
		typeof job.run_id !== "number" ||
		!Array.isArray(job.labels) ||
		typeof record.repository?.full_name !== "string"
	) {
		return undefined;
	}
	return {
		action: record.action,
		...(typeof record.installation?.id === "number" ? { installationId: record.installation.id } : {}),
		job: {
			id: job.id,
			runId: job.run_id,
			name: typeof job.name === "string" ? job.name : "",
			labels: job.labels.filter((label): label is string => typeof label === "string"),
			...(typeof job.conclusion === "string" ? { conclusion: job.conclusion } : {}),
			...(typeof job.runner_name === "string" && job.runner_name !== "" ? { runnerName: job.runner_name } : {}),
			...(typeof job.runner_id === "number" && job.runner_id > 0 ? { runnerId: job.runner_id } : {}),
		},
		repository: record.repository.full_name,
	};
}

/** A request's body, at most `limit` bytes; undefined when it is longer. */
async function boundedBody(request: Request, limit: number): Promise<Uint8Array | undefined> {
	const declared = Number(request.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > limit) return undefined;
	if (request.body === null) return new Uint8Array();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel().catch(() => undefined);
			return undefined;
		}
		chunks.push(value);
	}
	const body = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

const answer = (status: number, message: string) =>
	new Response(JSON.stringify({ message }), { status, headers: { "content-type": "application/json" } });

interface WebhookOutcome {
	/** Whether any job or machine record was inserted or updated. */
	readonly wrote: boolean;
	/** Whether a new job record was inserted (requiring a post-write retirement check to prevent orphan job rows). */
	readonly inserted: boolean;
	/** Whether the delivery changed demand or a runner's binding/end so a pass and deployment wake are needed. */
	readonly act: boolean;
}

export interface RunnerWebhooksOptions {
	readonly store: Pick<ComputeStore, "githubRunners" | "githubRunnerJobs" | "githubRunnerMachines">;
	readonly now: () => number;
	/** Asks the deployment to run a pass at `at` (`ComputeServiceOptions.wakeAt`). */
	readonly wakeAt?: (at: number) => Promise<void> | void;
	readonly background: (work: Promise<unknown>) => void;
	readonly apps: Pick<RunnerApps, "webhookKeyOf">;
	readonly leases: Pick<RunnerLeases, "noteError">;
	readonly jobs: Pick<RunnerJobs, "endMachineForJob" | "markMachineBusy">;
	readonly passes: Pick<RunnerPasses, "forgetCaches" | "serialPass">;
}

export interface RunnerWebhooks {
	/**
	 * Answers a webhook to `/github-runners/{id}/webhook`: checks its signature and records the job, then answers, with a
	 * pass started (or joined) in the background (`serialPass`) and the deployment woken soon for another.
	 */
	receive(integrationId: string, request: Request): Promise<Response>;
}

export function createRunnerWebhooks(options: RunnerWebhooksOptions): RunnerWebhooks {
	const { store, now, background } = options;
	const { webhookKeyOf } = options.apps;
	const { noteError } = options.leases;
	const { endMachineForJob, markMachineBusy } = options.jobs;
	const { forgetCaches, serialPass } = options.passes;

	async function onWorkflowJob(
		record: StoredGithubRunners,
		event: WorkflowJobEvent,
		admission: "new" | "follow",
		installationId: number,
		lookup: {
			readonly loadJob: () => Promise<StoredGithubRunnerJob | undefined>;
			readonly hasLoadedJob: () => boolean;
			readonly loadMachine: () => Promise<StoredGithubRunnerMachine | undefined>;
		},
	): Promise<WebhookOutcome> {
		const t = now();
		const id = jobRecordId(record.id, event.job.id);
		const matchedPool = admission === "new" ? poolFor(record.pools, event.job.labels) : undefined;
		const foreignRunner = event.job.runnerName !== undefined && !isKantelRunner(event.job.runnerName);
		// For a delivery that matches no pool now, only `in_progress`/`completed` (or `follow`) can refer to a previously
		// recorded job whose pool was renamed/removed or to a runner this integration registered. A `queued`, `waiting` or
		// unknown action with no matching pool, or one running on a runner that isn't Kantel's (`sbx_…`), needs neither a
		// job nor a machine lookup.
		if (
			matchedPool === undefined &&
			(foreignRunner || (admission === "new" && event.action !== "in_progress" && event.action !== "completed"))
		) {
			return { wrote: false, inserted: false, act: false };
		}
		let machine: StoredGithubRunnerMachine | undefined;
		let existing: StoredGithubRunnerJob | undefined;
		if (event.action === "in_progress" || event.action === "completed") {
			if (matchedPool === undefined) {
				[existing, machine] = await Promise.all([lookup.loadJob(), lookup.loadMachine()]);
			} else {
				machine = await lookup.loadMachine();
			}
		} else if (matchedPool === undefined) {
			existing = await lookup.loadJob();
		}
		// A job no pool takes now may still be one of its own (its pool renamed or removed since): its later events, and
		// those of a runner it made, are followed whatever the pools are now. Only a new job needs a pool to match.
		const label = matchedPool?.label ?? existing?.pool ?? machine?.pool;
		if (label === undefined) return { wrote: false, inserted: false, act: false };
		const poolRecord = matchedPool ?? record.pools.find((candidate) => candidate.label === label);
		const ofIntegration = record.repositories === undefined || record.repositories.includes(event.repository);
		// A pool that names its repositories makes runners for their jobs only. Its label alone picks it, so without this
		// any repository the App is installed on (a public one's fork included) could ask for its runners and its disks.
		const ofPool = poolServes(poolRecord, event.repository);
		const allowed = ofIntegration && ofPool;
		const state: computeSchema.GithubRunnerJobState = !allowed
			? "ignored"
			: event.action === "queued"
				? "queued"
				: event.action === "in_progress"
					? "in_progress"
					: event.action === "completed"
						? "completed"
						: "ignored";
		const ours = machine !== undefined;
		const fields = {
			...(event.job.conclusion === undefined || state !== "completed" ? {} : { conclusion: event.job.conclusion }),
			...(machine !== undefined && (state === "in_progress" || state === "completed") ? { sandboxId: machine.id } : {}),
			...(state === "in_progress" ? { startedAt: t } : {}),
			...(state === "completed" ? { completedAt: t } : {}),
		};
		const reason = !ofIntegration
			? `${event.repository} isn't one of the integration's repositories`
			: !ofPool
				? `${event.repository} isn't one of pool ${label}'s repositories`
				: event.action === "waiting"
					? "Waiting for an approval or a concurrency group"
					: undefined;
		// Once, and only forward: a delivery sent again, or one arriving after a later one, changes nothing. Only the
		// installation that recorded a job moves it on; only a delivery admitted as `new` records one.
		// A runner it registered through this installation may record the job it took (never a queued one), so a missed
		// `completed` can still be found by polling.
		const runnersJob = ours && (state === "in_progress" || state === "completed");
		const mayInsert = admission === "new" || runnersJob;
		const mayRecord = mayInsert || existing?.installationId === installationId;
		const newJob: StoredGithubRunnerJob = {
			id,
			integrationId: record.id,
			accountId: record.accountId,
			jobId: event.job.id,
			runId: event.job.runId,
			repository: event.repository,
			name: event.job.name,
			labels: event.job.labels,
			pool: label,
			installationId,
			state,
			...fields,
			...(reason === undefined ? {} : { reason }),
			queuedAt: t,
			updatedAt: t,
		};
		const advanceJob = async (expected?: StoredGithubRunnerJob) => {
			let existed = false;
			const updated = await store.githubRunnerJobs.update(
				id,
				(current) => {
					existed = true;
					if (current.installationId !== undefined && current.installationId !== installationId) return undefined;
					if (JOB_ORDER[state] <= JOB_ORDER[current.state]) return undefined;
					const { reason: _reason, ...rest } = current;
					return { ...rest, state, ...fields, updatedAt: t };
				},
				expected,
			);
			return { updated, existed };
		};

		let inserted = false;
		let updatedJob = false;
		if (!allowed || state === "ignored") {
			// Ignored jobs never advance an existing record and never trigger a pass.
			if (mayInsert && !(lookup.hasLoadedJob() && existing !== undefined)) {
				inserted = await store.githubRunnerJobs.insert(newJob);
			}
		} else if (state === "queued") {
			// A queued job is usually new: insert first (1 statement), falling back to update only if a record exists
			// (e.g. a prior `waiting` delivery recorded as `ignored`).
			inserted = mayInsert && (await store.githubRunnerJobs.insert(newJob));
			if (!inserted && mayRecord) {
				updatedJob = (await advanceJob(existing)).updated !== undefined;
			}
		} else {
			// `in_progress` and `completed` usually follow an existing `queued`/`in_progress` record: update first so the
			// common path avoids a conflicting insert.
			const alreadyAtOrPast =
				existing !== undefined &&
				((existing.installationId !== undefined && existing.installationId !== installationId) ||
					JOB_ORDER[state] <= JOB_ORDER[existing.state]);
			if (!alreadyAtOrPast) {
				if (lookup.hasLoadedJob() && existing === undefined) {
					inserted = mayInsert && (await store.githubRunnerJobs.insert(newJob));
					if (!inserted && mayRecord) updatedJob = (await advanceJob()).updated !== undefined;
				} else if (mayRecord) {
					const first = await advanceJob(existing);
					if (first.updated !== undefined) {
						updatedJob = true;
					} else if (!first.existed && mayInsert) {
						inserted = await store.githubRunnerJobs.insert(newJob);
						if (!inserted) updatedJob = (await advanceJob()).updated !== undefined;
					}
				}
			}
		}

		let runnerChanged = false;
		if (state === "in_progress" && machine !== undefined) {
			runnerChanged = await markMachineBusy(machine.id, event.job.id, t, machine);
		} else if (state === "completed" && machine !== undefined) {
			const ended = await endMachineForJob(record, machine, event.job.conclusion, {
				runId: event.job.runId,
				repository: event.repository,
				...(event.job.runnerId === undefined ? {} : { runnerId: event.job.runnerId }),
			});
			runnerChanged = ended !== undefined;
		}
		const demandAdded = state === "queued" && (inserted || updatedJob);
		return {
			wrote: inserted || updatedJob || runnerChanged,
			inserted,
			act: demandAdded || runnerChanged,
		};
	}

	/**
	 * What a delivery from `installationId` may do: `new`, record a job (and so make demand), when it is the configured
	 * owner's and comes from the installation the integration uses now; `follow`, move on a job this integration recorded
	 * from that same installation, or a runner it registered with it (for a repository within that registration), though
	 * the integration has moved to another owner since; else nothing.
	 */
	async function admit(
		record: StoredGithubRunners,
		event: WorkflowJobEvent,
		installationId: number,
		lookup: {
			readonly loadJob: () => Promise<StoredGithubRunnerJob | undefined>;
			readonly loadMachine: () => Promise<StoredGithubRunnerMachine | undefined>;
		},
	): Promise<"new" | "follow" | undefined> {
		if (ownedBy(record, event.repository) && record.installationId === installationId) return "new";
		if (event.action === "queued" || event.action === "waiting") return undefined;
		if (event.job.runnerName !== undefined && !isKantelRunner(event.job.runnerName)) return undefined;
		const job = await lookup.loadJob();
		if (job !== undefined && job.installationId === installationId) return "follow";
		const machine = await lookup.loadMachine();
		return machine !== undefined ? "follow" : undefined;
	}

	return {
		async receive(integrationId, request) {
			if (request.method !== "POST") return answer(405, "POST only");
			const signature = request.headers.get("x-hub-signature-256");
			if (signature === null || !SIGNATURE_HEADER.test(signature)) {
				return answer(401, "The signature doesn't match the integration's webhook secret");
			}
			const record = await store.githubRunners.get(integrationId);
			if (record === undefined || record.retiringAt !== undefined) {
				forgetCaches(integrationId);
				return answer(404, "No such integration");
			}
			const body = await boundedBody(request, MAX_WEBHOOK_BYTES);
			if (body === undefined) return answer(413, "Too large for a workflow_job delivery");
			if (!(await verifyGithubSignatureWithKey(await webhookKeyOf(record), body, signature))) {
				return answer(401, "The signature doesn't match the integration's webhook secret");
			}
			const event = request.headers.get("x-github-event");
			if (event !== "workflow_job") {
				// The App's ping, or its being installed: nothing to do, but it says the webhook works before any job is queued.
				await store.githubRunners.update(record.id, (current) => ({ ...current, lastWebhookAt: now() }));
				return event === "ping" ? answer(200, "pong") : answer(202, `${event ?? "That event"} isn't one runners need`);
			}
			let parsed: WorkflowJobEvent | undefined;
			try {
				parsed = parseWorkflowJob(JSON.parse(new TextDecoder().decode(body)));
			} catch {
				parsed = undefined;
			}
			if (parsed === undefined) return answer(400, "Not a workflow_job delivery");
			// A delivery acts only within the App installation that sent it (`installation.id`, which GitHub signs): the App
			// may be installed on other owners too, and a repository or runner name in a delivery proves nothing.
			const installationId = parsed.installationId;
			if (installationId === undefined) return answer(202, "A delivery with no installation isn't one runners need");
			// Write `lastWebhookAt` at most once per `LAST_WEBHOOK_EVERY_MS`, unless this delivery binds a new or changed
			// `installationId` for the configured owner (always judged on the latest record in the store).
			const t = now();
			const needsBind = ownedBy(record, parsed.repository) && record.installationId !== installationId;
			const needsTouch = record.lastWebhookAt === undefined || t - record.lastWebhookAt >= LAST_WEBHOOK_EVERY_MS;
			let current = record;
			if (needsBind || needsTouch) {
				const updated = await store.githubRunners.update(
					record.id,
					(latest) => {
						if (latest.retiringAt !== undefined) return undefined;
						const bind = ownedBy(latest, parsed.repository) && latest.installationId !== installationId;
						const touch = latest.lastWebhookAt === undefined || t - latest.lastWebhookAt >= LAST_WEBHOOK_EVERY_MS;
						if (!bind && !touch) return undefined;
						return {
							...latest,
							lastWebhookAt: t,
							...(bind ? { installationId } : {}),
						};
					},
					record,
				);
				if (updated !== undefined) {
					current = updated;
				} else {
					// Either deleted/retiring, or another concurrent delivery already updated it: read once to tell which.
					const latest = await store.githubRunners.get(record.id);
					if (latest === undefined || latest.retiringAt !== undefined) {
						forgetCaches(record.id);
						return answer(404, "No such integration");
					}
					current = latest;
				}
			}
			const jobId = jobRecordId(current.id, parsed.job.id);
			const runnerName = parsed.job.runnerName;
			let jobLoaded = false;
			let loadedJob: StoredGithubRunnerJob | undefined;
			let machineLoaded = false;
			let loadedMachine: StoredGithubRunnerMachine | undefined;
			const lookup = {
				hasLoadedJob: () => jobLoaded,
				loadJob: async () => {
					if (!jobLoaded) {
						jobLoaded = true;
						loadedJob = await store.githubRunnerJobs.get(jobId);
					}
					return loadedJob;
				},
				loadMachine: async () => {
					if (!machineLoaded) {
						machineLoaded = true;
						if (isKantelRunner(runnerName)) {
							const found = await store.githubRunnerMachines.get(runnerName);
							if (found !== undefined && registeredBy(found, current.id, installationId, parsed.repository)) {
								loadedMachine = found;
							}
						}
					}
					return loadedMachine;
				},
			};
			const admission = await admit(current, parsed, installationId, lookup);
			if (admission === undefined) return answer(202, `${parsed.repository}'s job isn't this integration's`);
			const outcome = await onWorkflowJob(current, parsed, admission, installationId, lookup);
			if (outcome.wrote) {
				// Deleted while the job was recorded: its retirement may have deleted the jobs before this one landed.
				const after = await store.githubRunners.get(record.id);
				if (after === undefined || after.retiringAt !== undefined) {
					if (after === undefined && outcome.inserted) await store.githubRunnerJobs.delete(jobId);
					forgetCaches(record.id);
					return answer(404, "No such integration");
				}
			}
			if (!outcome.act) return answer(200, "ok");
			// Demand or a runner's binding/end changed: a pass now, in the background (GitHub waits only 10 s), and the
			// deployment woken soon should this gateway go first. Unchanged deliveries skip both; missed or out-of-order
			// deliveries are recovered by the periodic idle tick (`IDLE_TICK_MS`) and reconcile (`RECONCILE_EVERY_MS`).
			background(
				serialPass(record.id).catch((error: unknown) =>
					noteError(current, `a pass after a webhook failed: ${messageOf(error)}`),
				),
			);
			await options.wakeAt?.(now() + ACTIVE_TICK_MS);
			return answer(200, "ok");
		},
	};
}
