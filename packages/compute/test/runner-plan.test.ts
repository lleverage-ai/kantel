// Which runners a pass makes for its queue: each asked for of the plan alone, as a pass asks (`runner-passes.ts`).
import { describe, expect, it } from "vitest";
import { demandsOf, nextRunner, type Plan, waitsLeft } from "../src/runners/runner-plan.ts";
import type {
	RunnerPool,
	StoredGithubRunnerJob,
	StoredGithubRunnerMachine,
	StoredGithubRunners,
} from "../src/runners/runner-records.ts";
import { hostsKey, refused, type StoredWait } from "../src/runners/runner-room.ts";

const T = 1_000_000;
const kind = (label: string, vcpus: number, extra: Partial<RunnerPool> = {}): RunnerPool => ({
	label,
	template: "ubuntu",
	resources: { vcpus, memoryMb: vcpus * 1024 },
	...extra,
});
const integration = (pools: RunnerPool[], extra: Partial<StoredGithubRunners> = {}): StoredGithubRunners => ({
	id: "ghr_one",
	accountId: "acc_one",
	name: "ci",
	appId: 1,
	owner: "octo-org",
	scope: "organization",
	runnerGroupId: 7,
	pools,
	enabled: true,
	keyId: "key_one",
	privateKey: { v: 1, iv: "", data: "" } as unknown as StoredGithubRunners["privateKey"],
	webhookSecret: { v: 1, iv: "", data: "" } as unknown as StoredGithubRunners["webhookSecret"],
	createdAt: 0,
	updatedAt: 0,
	...extra,
});
/** A job queued `jobId` ms in, so the lower ID is the older. */
const job = (jobId: number, pool: string, repository = "octo-org/app"): StoredGithubRunnerJob => ({
	id: `ghr_one:${jobId}`,
	integrationId: "ghr_one",
	accountId: "acc_one",
	jobId,
	runId: 1,
	repository,
	name: `job ${jobId}`,
	labels: [pool],
	pool,
	state: "queued",
	queuedAt: jobId,
	updatedAt: jobId,
});
const runner = (
	id: string,
	pool: string,
	state: StoredGithubRunnerMachine["state"],
	extra: Partial<StoredGithubRunnerMachine> = {},
): StoredGithubRunnerMachine => ({
	id,
	integrationId: "ghr_one",
	accountId: "acc_one",
	pool,
	state,
	createdAt: 0,
	expiresAt: T * 10,
	updatedAt: 0,
	...extra,
});

/** Every runner a pass at `T` makes for `jobs` with `runners` there already, each of them starting; and its last plan. */
function pass(record: StoredGithubRunners, jobs: StoredGithubRunnerJob[], runners: StoredGithubRunnerMachine[] = []) {
	const live = [...runners];
	const made = new Map<string, number>();
	const demands = demandsOf(record, jobs);
	const order: string[] = [];
	const ask = (): Plan =>
		nextRunner(
			{
				queue: { record, activeJobs: jobs },
				record,
				pools: record.pools,
				demands,
				live,
				made,
				gaveUp: new Set(),
				refusals: new Set(),
			},
			T,
		);
	let plan = ask();
	for (; plan.next !== undefined; plan = ask()) {
		const { key } = plan.next;
		const demand = demands.get(key);
		if (demand === undefined) throw new Error(`Nothing wants ${key}`);
		const { pool, repository } = demand;
		live.push(runner(`new_${order.length}`, pool.label, "booting", repository === undefined ? {} : { repository }));
		made.set(key, (made.get(key) ?? 0) + 1);
		order.push(key);
	}
	return { order, plan };
}

describe("the runners a pass makes", () => {
	it("serves the oldest jobs first, whichever kind they want, each kind within its limit", () => {
		const record = integration([kind("large", 8, { maxRunners: 1 }), kind("small", 2)]);
		const { order } = pass(record, [job(1, "small"), job(2, "large"), job(3, "large"), job(4, "small")]);
		expect(order).toEqual(["small", "large", "small"]);
	});

	it("counts a runner starting or idle for the queue, a busy one against the limit only, and one ending for neither", () => {
		const jobs = [job(1, "small"), job(2, "small"), job(3, "small"), job(4, "small")];
		const there = [runner("a", "small", "idle"), runner("b", "small", "busy"), runner("c", "small", "ending")];
		expect(pass(integration([kind("small", 2)]), jobs, there).order).toHaveLength(3);
		expect(pass(integration([kind("small", 2, { maxRunners: 3 })]), jobs, there).order).toHaveLength(1);
	});

	it("gives each repository runners of its own when runners are registered on one, within the kind's one limit", () => {
		const record = integration([kind("small", 2, { maxRunners: 3 })], { scope: "repository" });
		const jobs = [job(1, "small", "octo-org/a"), job(2, "small", "octo-org/b"), job(3, "small", "octo-org/a")];
		const there = [runner("a", "small", "idle", { repository: "octo-org/a" })];
		expect(pass(record, jobs, there).order).toEqual(["small octo-org/b", "small octo-org/a"]);
	});

	it("makes at most ten of a kind, and has the next pass come soon for the rest", () => {
		const { order, plan } = pass(
			integration([kind("small", 2)]),
			Array.from({ length: 15 }, (_, at) => job(at, "small")),
		);
		expect(order).toHaveLength(10);
		expect(plan.active).toBe(true);
	});

	it("leaves a kind that failed until its wait is over, then tries one until a runner of it takes a job", () => {
		const jobs = [job(1, "small"), job(2, "small")];
		const failing = (until: number) =>
			integration([kind("small", 2)], { backoff: { small: { until, reason: "no", failures: 1, at: 500 } } });
		const waiting = pass(failing(T + 30_000), jobs);
		expect(waiting).toMatchObject({ order: [], plan: { retryAt: T + 30_000, active: false } });
		expect(pass(failing(T), jobs).order).toHaveLength(1);
		const worked = runner("a", "small", "busy", { tookJob: true, busyAt: 600 });
		expect(pass(failing(T + 30_000), jobs, [worked]).order).toHaveLength(2);
	});

	it("makes a smaller kind's runners on hosts that had no room for a larger one, and says when to look again", () => {
		const large = kind("large", 8);
		const full = refused(undefined, large, { as: "free", round: 0 }, T - 2, { reason: "full", account: false }, T - 1);
		const record = integration([large, kind("small", 2)], { backoff: { [hostsKey(large)]: full } });
		const { order, plan } = pass(record, [job(1, "large"), job(2, "small")]);
		expect(order).toEqual(["small"]);
		expect(plan.wanting.map(({ label }) => label)).toEqual(["large"]);
		expect(plan.retryAt).toBe(full.until);
	});
});

describe("what a pass leaves waiting", () => {
	const large = kind("large", 8);
	const key = hostsKey(large);
	const failure: StoredWait = { until: T + 1, reason: "no", failures: 1, at: 500 };
	const full = refused(undefined, large, { as: "free", round: 0 }, T - 2, { reason: "full", account: false }, T - 1);
	const left = (current: StoredGithubRunners, jobs: StoredGithubRunnerJob[], judged = current.backoff) =>
		waitsLeft(current, {
			queue: { record: current, activeJobs: jobs },
			live: [],
			backoff: current.backoff,
			judged,
			wanting: jobs.length === 0 ? [] : [large],
			starting: new Set(),
		});

	it("keeps the waits some queued job is behind, and drops the rest", () => {
		const current = integration([large], { backoff: { large: failure, [key]: full }, making: true });
		expect(left(current, [job(1, "large")]).record.backoff).toEqual({
			large: failure,
			[key]: expect.objectContaining({ until: full.until }),
		});
		const idle = left(current, []).record;
		expect(idle.backoff).toBeUndefined();
		expect(idle.making).toBeUndefined();
	});

	it("asks for another pass when a sign of room came after turns were judged", () => {
		const { room } = full;
		if (room === undefined) throw new Error("A refusal is for room");
		const told = { ...full, room: { ...room, round: room.round + 1 } };
		const current = integration([large], { backoff: { [key]: told } });
		expect(left(current, [job(1, "large")], { [key]: full }).signed).toBe(true);
		expect(left(current, [job(1, "large")]).signed).toBe(false);
	});
});
