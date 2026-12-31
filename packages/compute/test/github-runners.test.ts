import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { importAppKey } from "../src/github-app.ts";
import {
	END_RETRY_FIRST_MS,
	END_RETRY_MAX_MS,
	endRetryDelay,
	FAILED_RETRY_FIRST_MS,
	IDLE_GRACE_MS,
	JOB_CHECK_EVERY_MS,
	LAST_WEBHOOK_EVERY_MS,
	LEASE_MS,
	LEASE_RENEW_MS,
	ORPHAN_MIN_AGE_MS,
	ORPHAN_SWEEP_EVERY_MS,
	poolFor,
	RECONCILE_EVERY_MS,
	RUNNER_LABEL,
	type RunnerPool,
} from "../src/github-runners.ts";
import { HOST_REPORT_MS, ROOM_PROBE_MS } from "../src/runner-room.ts";
import { POOL, PRINCIPAL, setUp } from "./github-runners-fixture.ts";

describe("GitHub runners", () => {
	it("picks a pool only when the runner would have every label the job asks for", () => {
		expect(poolFor([POOL], ["kantel-8vcpu"])?.label).toBe("kantel-8vcpu");
		expect(poolFor([POOL], ["self-hosted", "Linux", "kantel-8vcpu"])?.label).toBe("kantel-8vcpu");
		expect(poolFor([POOL], ["ubuntu-latest"])).toBeUndefined();
		expect(poolFor([POOL], ["kantel-8vcpu", "gpu"])).toBeUndefined();
	});

	it("refuses a delivery whose signature isn't the integration's", async () => {
		const { deliver, sandboxes } = await setUp();
		const response = await deliver("workflow_job", { action: "queued" }, "not the secret");
		expect(response.status).toBe(401);
		expect(sandboxes.sandboxes.size).toBe(0);
	});

	it("takes any signed event as word that the webhook works, before a job is queued", async () => {
		const { deliver, store, clock } = await setUp();
		await deliver("ping", {}, "not the secret");
		expect((await store.githubRunners.get("ghr_one"))?.lastWebhookAt).toBeUndefined();
		expect((await deliver("ping", {})).status).toBe(200);
		expect((await store.githubRunners.get("ghr_one"))?.lastWebhookAt).toBe(clock.now);
	});

	it("says why a job waits: runners off, every runner in use, or one starting", async () => {
		const { job, status, store, sandboxes, runners } = await setUp({ pool: { maxRunners: 1 } });
		await job("queued", 1);
		expect(await status()).toMatchObject({ queued: 1, starting: 1, waitingFor: "All 1 of its runners are in use" });
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, pools: [POOL] }));
		expect(await status()).toMatchObject({ waitingFor: "A runner is starting" });
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, enabled: false }));
		expect(await status()).toMatchObject({ waitingFor: "Runners are paused" });
		sandboxes.boot();
		await runners.tick();
		await job("in_progress", 1, { runner_name: [...sandboxes.sandboxes.keys()][0], runner_id: 1 });
		expect((await status())?.waitingFor).toBeUndefined();
	});

	it("says a job waits for good once the integration's key is revoked", async () => {
		const { job, status, key } = await setUp({ room: 0 });
		await job("queued", 1);
		key.revoked = true;
		expect(await status()).toMatchObject({ queued: 1, waitingFor: expect.stringContaining("was revoked") });
	});

	it("logs how long the oldest job has waited, once a minute while any waits", async () => {
		const { job, runners, clock, lines } = await setUp({ room: 0 });
		await runners.tick();
		expect(lines).toEqual([]);
		await job("queued", 1);
		await job("queued", 2);
		const first = { event: "github_runners.queue", integration: "ghr_one", queued: 1, waitedMs: 0 };
		expect(lines).toEqual([first]);
		clock.now += 30_000;
		await runners.tick();
		expect(lines).toHaveLength(1);
		clock.now += 30_000;
		await runners.tick();
		expect(lines).toEqual([first, { ...first, queued: 2, waitedMs: 60_000 }]);
	});

	it("runs a job on a runner of its own, from queued to its runner's deletion", async () => {
		const { job, sandboxes, github, runners, store, status } = await setUp();
		expect((await job("queued", 1)).status).toBe(200);
		// A runner is made at once, and registered once its sandbox runs.
		expect(sandboxes.sandboxes.size).toBe(1);
		const [sandboxId] = [...sandboxes.sandboxes.keys()];
		expect(sandboxes.sandboxes.get(sandboxId ?? "")?.labels).toMatchObject({ [RUNNER_LABEL]: "ghr_one" });
		sandboxes.boot();
		await runners.tick();
		expect(github.registered).toEqual([
			expect.objectContaining({ name: sandboxId, labels: ["self-hosted", "linux", "x64", "kantel-8vcpu"] }),
		]);
		expect(sandboxes.runs).toEqual([
			expect.objectContaining({ sandboxId, env: { KANTEL_RUNNER_JITCONFIG: `jit-for-${sandboxId}` } }),
		]);
		// A delivery GitHub sends again doesn't make a second runner.
		await job("queued", 1);
		expect(sandboxes.sandboxes.size).toBe(1);
		await job("in_progress", 1, { runner_name: sandboxId });
		expect(await status()).toMatchObject({ queued: 0, busy: 1 });
		await job("completed", 1, { runner_name: sandboxId, conclusion: "success" });
		expect(sandboxes.sandboxes.size).toBe(0);
		expect(await store.githubRunnerMachines.list()).toEqual([]);
		expect(await runners.jobs("ghr_one")).toEqual([
			expect.objectContaining({ id: "1", state: "completed", conclusion: "success", sandboxId }),
		]);
		// GitHub took the ephemeral runner off with its job: nothing to remove.
		expect(github.removed).toEqual([]);
	});

	it("keeps jobs queued while no host has room, and makes their runners as room comes", async () => {
		const { job, sandboxes, runners, clock, room, status } = await setUp({ room: 1 });
		await job("queued", 1);
		await job("queued", 2);
		await job("queued", 3);
		// One fits; the others wait, and the pool backs off rather than trying on every pass.
		expect(sandboxes.sandboxes.size).toBe(1);
		expect(await status()).toMatchObject({ queued: 3, starting: 1, waitingFor: expect.stringContaining("full") });
		room.value = 1;
		clock.now += 1_000;
		await runners.tick();
		expect(sandboxes.sandboxes.size).toBe(1);
		// Once the wait is over, one runner probes for room, then the rest follow.
		clock.now += ROOM_PROBE_MS;
		await runners.tick();
		expect(sandboxes.sandboxes.size).toBe(2);
		room.value = 5;
		clock.now += ROOM_PROBE_MS;
		await runners.tick();
		await runners.tick();
		expect(sandboxes.sandboxes.size).toBe(3);
		expect(await status()).toMatchObject({ queued: 3, starting: 3 });
	});

	it("makes one runner as soon as one of its own goes, without waiting for a look for room", async () => {
		const { job, sandboxes, runners, clock, settled } = await setUp({ room: 1 });
		await job("queued", 1);
		await job("queued", 2);
		expect(sandboxes.sandboxes.size).toBe(1);
		const [first] = [...sandboxes.sandboxes.keys()];
		sandboxes.boot();
		await runners.tick();
		await job("in_progress", 1, { runner_name: first });
		clock.now += 5 * 60_000;
		await job("completed", 1, { runner_name: first });
		runners.freed({ hostId: "host_one" });
		await settled();
		// The completed job's runner gave back the room, and the next one has it.
		expect([...sandboxes.sandboxes.keys()]).toHaveLength(1);
		expect(sandboxes.sandboxes.has(first ?? "")).toBe(false);
		expect(sandboxes.sandboxes.size).toBe(1);
	});

	it("removes a runner no job came for, on GitHub and its sandbox", async () => {
		const { job, sandboxes, runners, clock, github } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		await runners.tick();
		// Cancelled before any runner took it.
		await job("completed", 1, { conclusion: "cancelled" });
		expect(sandboxes.sandboxes.size).toBe(1);
		clock.now += IDLE_GRACE_MS + 1;
		await runners.tick();
		expect(sandboxes.sandboxes.size).toBe(0);
		expect(github.removed).toEqual([1]);
	});

	it.each([
		["GitHub removes it", false],
		["GitHub refuses", true],
	])("keeps a runner given a job as it is taken off GitHub, when %s", async (_name, failRemove) => {
		const { job, sandboxes, runners, clock, github, store, signed, jobPayload, settled } = await setUp({
			scope: "repository",
			pool: { maxRunners: 1 },
		});
		await job("queued", 1, {}, "octo-org/a");
		const [runner] = [...sandboxes.sandboxes.keys()];
		if (runner === undefined) throw new Error("no runner");
		sandboxes.boot();
		await runners.tick();
		await job("completed", 1, { conclusion: "cancelled" }, "octo-org/a");
		// Another repository's job waits for the pool's one runner to go.
		await job("queued", 2, {}, "octo-org/b");
		expect(sandboxes.sandboxes.size).toBe(1);
		github.state.failRemove = failRemove;
		github.state.onRemove = async () => {
			github.state.onRemove = undefined;
			const taken = jobPayload("in_progress", 3, { runner_name: runner }, "octo-org/a");
			await runners.receive("ghr_one", await signed("workflow_job", taken));
		};
		clock.now += IDLE_GRACE_MS + 1;
		await runners.tick();
		await settled();
		// The job keeps its sandbox, and its runner still counts towards the pool's limit.
		expect(await store.githubRunnerMachines.get(runner)).toMatchObject({ state: "busy", jobId: 3 });
		expect([...sandboxes.sandboxes.keys()]).toEqual([runner]);
		// Its job's end ends it, which makes the room the other repository's job waits for.
		await job("completed", 3, { conclusion: "success", runner_name: runner }, "octo-org/a");
		await runners.tick();
		expect([...sandboxes.sandboxes.keys()]).not.toContain(runner);
		expect(sandboxes.sandboxes.size).toBe(1);
	});

	it("counts a runner given a job while its end waits to be tried again", async () => {
		const { job, sandboxes, runners, clock, github, store, signed, jobPayload, settled, afterListing } = await setUp({
			scope: "repository",
			pool: { maxRunners: 1 },
		});
		await job("queued", 1, {}, "octo-org/a");
		const [runner] = [...sandboxes.sandboxes.keys()];
		if (runner === undefined) throw new Error("no runner");
		sandboxes.boot();
		await runners.tick();
		await job("completed", 1, { conclusion: "cancelled" }, "octo-org/a");
		// Nothing wants it, and GitHub refuses to remove it: its end waits for its next try.
		github.state.failRemove = true;
		clock.now += IDLE_GRACE_MS + 1;
		await runners.tick();
		expect((await store.githubRunnerMachines.get(runner))?.endRetryAt).toBeGreaterThan(clock.now);
		// Given a job just after a pass listed it as ending, a pass that has another repository's job to place.
		afterListing.hook = async () => {
			afterListing.hook = undefined;
			const taken = jobPayload("in_progress", 3, { runner_name: runner }, "octo-org/a");
			await runners.receive("ghr_one", await signed("workflow_job", taken));
		};
		await job("queued", 2, {}, "octo-org/b");
		await settled();
		expect(await store.githubRunnerMachines.get(runner)).toMatchObject({ state: "busy", jobId: 3 });
		expect([...sandboxes.sandboxes.keys()]).toEqual([runner]);
	});

	it("moves a job only forward, whatever order its webhooks come in", async () => {
		const { job, sandboxes, runners } = await setUp();
		await job("completed", 1, { conclusion: "cancelled" });
		await job("queued", 1);
		await job("in_progress", 2);
		await job("queued", 2);
		// Neither late `queued` makes demand: one job ended, the other is running elsewhere.
		expect(sandboxes.sandboxes.size).toBe(0);
		expect((await runners.jobs("ghr_one")).map((item) => [item.id, item.state])).toEqual([
			["2", "in_progress"],
			["1", "completed"],
		]);
	});

	it("counts a repository-scoped integration's runners per repository, each registered on its own", async () => {
		const { job, sandboxes, runners, github } = await setUp({ scope: "repository" });
		await job("queued", 1, {}, "octo-org/a");
		await job("queued", 2, {}, "octo-org/b");
		expect(sandboxes.sandboxes.size).toBe(2);
		sandboxes.boot();
		await runners.tick();
		expect(github.registered.map((runner) => runner.scope)).toEqual([
			{ kind: "repository", repository: "octo-org/a" },
			{ kind: "repository", repository: "octo-org/b" },
		]);
		// A's job ends without its runner: A's spare runner isn't counted for B's next job.
		await job("completed", 1, { conclusion: "cancelled" });
		await job("queued", 3, {}, "octo-org/b");
		expect(sandboxes.sandboxes.size).toBe(3);
	});

	it("runs an integration's pass on one gateway at a time", async () => {
		const { job, sandboxes, broker, store, clock } = await setUp();
		await store.githubRunners.update("ghr_one", (current) => ({
			...current,
			lease: { owner: "gw_other", until: clock.now + 60_000 },
		}));
		await job("queued", 1);
		await broker("gw_two").tick();
		// The other gateway holds the lease: its pass makes the runner, not these.
		expect(sandboxes.sandboxes.size).toBe(0);
		clock.now += 60_001;
		await broker("gw_two").tick();
		expect(sandboxes.sandboxes.size).toBe(1);
	});

	it("merges a burst of webhooks into one pass running and one waiting, and answers each without waiting", async () => {
		const { runners, sandboxes, store, signed, jobPayload, settled } = await setUp({
			room: 100,
			pool: { maxRunners: 100 },
		});
		// Every pass finishes by releasing its lease, after it has read the jobs and made runners: passes are counted
		// there, and the first two stall there while still holding the lease, as a pass calling a slow host would.
		let passes = 0;
		const gate = () => {
			let resolve = () => {};
			const promise = new Promise<void>((done) => {
				resolve = done;
			});
			return { promise, resolve };
		};
		const gates = [gate(), gate()];
		const updateRunners = store.githubRunners.update;
		store.githubRunners.update = async (id, change, expected) => {
			const before = await store.githubRunners.get(id);
			if (before?.lease !== undefined && change(structuredClone(before))?.lease === undefined) {
				const gate = gates[passes++];
				await gate?.promise;
			}
			return updateRunners(id, change, expected);
		};
		const deliver = async (ids: readonly number[]) => {
			const answers = await Promise.all(
				ids.map(async (id) => runners.receive("ghr_one", await signed("workflow_job", jobPayload("queued", id)))),
			);
			expect(answers.map((response) => response.status)).toEqual(ids.map(() => 200));
		};
		const range = (from: number, count: number) => Array.from({ length: count }, (_, index) => from + index);
		// The first delivery's pass reads its job, makes its runner and stalls. It answered without waiting for it.
		await deliver([1]);
		await vi.waitFor(() => expect(passes).toBe(1));
		expect(sandboxes.sandboxes.size).toBe(1);
		// A burst while it runs, the deployment's own pass among it: each answered at once, its job kept.
		await deliver(range(2, 40));
		const ticked = runners.tick();
		expect(await store.githubRunnerJobs.list({ integrationId: "ghr_one" })).toHaveLength(41);
		// The one pass that waited for it reads the burst's jobs, and stalls in its turn; another burst comes meanwhile.
		gates[0]?.resolve();
		await vi.waitFor(() => expect(passes).toBe(2));
		expect(sandboxes.sandboxes.size).toBe(11);
		await deliver(range(42, 10));
		gates[1]?.resolve();
		await settled();
		await ticked;
		// One pass for each stall and one after it: three for the 52 callers, not one each.
		expect(passes).toBe(3);
		// No job was lost: every one is queued, and runners come for all of them, a pass's worth at a time.
		expect(await store.githubRunnerJobs.list({ integrationId: "ghr_one", state: "queued" })).toHaveLength(51);
		for (let pass = 0; pass < 5 && sandboxes.sandboxes.size < 51; pass++) await runners.tick();
		expect(sandboxes.sandboxes.size).toBe(51);
	});

	it("backs off a runner's end while its sandbox can't be deleted, rather than trying on every pass", async () => {
		const { job, sandboxes, runners, store, clock } = await setUp();
		await job("queued", 1);
		const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
		sandboxes.boot();
		await runners.tick();
		let deletes = 0;
		const remove = sandboxes.api.delete;
		sandboxes.api.delete = (...args) => {
			deletes++;
			return remove(...args);
		};
		// Its host can't be reached: the delete fails however often it is tried.
		sandboxes.fail.add("delete");
		await job("in_progress", 1, { runner_name: sandboxId });
		await job("completed", 1, { runner_name: sandboxId, conclusion: "success" });
		expect(deletes).toBe(1);
		// Ten minutes of passes, one every 5 s: tried after 30 s, 1, 2 and 4 minutes, not 120 times.
		for (let tick = 0; tick < 120; tick++) {
			clock.now += 5_000;
			await runners.tick();
		}
		expect(deletes).toBe(5);
		expect(await store.githubRunnerMachines.get(sandboxId)).toMatchObject({ state: "ending", endFailures: 5 });
		// The wait doubles up to a limit.
		expect([1, 2, 3, 4].map(endRetryDelay)).toEqual([30_000, 60_000, 120_000, 240_000]);
		expect(endRetryDelay(50)).toBe(END_RETRY_MAX_MS);
		// Once its host is back, the next try deletes it.
		sandboxes.fail.delete("delete");
		clock.now += END_RETRY_MAX_MS;
		await runners.tick();
		expect(sandboxes.sandboxes.has(sandboxId)).toBe(false);
		expect(await store.githubRunnerMachines.get(sandboxId)).toBeUndefined();
	});

	it("takes a runner it registered off GitHub when it can't start it, and keeps trying while GitHub fails", async () => {
		const { job, sandboxes, runners, github, store, clock } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		sandboxes.fail.add("run");
		github.state.failRemove = true;
		await runners.tick();
		// Registered, not started, and GitHub refused its removal: kept, ending, with its sandbox. Its job still waits,
		// so another runner is made for it meanwhile.
		expect(github.registered).toHaveLength(1);
		expect(await store.githubRunnerMachines.list({ state: "ending" })).toEqual([
			expect.objectContaining({ id: "sbx_1", runnerId: 1 }),
		]);
		expect(sandboxes.sandboxes.has("sbx_1")).toBe(true);
		github.state.failRemove = false;
		sandboxes.fail.delete("run");
		// Tried again only once its wait is over, not on the next pass.
		await runners.tick();
		expect(github.removed).toEqual([]);
		clock.now += END_RETRY_FIRST_MS;
		await runners.tick();
		expect(github.removed).toContain(1);
		expect(await store.githubRunnerMachines.list({ state: "ending" })).toEqual([]);
	});

	it("finds a runner on GitHub by name when its registration stalled before its ID was kept", async () => {
		const { job, sandboxes, runners, github, store, clock } = await setUp();
		await job("queued", 1);
		const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
		// A gateway claimed it and registered it with GitHub, then died.
		await store.githubRunnerMachines.update(sandboxId, (current) => ({
			...current,
			state: "registering",
			claimedAt: clock.now,
			registration: { installationId: 42, scope: { kind: "organization", org: "octo-org", runnerGroupId: 7 } },
		}));
		github.registered.push({ name: sandboxId, labels: [], scope: {} });
		clock.now += 3 * 60_000;
		await runners.tick();
		expect(github.removed).toEqual([1]);
		expect(sandboxes.sandboxes.has(sandboxId)).toBe(false);
	});

	it("ends its runners with its key revoked, and makes no more", async () => {
		const { job, sandboxes, runners, key } = await setUp();
		await job("queued", 1);
		key.revoked = true;
		await runners.tick();
		await job("queued", 2);
		expect(sandboxes.sandboxes.size).toBe(0);
		expect(sandboxes.deletedBy).toEqual([PRINCIPAL.keyId]);
	});

	it("keeps a deleted integration, hidden, until its runners have gone", async () => {
		const { job, sandboxes, runners, store, deliver, clock } = await setUp();
		await job("queued", 1);
		sandboxes.fail.add("delete");
		expect(await runners.retire("ghr_one")).toBe(false);
		expect((await deliver("ping", {})).status).toBe(404);
		expect((await store.githubRunners.get("ghr_one"))?.retiringAt).toBeDefined();
		sandboxes.fail.delete("delete");
		clock.now += END_RETRY_FIRST_MS;
		await runners.tick();
		expect(await store.githubRunners.get("ghr_one")).toBeUndefined();
		expect(sandboxes.sandboxes.size).toBe(0);
		expect(await store.githubRunnerJobs.list()).toEqual([]);
	});

	it("leaves a runner be when its sandbox can't be read", async () => {
		const { job, sandboxes, runners, store } = await setUp();
		await job("queued", 1);
		sandboxes.fail.add("get");
		await runners.tick();
		expect(await store.githubRunnerMachines.list()).toEqual([expect.objectContaining({ state: "booting" })]);
		expect(sandboxes.sandboxes.size).toBe(1);
	});

	it("keeps waiting for room when a runner's sandbox couldn't be placed after its create", async () => {
		const { job, sandboxes, runners, status } = await setUp();
		await job("queued", 1);
		const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
		const sandbox = sandboxes.sandboxes.get(sandboxId);
		if (sandbox === undefined) throw new Error("no sandbox");
		sandbox.state = "error";
		sandbox.placementReason = "insufficient_capacity";
		await runners.tick();
		await runners.tick();
		// Dropped, and the pool waits rather than making another at once.
		expect(sandboxes.sandboxes.size).toBe(0);
		expect(await status()).toMatchObject({ queued: 1, starting: 0, waitingFor: expect.any(String) });
	});

	it("refuses a webhook body larger than any delivery before reading it all", async () => {
		const { runners } = await setUp();
		const response = await runners.receive(
			"ghr_one",
			new Request("https://kantel.example/v1/github-runners/ghr_one/webhook", {
				method: "POST",
				headers: { "x-github-event": "workflow_job" },
				body: "x".repeat(1024 * 1024 + 1),
			}),
		);
		expect(response.status).toBe(413);
	});

	it("stops a pass at its next effect once another gateway has taken its lease", async () => {
		const { job, sandboxes, store, clock } = await setUp();
		const create = sandboxes.api.create;
		let first = true;
		sandboxes.api.create = async (principal, body) => {
			const made = await create(principal, body);
			// A slow first create: its lease ran out, and another gateway took it, filled the pool and released it.
			if (first) {
				first = false;
				await store.githubRunners.update("ghr_one", ({ lease: _lease, ...current }) => current);
			}
			return made;
		};
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, installationId: 42 }));
		for (const id of [1, 2, 3]) {
			await store.githubRunnerJobs.insert({
				id: `ghr_one:${id}`,
				integrationId: "ghr_one",
				accountId: "acc_org",
				jobId: id,
				runId: 1,
				repository: "octo-org/app",
				name: "checks",
				labels: ["kantel-8vcpu"],
				pool: "kantel-8vcpu",
				state: "queued",
				queuedAt: clock.now,
				updatedAt: clock.now,
			});
		}
		await job("queued", 4);
		expect(sandboxes.sandboxes.size).toBe(1);
	});

	it("keeps a pool to its limit across repositories", async () => {
		const { job, sandboxes } = await setUp({ scope: "repository", pool: { maxRunners: 1 } });
		await job("queued", 1, {}, "octo-org/a");
		await job("queued", 2, {}, "octo-org/b");
		expect(sandboxes.sandboxes.size).toBe(1);
	});

	it("takes a runner off GitHub when its job ends while it is being registered", async () => {
		const { job, sandboxes, runners, github, store } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		github.state.onRegister = async (name) => {
			// The job's `completed` webhook marks the runner to end while GitHub registers it.
			await store.githubRunnerMachines.update(name, (current) => ({ ...current, state: "ending", endReason: "test" }));
		};
		await runners.tick();
		github.state.onRegister = undefined;
		await runners.tick();
		expect(github.removed).toEqual([1]);
		expect(sandboxes.runs.filter((run) => run.sandboxId === "sbx_1")).toEqual([]);
		expect(await store.githubRunnerMachines.get("sbx_1")).toBeUndefined();
	});

	it("takes a runner off GitHub where it was registered, though the integration has moved since", async () => {
		const { job, sandboxes, runners, github, store, clock } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		await runners.tick();
		await job("completed", 1, { conclusion: "cancelled" });
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, owner: "other-org", runnerGroupId: 9 }));
		clock.now += IDLE_GRACE_MS + 1;
		await runners.tick();
		expect(github.removedFrom).toEqual([{ kind: "organization", org: "octo-org", runnerGroupId: 7 }]);
	});

	it("deletes a runner sandbox whose record was never written before forgetting a deleted integration", async () => {
		const { sandboxes, runners, store } = await setUp();
		const orphan = await sandboxes.api.create(PRINCIPAL, { labels: { [RUNNER_LABEL]: "ghr_one" } });
		expect(await runners.retire("ghr_one")).toBe(true);
		expect(sandboxes.sandboxes.has(orphan.id)).toBe(false);
		expect(await store.githubRunners.get("ghr_one")).toBeUndefined();
	});

	it("replaces an idle runner that can't take a job: its sandbox stopped, or its runner's command ended", async () => {
		for (const kill of ["sandbox", "command"] as const) {
			const { job, sandboxes, runners, clock } = await setUp();
			await job("queued", 1);
			sandboxes.boot();
			await runners.tick();
			const [first = ""] = [...sandboxes.sandboxes.keys()];
			if (kill === "sandbox") {
				const sandbox = sandboxes.sandboxes.get(first);
				if (sandbox !== undefined) sandbox.state = "stopped";
			} else sandboxes.ended.add("cmd_1");
			await runners.tick();
			expect(sandboxes.sandboxes.has(first)).toBe(false);
			// A command that ends with no job may end again: its replacement waits a little.
			if (kill === "command") {
				expect(sandboxes.sandboxes.size).toBe(0);
				clock.now += FAILED_RETRY_FIRST_MS;
				await runners.tick();
			}
			expect(sandboxes.sandboxes.size).toBe(1);
		}
	});

	describe("while hosts are full", () => {
		const GOOD: RunnerPool = { ...POOL, label: "good", template: "good" };
		const LARGE: RunnerPool = { ...POOL, label: "large", template: "good", resources: { vcpus: 32, memoryMb: 65_536 } };
		const full = () =>
			new KantelError("exhausted", "No host can take a microVM (full)", { reason: "insufficient_capacity" });
		const labels = (label: string) => ({ labels: [label] });
		/** Placement that refuses after the create has answered, as hosts' does, while `fits` says there is no room. */
		const placing = (made: Awaited<ReturnType<typeof setUp>>, fits: (sandboxId: string) => boolean) => {
			made.sandboxes.hooks.onCreated = (id) =>
				queueMicrotask(() => {
					const sandbox = made.sandboxes.sandboxes.get(id);
					if (sandbox === undefined) return;
					const placed = fits(id);
					sandbox.state = placed ? "running" : "error";
					if (!placed) sandbox.placementReason = "insufficient_capacity";
					made.runners.moved("ghr_one", PRINCIPAL.keyId, id, !placed);
				});
		};

		/** GitHub says these are queued still, when it is asked. */
		const stillQueued = (made: Awaited<ReturnType<typeof setUp>>, ...ids: number[]) => {
			for (const id of ids) made.github.jobs.set(id, { status: "queued" });
		};

		it("makes a runner or two for a burst of jobs that find no room, then none until a sign of it", async () => {
			const made = await setUp({ pools: [GOOD, { ...GOOD, label: "same" }] });
			const { job, runners, sandboxes, clock, settled, store } = made;
			placing(made, () => false);
			stillQueued(made, ...Array.from({ length: 40 }, (_, at) => at + 1));
			// All of them known to one pass, so nothing but a refusal keeps it from making a runner for each.
			await job("in_progress", 99, labels("good"));
			for (let id = 1; id <= 40; id++) {
				await store.githubRunnerJobs.insert({
					id: `ghr_one:${id}`,
					integrationId: "ghr_one",
					accountId: "acc_org",
					jobId: id,
					runId: 900,
					repository: "octo-org/app",
					name: `job ${id}`,
					labels: [id % 2 === 0 ? "good" : "same"],
					pool: id % 2 === 0 ? "good" : "same",
					state: "queued",
					queuedAt: clock.now,
					updatedAt: clock.now,
				});
			}
			await runners.tick();
			await settled();
			const burst = sandboxes.created.length;
			expect(burst).toBeLessThanOrEqual(3);
			// An hour of passes with nothing to say there is room: a look now and then, never one per job or kind.
			for (const end = clock.now + 3_600_000; clock.now < end; clock.now += 5_000) {
				await runners.tick();
				await settled();
			}
			expect(sandboxes.created.length - burst).toBeLessThanOrEqual(16);
			// One sandbox gone is one runner made, whichever of the kinds it is for.
			const before = sandboxes.created.length;
			clock.now += HOST_REPORT_MS;
			runners.freed({ hostId: "host_one" });
			await settled();
			expect(sandboxes.created.length - before).toBe(1);
		});

		it("gives a newer job that fits its runner, though ten older ones fit nowhere", async () => {
			const made = await setUp({ pools: [LARGE, GOOD] });
			const { job, runners, sandboxes, clock, settled, store } = made;
			let room = 0;
			placing(made, (id) => {
				const label = (sandboxes.sandboxes.get(id)?.labels as Record<string, string> | undefined)?.[
					"kantel.dev/github-runner-pool"
				];
				return label === "good" && room-- > 0;
			});
			stillQueued(made, ...Array.from({ length: 12 }, (_, at) => at + 1));
			for (let id = 1; id <= 10; id++) await job("queued", id, labels("large"));
			clock.now += 1_000;
			const kinds = async () => (await store.githubRunnerMachines.list()).map((machine) => machine.pool);
			// Not known to be refused itself, it is tried at once.
			room = 1;
			await job("queued", 11, labels("good"));
			expect(await kinds()).toEqual(["good"]);
			// Refused once too, a sign of room is still its turn after the older ones'.
			await job("queued", 12, labels("good"));
			for (const wait of [HOST_REPORT_MS, ROOM_PROBE_MS, 2 * ROOM_PROBE_MS]) {
				clock.now += wait;
				await runners.tick();
				await settled();
			}
			expect(await kinds()).toEqual(["good"]);
			// Too soon for the next look, so only the sign says to try.
			clock.now += 1.5 * ROOM_PROBE_MS;
			room = 1;
			runners.freed({ hostId: "host_one" });
			await settled();
			expect(await kinds()).toEqual(["good", "good"]);
		});

		it("makes no second runner where one being ended is given a job as room is told of", async () => {
			const made = await setUp({ pools: [{ ...GOOD, maxRunners: 1 }] });
			const { job, runners, sandboxes, clock, github, store, afterListing, signed, jobPayload } = made;
			placing(made, () => true);
			await job("queued", 1, labels("good"));
			// Another runner takes its job, so its own is ended for want of one. GitHub doesn't let go of it yet.
			await job("in_progress", 1, { ...labels("good"), runner_name: "elsewhere" });
			github.state.failRemove = true;
			clock.now += IDLE_GRACE_MS + 1;
			await runners.tick();
			expect(await store.githubRunnerMachines.list()).toEqual([expect.objectContaining({ state: "ending" })]);
			// A pass has listed it so when a webhook says it was given a job after all, which keeps it, and its place.
			const taken = await signed(
				"workflow_job",
				jobPayload("in_progress", 2, { ...labels("good"), runner_name: "sbx_1" }),
			);
			afterListing.hook = async () => {
				afterListing.hook = undefined;
				await runners.receive("ghr_one", taken);
			};
			runners.freed({ hostId: "host_one", many: true });
			await job("queued", 3, labels("good"));
			expect(sandboxes.created).toHaveLength(1);
			expect(await store.githubRunnerMachines.list()).toEqual([
				expect.objectContaining({ id: "sbx_1", state: "busy" }),
			]);
		});

		it("keeps a sign of room that comes, on another gateway, before a refusal is recorded", async () => {
			for (const many of [true, false]) {
				const { job, broker, sandboxes, clock, settled, store } = await setUp({ pools: [GOOD] });
				const other = broker("gw_two");
				await other.tick();
				await job("queued", 1, labels("good"));
				// Placement refuses it, and a host comes (or a sandbox goes) before any pass has looked.
				const sandbox = sandboxes.sandboxes.get("sbx_1");
				if (sandbox === undefined) throw new Error("no sandbox");
				sandbox.state = "error";
				sandbox.placementReason = "insufficient_capacity";
				clock.now += 10;
				other.freed({ hostId: "host_one", ...(many ? { many } : {}) });
				await settled();
				clock.now += 10;
				await other.tick();
				expect(sandboxes.created).toHaveLength(2);
				expect(await store.githubRunnerMachines.list()).toEqual([
					expect.objectContaining({ id: "sbx_2", state: "booting" }),
				]);
			}
		});

		it("has a kind that fails for a reason of its own wait on its own, longer each time, whatever room comes", async () => {
			const broken: RunnerPool = { ...POOL, label: "broken", template: "broken" };
			const made = await setUp({ pools: [broken, GOOD] });
			const { job, runners, sandboxes, clock, settled } = made;
			stillQueued(made, 1, 2, 3);
			let tries = 0;
			sandboxes.hooks.refuse = (template) => {
				if (template !== "broken") return undefined;
				tries++;
				return new KantelError("not_found", "No sticky disk named cache");
			};
			await job("queued", 1, labels("broken"));
			// The newer job of a kind on the same hosts isn't held up.
			await job("queued", 2, labels("good"));
			expect(sandboxes.created).toEqual(["good"]);
			for (const end = clock.now + 3_600_000; clock.now < end; clock.now += 5_000) {
				runners.freed({ hostId: "host_one", many: true });
				await runners.tick();
				await settled();
			}
			expect(tries).toBeLessThanOrEqual(12);
			expect(tries).toBeGreaterThanOrEqual(8);
			sandboxes.hooks.refuse = () => full();
			await job("queued", 3, labels("good"));
			// Nor does want of room on their hosts reset its wait.
			expect(tries).toBeLessThanOrEqual(12);
		});

		it("waits longer each time a kind's registration fails, and a sign of room changes nothing", async () => {
			const made = await setUp({ pools: [GOOD] });
			const { job, runners, sandboxes, clock, settled, github, status } = made;
			placing(made, () => true);
			github.state.onRegister = async () => {
				throw new KantelError("unavailable", "GitHub answered 403");
			};
			stillQueued(made, 1);
			await job("queued", 1, labels("good"));
			await settled();
			expect(sandboxes.created).toHaveLength(1);
			for (const end = clock.now + 3_600_000; clock.now < end; clock.now += 5_000) {
				runners.freed({ hostId: "host_one", many: true });
				await runners.tick();
				await settled();
			}
			expect(sandboxes.created.length).toBeLessThanOrEqual(12);
			expect(await status()).toMatchObject({ waitingFor: expect.stringContaining("403") });
			// Once GitHub takes it, its next try is a runner that stays.
			github.state.onRegister = undefined;
			clock.now += 10 * 60_000;
			await runners.tick();
			await settled();
			expect(await status()).toMatchObject({ idle: 1 });
		});

		it("takes as a sign only what a kind's hosts have, or for an account at its limit any sandbox of its own", async () => {
			const pool = { ...GOOD, poolId: "pool_one", hostLabels: { site: "local" } };
			const made = await setUp({ pools: [pool] });
			const { job, runners, sandboxes, clock, settled, hosts } = made;
			stillQueued(made, 1);
			hosts.set("host_local", { labels: { site: "local" }, counted: true });
			let tries = 0;
			let reason: "insufficient_capacity" | "account_limit" = "insufficient_capacity";
			sandboxes.hooks.refuse = () => {
				tries++;
				return new KantelError("exhausted", "No room", { reason });
			};
			await job("queued", 1, labels("good"));
			// Past its first looks for room, so that only a sign has it tried.
			const looks = async () => {
				for (const wait of [HOST_REPORT_MS, ROOM_PROBE_MS, 2 * ROOM_PROBE_MS, HOST_REPORT_MS]) {
					clock.now += wait;
					await runners.tick();
					await settled();
				}
			};
			const triedOn = async (sign: Parameters<typeof runners.freed>[0]) => {
				const before = tries;
				runners.freed(sign);
				await settled();
				return tries - before;
			};
			await looks();
			expect(await triedOn({ hostId: "host_one", poolId: "pool_one", accountId: "acc_org" })).toBe(0);
			expect(await triedOn({ hostId: "host_one", poolId: "pool_two", accountId: "acc_org" })).toBe(0);
			reason = "account_limit";
			expect(await triedOn({ hostId: "host_local", poolId: "pool_one", accountId: "acc_other" })).toBe(1);
			await looks();
			// Nothing else takes a sandbox off what it runs, though the kind's own hosts have room.
			expect(await triedOn({ hostId: "host_one", poolId: "pool_two", accountId: "acc_other" })).toBe(0);
			expect(await triedOn({ hostId: "host_local", poolId: "pool_one", accountId: "acc_other" })).toBe(0);
			expect(await triedOn({ hostId: "host_local", poolId: "pool_one", many: true })).toBe(0);
			expect(await triedOn({ hostId: "host_one", poolId: "pool_two", accountId: "acc_org" })).toBe(1);
		});

		it("records a sign that comes as the one before it finishes being recorded", async () => {
			// However many turns after the first one's write the second comes, up to well past its pass starting.
			for (let turns = 0; turns <= 12; turns++) {
				const made = await setUp({ pools: [GOOD] });
				const { job, runners, sandboxes, clock, settled, store } = made;
				stillQueued(made, 1);
				sandboxes.hooks.refuse = full;
				/** The signs recorded so far: each begins a round. */
				const rounds = async () => {
					const record = await store.githubRunners.get("ghr_one");
					return Object.values(record?.backoff ?? {})[0]?.room?.round ?? 0;
				};
				await job("queued", 1, labels("good"));
				for (const wait of [HOST_REPORT_MS, ROOM_PROBE_MS, HOST_REPORT_MS]) {
					clock.now += wait;
					await runners.tick();
					await settled();
				}
				const before = await rounds();
				const update = store.githubRunners.update.bind(store.githubRunners);
				vi.spyOn(store.githubRunners, "update").mockImplementationOnce(async (id, change, known) => {
					const written = await update(id, change, known);
					let left = turns;
					const second = () => (left-- > 0 ? queueMicrotask(second) : runners.freed({ hostId: "host_one" }));
					second();
					return written;
				});
				runners.freed({ hostId: "host_one" });
				await settled();
				expect((await rounds()) - before, `${turns} turns after`).toBe(2);
			}
		});

		it("costs a sign of room next to nothing while nothing waits, and nothing where no kind's hosts are", async () => {
			const { runners, store, settled, job } = await setUp({ pools: [{ ...GOOD, poolId: "pool_one" }] });
			await runners.tick();
			const list = vi.spyOn(store.githubRunners, "list");
			const get = vi.spyOn(store.githubRunners, "get");
			const update = vi.spyOn(store.githubRunners, "update");
			for (let at = 0; at < 50; at++) runners.freed({ hostId: "host_one", poolId: "pool_two", many: true });
			await settled();
			expect(get).not.toHaveBeenCalled();
			for (let at = 0; at < 50; at++) runners.freed({ hostId: "host_one", poolId: "pool_one" });
			await settled();
			// Those that come together share a read.
			expect(get.mock.calls.length).toBeLessThanOrEqual(2);
			expect(list).not.toHaveBeenCalled();
			expect(update).not.toHaveBeenCalled();
			expect((await job("queued", 1, labels("good"))).status).toBe(200);
		});
	});

	it("keeps a runner GitHub gave a job while it was being ended for want of one", async () => {
		const { job, sandboxes, runners, github, store, clock } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		await runners.tick();
		const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
		await job("completed", 1, { conclusion: "cancelled" });
		clock.now += IDLE_GRACE_MS + 1;
		// GitHub refuses the removal: it has just given the runner another job.
		github.state.failRemove = true;
		await runners.tick();
		expect((await store.githubRunnerMachines.get(sandboxId))?.state).toBe("ending");
		await job("in_progress", 2, { runner_name: sandboxId });
		github.state.failRemove = false;
		await runners.tick();
		expect((await store.githubRunnerMachines.get(sandboxId))?.state).toBe("busy");
		expect(sandboxes.sandboxes.has(sandboxId)).toBe(true);
		// The failed removal's wait went with that end: the job's end deletes it at once.
		await job("completed", 2, { runner_name: sandboxId, conclusion: "success" });
		expect(sandboxes.sandboxes.has(sandboxId)).toBe(false);
		expect(await store.githubRunnerMachines.get(sandboxId)).toBeUndefined();
	});

	it("lets a runner finish its job when its pool is renamed", async () => {
		const { job, sandboxes, runners, store } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		await runners.tick();
		const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
		await job("in_progress", 1, { runner_name: sandboxId });
		await store.githubRunners.update("ghr_one", (current) => ({
			...current,
			pools: [{ ...POOL, label: "kantel-16vcpu" }],
		}));
		await runners.tick();
		expect(sandboxes.sandboxes.has(sandboxId)).toBe(true);
		await job("completed", 1, { runner_name: sandboxId, conclusion: "success" });
		await runners.tick();
		expect(sandboxes.sandboxes.has(sandboxId)).toBe(false);
	});

	it("follows a runner made under the old owner to its end after the owner changes, without moving the installation", async () => {
		const { job, sandboxes, runners, store } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		await runners.tick();
		const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
		await job("in_progress", 1, { runner_name: sandboxId });
		await store.githubRunners.update("ghr_one", ({ installationId: _installation, ...current }) => ({
			...current,
			owner: "new-org",
		}));
		// GitHub gives the same runner another of the old owner's jobs: its job is recorded, for polling to find.
		await job("in_progress", 3, { runner_name: sandboxId });
		expect(await store.githubRunnerJobs.get("ghr_one:3")).toMatchObject({ state: "in_progress", installationId: 42 });
		expect((await job("completed", 1, { runner_name: sandboxId, conclusion: "success" })).status).toBe(200);
		await runners.tick();
		expect(sandboxes.sandboxes.has(sandboxId)).toBe(false);
		expect((await store.githubRunners.get("ghr_one"))?.installationId).toBeUndefined();
		// A new job of the old owner is still nobody's.
		expect((await job("queued", 2)).status).toBe(202);
	});

	it("acts on a delivery only within the installation that sent it, whatever names it carries", async () => {
		const { job, deliver, sandboxes, runners, store } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		await runners.tick();
		const [victim = ""] = [...sandboxes.sandboxes.keys()];
		// Another owner's installation names our runner in its own job's signed `completed`: nothing happens to it.
		const foreign = await deliver("workflow_job", {
			action: "completed",
			installation: { id: 77 },
			repository: { full_name: "attacker/app" },
			workflow_job: {
				id: 500,
				run_id: 1,
				name: "x",
				labels: ["kantel-8vcpu"],
				runner_name: victim,
				conclusion: "success",
			},
		});
		expect(foreign.status).toBe(202);
		expect(sandboxes.sandboxes.has(victim)).toBe(true);
		expect((await store.githubRunnerMachines.get(victim))?.state).toBe("idle");
		// The owner changes while a delivery about a new job of the old owner is in flight: it records nothing.
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, owner: "new-org" }));
		expect((await job("queued", 2)).status).toBe(202);
		expect(await store.githubRunnerJobs.get("ghr_one:2")).toBeUndefined();
	});

	it("forgets an account's runner records whose integration is already gone", async () => {
		const { store, runners, clock } = await setUp();
		await store.githubRunnerMachines.put({
			id: "sbx_stray",
			integrationId: "ghr_gone",
			accountId: "acc_org",
			pool: "kantel-8vcpu",
			state: "idle",
			createdAt: clock.now,
			expiresAt: clock.now + 60_000,
			updatedAt: clock.now,
		});
		await runners.forgetAccount("acc_org");
		expect(await store.githubRunnerMachines.list({ accountId: "acc_org" })).toEqual([]);
		expect(await store.githubRunners.list({ accountId: "acc_org" })).toEqual([]);
	});

	it("leaves a runner that took a job after a pass saw it ending for want of one", async () => {
		const { job, sandboxes, runners, github, store, clock, afterListing } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		await runners.tick();
		const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
		await job("completed", 1, { conclusion: "cancelled" });
		clock.now += IDLE_GRACE_MS + 1;
		github.state.failRemove = true;
		await runners.tick();
		expect((await store.githubRunnerMachines.get(sandboxId))?.state).toBe("ending");
		github.state.failRemove = false;
		// The next pass lists it ending; GitHub's in_progress lands before that pass acts on it, and does what a webhook
		// does (here straight to the store: a delivery would wait for this pass).
		let once = true;
		afterListing.hook = async () => {
			if (!once) return;
			once = false;
			await store.githubRunnerMachines.update(
				sandboxId,
				({ unused: _unused, endingAt: _at, endReason: _why, ...rest }) => ({
					...rest,
					state: "busy",
					tookJob: true,
					jobId: 2,
				}),
			);
		};
		await runners.tick();
		afterListing.hook = undefined;
		expect((await store.githubRunnerMachines.get(sandboxId))?.state).toBe("busy");
		expect(sandboxes.sandboxes.has(sandboxId)).toBe(true);
	});

	it("stops a pass at its next effect once account cleanup on the same gateway has taken its lease", async () => {
		const { sandboxes, runners, store } = await setUp();
		const create = sandboxes.api.create;
		let first = true;
		sandboxes.api.create = async (principal, body) => {
			const made = await create(principal, body);
			if (first) {
				first = false;
				await runners.forgetAccount("acc_org");
			}
			return made;
		};
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, installationId: 42 }));
		for (const id of [1, 2, 3]) {
			await store.githubRunnerJobs.insert({
				id: `ghr_one:${id}`,
				integrationId: "ghr_one",
				accountId: "acc_org",
				jobId: id,
				runId: 1,
				repository: "octo-org/app",
				name: "checks",
				labels: ["kantel-8vcpu"],
				pool: "kantel-8vcpu",
				installationId: 42,
				state: "queued",
				queuedAt: 0,
				updatedAt: 0,
			});
		}
		await runners.tick();
		// One create was under way when cleanup took over; nothing more was made.
		expect(sandboxes.sandboxes.size).toBe(1);
		expect(await store.githubRunners.get("ghr_one")).toBeUndefined();
	});

	it("takes a registration off GitHub when cleanup took the lease while GitHub registered it", async () => {
		const { job, sandboxes, runners, github, store, clock } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		// Account cleanup takes the lease (and finds no runner on GitHub yet) while GitHub registers this one.
		github.state.onRegister = async () => {
			await store.githubRunners.update("ghr_one", (current) => ({
				...current,
				lease: { owner: "cleanup", until: clock.now + 60_000 },
			}));
		};
		await runners.tick();
		github.state.onRegister = undefined;
		expect(github.registered).toHaveLength(1);
		expect(github.removed).toEqual([1]);
		expect(sandboxes.runs).toEqual([]);
	});

	it("binds the installation only from its own owner's deliveries", async () => {
		const { deliver, store, sandboxes } = await setUp();
		const from = (owner: string, installation: number) =>
			deliver("workflow_job", {
				action: "queued",
				installation: { id: installation },
				repository: { full_name: `${owner}/app` },
				workflow_job: { id: installation, run_id: 1, name: "checks", labels: ["kantel-8vcpu"] },
			});
		await from("octo-org", 42);
		expect((await from("other-org", 99)).status).toBe(202);
		expect((await store.githubRunners.get("ghr_one"))?.installationId).toBe(42);
		expect(sandboxes.sandboxes.size).toBe(1);
	});

	const COMMITTING = {
		stickyDisks: [{ disk: "ci-cache", path: "/var/lib/ci", commit: { branches: ["main"], beforeCommit: "prune" } }],
	};
	const SCHEDULED_MAIN = { event: "schedule", headBranch: "main", headRepository: "octo-org/app" };

	it("commits a runner's sticky disk only after a successful scheduled job of a branch it commits from", async () => {
		const cases = [
			{ run: SCHEDULED_MAIN, conclusion: "success", commits: 1 },
			// A tag named after the branch: GitHub's `head_branch` is the tag's name for a push or a manual run of it, and
			// neither the run nor the job tells a tag from a branch, so neither event commits, whatever the name.
			{ run: { ...SCHEDULED_MAIN, event: "push" }, conclusion: "success", commits: 0 },
			{ run: { ...SCHEDULED_MAIN, event: "workflow_dispatch" }, conclusion: "success", commits: 0 },
			// A fork's pull request from its own `main`: the run's event and head repository say so.
			{
				run: { event: "pull_request", headBranch: "main", headRepository: "fork/app" },
				conclusion: "success",
				commits: 0,
			},
			{ run: { ...SCHEDULED_MAIN, headRepository: "fork/app" }, conclusion: "success", commits: 0 },
			{ run: { ...SCHEDULED_MAIN, headBranch: "feature" }, conclusion: "success", commits: 0 },
			{ run: SCHEDULED_MAIN, conclusion: "failure", commits: 0 },
		];
		for (const { run, conclusion, commits } of cases) {
			const { job, sandboxes, runners, github } = await setUp({ pool: COMMITTING });
			github.runs.set(900, run);
			await job("queued", 1);
			sandboxes.boot();
			await runners.tick();
			const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
			await job("in_progress", 1, { runner_name: sandboxId, runner_id: 1 });
			await job("completed", 1, { runner_name: sandboxId, runner_id: 1, conclusion });
			await runners.tick();
			expect(sandboxes.commits).toEqual(commits === 0 ? [] : [{ sandboxId, disk: "ci-cache" }]);
			expect(sandboxes.execs).toEqual(commits === 0 ? [] : [{ sandboxId, command: "prune" }]);
			expect(sandboxes.sandboxes.has(sandboxId)).toBe(false);
		}
	});

	it("commits only for a job GitHub ran on the very runner it registered, whatever that runner is named", async () => {
		for (const scope of ["organization", "repository"] as const) {
			// The runner it registered is GitHub's runner 1; another, given the same name, is runner 99.
			for (const { runnerId, commits } of [
				{ runnerId: 99, commits: 0 },
				{ runnerId: 1, commits: 1 },
			]) {
				const { job, sandboxes, runners, github } = await setUp({ pool: COMMITTING, scope });
				github.runs.set(900, SCHEDULED_MAIN);
				await job("queued", 1);
				sandboxes.boot();
				await runners.tick();
				const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
				// Its `in_progress` never came: the completion alone is enough.
				await job("completed", 1, { runner_name: sandboxId, runner_id: runnerId, conclusion: "success" });
				await runners.tick();
				expect(sandboxes.commits).toHaveLength(commits);
				expect(sandboxes.sandboxes.has(sandboxId)).toBe(false);
			}
		}
	});

	it("commits when polling finds a job succeeded on its runner, as its webhook would have", async () => {
		for (const { runnerId, commits } of [
			{ runnerId: 1, commits: 1 },
			{ runnerId: 99, commits: 0 },
		]) {
			const { job, sandboxes, runners, github, clock } = await setUp({ pool: COMMITTING });
			github.runs.set(900, SCHEDULED_MAIN);
			await job("queued", 1);
			sandboxes.boot();
			await runners.tick();
			const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
			await job("in_progress", 1, { runner_name: sandboxId, runner_id: 1 });
			// Its `completed` never comes; GitHub says, when asked, how it ended and on which runner.
			github.jobs.set(1, { status: "completed", conclusion: "success", runId: 900, runnerId });
			clock.now += JOB_CHECK_EVERY_MS + 1;
			await runners.tick();
			await runners.tick();
			expect(sandboxes.commits).toHaveLength(commits);
			expect(sandboxes.sandboxes.has(sandboxId)).toBe(false);
		}
	});

	it("keeps its lease through a long beforeCommit, so only it commits, and commits nothing once the lease is taken", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			for (const takenOver of [false, true]) {
				const { job, sandboxes, runners, broker, github, clock } = await setUp({ pool: COMMITTING });
				github.runs.set(900, SCHEDULED_MAIN);
				await job("queued", 1);
				sandboxes.boot();
				await runners.tick();
				const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
				let finish: (code: number) => void = () => undefined;
				const started = new Promise<void>((resolve) => {
					// The first waits until the test finishes it; any other gateway's would answer at once.
					sandboxes.hooks.onExec = () => {
						sandboxes.hooks.onExec = undefined;
						resolve();
						return new Promise<number>((done) => {
							finish = done;
						});
					};
				});
				await job("in_progress", 1, { runner_name: sandboxId, runner_id: 1 });
				// The completion's pass ends the runner, and waits on its beforeCommit.
				const completed = job("completed", 1, { runner_name: sandboxId, runner_id: 1, conclusion: "success" });
				await started;
				clock.now += LEASE_MS - 1_000;
				await vi.advanceTimersByTimeAsync(LEASE_RENEW_MS);
				// Past the lease the pass took: renewed, so another gateway's pass leaves the runner to it.
				clock.now += LEASE_MS - 1_000;
				await broker("gw_two").tick();
				expect(sandboxes.execs).toHaveLength(1);
				// Account cleanup takes the lease whoever holds it: the pass stops before it publishes.
				if (takenOver) await runners.forgetAccount("acc_org");
				finish(0);
				await completed;
				expect(sandboxes.commits).toEqual(takenOver ? [] : [{ sandboxId, disk: "ci-cache" }]);
				expect(sandboxes.execs).toHaveLength(1);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("ignores jobs no pool takes, and records those of repositories it doesn't serve", async () => {
		const { deliver, job, sandboxes, runners } = await setUp({ repositories: ["octo-org/other"] });
		await deliver("workflow_job", {
			action: "queued",
			installation: { id: 42 },
			repository: { full_name: "octo-org/app" },
			workflow_job: { id: 5, run_id: 9, name: "linux", labels: ["ubuntu-latest"] },
		});
		await job("queued", 6);
		expect(sandboxes.sandboxes.size).toBe(0);
		expect(await runners.jobs("ghr_one")).toEqual([
			expect.objectContaining({ id: "6", state: "ignored", reason: expect.stringContaining("octo-org/app") }),
		]);
	});

	it("gives a pool that names its repositories only their jobs, and registers each runner on its job's repository", async () => {
		const { deliver, sandboxes, runners, github, status } = await setUp({
			owner: "lleverage-ai",
			scope: "repository",
			pools: [
				{ ...POOL, repositories: ["lleverage-ai/lleverage"] },
				{ ...POOL, label: "kantel-public-8vcpu", template: "public", repositories: ["Lleverage-AI/Kantel"] },
			],
		});
		const queued = (id: number, repository: string, label: string) =>
			deliver("workflow_job", {
				action: "queued",
				installation: { id: 42 },
				repository: { full_name: repository },
				workflow_job: { id, run_id: 900, name: `job ${id}`, labels: [label] },
			});
		// kantel asks for lleverage's pool: recorded, ignored, and no runner.
		expect((await queued(1, "lleverage-ai/kantel", "kantel-8vcpu")).status).toBe(200);
		expect(sandboxes.sandboxes.size).toBe(0);
		expect(await status()).toMatchObject({ label: "kantel-8vcpu", queued: 0, starting: 0 });
		expect(await runners.jobs("ghr_one")).toEqual([
			expect.objectContaining({
				id: "1",
				repository: "lleverage-ai/kantel",
				pool: "kantel-8vcpu",
				state: "ignored",
				reason: "lleverage-ai/kantel isn't one of pool kantel-8vcpu's repositories",
			}),
		]);
		// Its later events don't move it on.
		await deliver("workflow_job", {
			action: "in_progress",
			installation: { id: 42 },
			repository: { full_name: "lleverage-ai/kantel" },
			workflow_job: { id: 1, run_id: 900, name: "job 1", labels: ["kantel-8vcpu"], runner_name: "someone-else" },
		});
		expect(await runners.jobs("ghr_one")).toEqual([expect.objectContaining({ id: "1", state: "ignored" })]);
		// lleverage's job gets a runner from its pool, registered on lleverage; kantel's from its own, on kantel.
		await queued(2, "lleverage-ai/lleverage", "kantel-8vcpu");
		await queued(3, "lleverage-ai/kantel", "kantel-public-8vcpu");
		expect(sandboxes.sandboxes.size).toBe(2);
		sandboxes.boot();
		await runners.tick();
		expect(github.registered).toEqual([
			expect.objectContaining({
				labels: ["self-hosted", "linux", "x64", "kantel-8vcpu"],
				scope: { kind: "repository", repository: "lleverage-ai/lleverage" },
			}),
			expect.objectContaining({
				labels: ["self-hosted", "linux", "x64", "kantel-public-8vcpu"],
				scope: { kind: "repository", repository: "lleverage-ai/kantel" },
			}),
		]);
		expect(await runners.jobs("ghr_one")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "2", pool: "kantel-8vcpu", state: "queued" }),
				expect.objectContaining({ id: "3", pool: "kantel-public-8vcpu", state: "queued" }),
			]),
		);
	});

	it("deletes a busy runner's sandbox once it is in error, without waiting for GitHub to give up on its job", async () => {
		const { job, sandboxes, runners, clock, store } = await setUp();
		await job("queued", 1);
		const [sandboxId] = [...sandboxes.sandboxes.keys()];
		sandboxes.boot();
		await runners.tick();
		await job("in_progress", 1, { runner_name: sandboxId });
		const sandbox = sandboxes.sandboxes.get(sandboxId ?? "");
		if (sandbox === undefined) throw new Error("no sandbox");
		sandbox.state = "error";
		// Looked at with its job, every few minutes.
		await runners.tick();
		expect(sandboxes.sandboxes.has(sandboxId ?? "")).toBe(true);
		clock.now += JOB_CHECK_EVERY_MS + 1;
		await runners.tick();
		expect(sandboxes.sandboxes.has(sandboxId ?? "")).toBe(false);
		expect(await store.githubRunnerMachines.list()).toEqual([]);
		expect((await store.githubRunners.get("ghr_one"))?.lastError?.message).toMatch(
			/failed while busy: its sandbox is in error/,
		);
	});

	it("ends a busy runner whose sandbox was lost with its host, so it no longer counts against the limit", async () => {
		const { job, sandboxes, runners, clock, store } = await setUp();
		await job("queued", 1);
		const [sandboxId] = [...sandboxes.sandboxes.keys()];
		sandboxes.boot();
		await runners.tick();
		await job("in_progress", 1, { runner_name: sandboxId });
		const sandbox = sandboxes.sandboxes.get(sandboxId ?? "");
		if (sandbox === undefined) throw new Error("no sandbox");
		sandbox.state = "lost";
		clock.now += JOB_CHECK_EVERY_MS + 1;
		await runners.tick();
		expect(sandboxes.sandboxes.has(sandboxId ?? "")).toBe(false);
		expect(await store.githubRunnerMachines.list()).toEqual([]);
		expect((await store.githubRunners.get("ghr_one"))?.lastError?.message).toMatch(
			/failed while busy: its sandbox was lost/,
		);
	});

	it("reads an App's PKCS #1 key as GitHub gives it", async () => {
		const pair = await crypto.subtle.generateKey(
			{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
			true,
			["sign", "verify"],
		);
		const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
		// PKCS #8's RSA key is its 26-byte header and the PKCS #1 key: what GitHub's PEM holds.
		const pkcs1 = pkcs8.slice(26);
		const pem = (label: string, bytes: Uint8Array) =>
			`-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...bytes)).replace(/.{64}/g, "$&\n")}\n-----END ${label}-----\n`;
		await expect(importAppKey(pem("RSA PRIVATE KEY", pkcs1))).resolves.toBeDefined();
		await expect(importAppKey(pem("PRIVATE KEY", pkcs8))).resolves.toBeDefined();
		await expect(importAppKey("not a key")).rejects.toThrow(/PEM/);
	});

	it("skips passes, wakes and redundant lastWebhookAt writes for deliveries that change nothing a pass acts on", async () => {
		const { deliver, job, sandboxes, runners, store, clock, wakes } = await setUp({
			repositories: ["octo-org/app"],
		});
		// Keep background reconcile out of the count of passes.
		await store.githubRunners.update("ghr_one", (current) => ({
			...current,
			reconcileAt: clock.now + RECONCILE_EVERY_MS,
		}));
		// Each pass takes a lease of its own.
		let passes = 0;
		let holder: string | undefined;
		let integrationWrites = 0;
		const updateRunners = store.githubRunners.update;
		store.githubRunners.update = async (id, change, expected) => {
			const updated = await updateRunners(id, change, expected);
			if (updated !== undefined) integrationWrites++;
			if (updated?.lease !== undefined && updated.lease.owner !== holder) {
				holder = updated.lease.owner;
				passes++;
			}
			return updated;
		};
		let jobGets = 0;
		const getJob = store.githubRunnerJobs.get;
		store.githubRunnerJobs.get = async (id) => {
			jobGets++;
			return getJob(id);
		};

		// First delivery binds installationId and writes lastWebhookAt, but an unmatched queued job starts no pass or wake
		// and does not even probe the jobs table.
		expect(
			(
				await deliver("workflow_job", {
					action: "queued",
					installation: { id: 42 },
					repository: { full_name: "octo-org/other" },
					workflow_job: { id: 10, run_id: 1, name: "gh-hosted", labels: ["ubuntu-latest"] },
				})
			).status,
		).toBe(200);
		expect((await store.githubRunners.get("ghr_one"))?.installationId).toBe(42);
		expect((await store.githubRunners.get("ghr_one"))?.lastWebhookAt).toBe(clock.now);
		expect(integrationWrites).toBe(1);
		expect(passes).toBe(0);
		expect(wakes).toEqual([]);
		expect(jobGets).toBe(0);

		// Within LAST_WEBHOOK_EVERY_MS: unmatched queued/completed, waiting, and excluded-repo deliveries do not rewrite
		// lastWebhookAt, do not run a pass, and do not wake the deployment.
		clock.now += 10_000;
		integrationWrites = 0;
		await deliver("workflow_job", {
			action: "queued",
			installation: { id: 42 },
			repository: { full_name: "octo-org/other" },
			workflow_job: { id: 11, run_id: 1, name: "gh-hosted", labels: ["ubuntu-latest"] },
		});
		await deliver("workflow_job", {
			action: "completed",
			installation: { id: 42 },
			repository: { full_name: "octo-org/other" },
			workflow_job: {
				id: 11,
				run_id: 1,
				name: "gh-hosted",
				labels: ["ubuntu-latest"],
				runner_name: "GitHub Actions 4",
				conclusion: "success",
			},
		});
		await job("waiting", 12);
		await job("queued", 13, {}, "octo-org/excluded");
		expect(integrationWrites).toBe(0);
		expect(passes).toBe(0);
		expect(wakes).toEqual([]);

		// Once LAST_WEBHOOK_EVERY_MS has passed, the next delivery refreshes lastWebhookAt once (still no pass or wake).
		clock.now += LAST_WEBHOOK_EVERY_MS;
		await deliver("workflow_job", {
			action: "queued",
			installation: { id: 42 },
			repository: { full_name: "octo-org/other" },
			workflow_job: { id: 14, run_id: 1, name: "gh-hosted", labels: ["ubuntu-latest"] },
		});
		expect((await store.githubRunners.get("ghr_one"))?.lastWebhookAt).toBe(clock.now);
		expect(integrationWrites).toBe(1);
		expect(passes).toBe(0);
		expect(wakes).toEqual([]);

		// Matching queued, runner binding (in_progress), and runner end (completed) each start a pass and wake once;
		// redelivering any of them is a no-op with no pass or wake.
		await job("queued", 20);
		expect(passes).toBe(1);
		expect(wakes).toHaveLength(1);
		await job("queued", 20);
		expect(passes).toBe(1);
		expect(wakes).toHaveLength(1);

		sandboxes.boot();
		await runners.tick();
		const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
		passes = 0;
		wakes.length = 0;

		await job("in_progress", 20, { runner_name: sandboxId });
		expect(passes).toBe(1);
		expect(wakes).toHaveLength(1);
		await job("in_progress", 20, { runner_name: sandboxId });
		expect(passes).toBe(1);
		expect(wakes).toHaveLength(1);

		await job("completed", 20, { runner_name: sandboxId, conclusion: "success" });
		expect(passes).toBe(2);
		expect(wakes).toHaveLength(2);
		await job("completed", 20, { runner_name: sandboxId, conclusion: "success" });
		expect(passes).toBe(2);
		expect(wakes).toHaveLength(2);
		expect(sandboxes.sandboxes.size).toBe(0);
	});

	it("rejects rotated or deleted webhook secrets at once across replicas even with cached verification keys", async () => {
		const { deliver, broker, runners, store, signed } = await setUp();
		const unmatched = {
			action: "queued",
			installation: { id: 42 },
			repository: { full_name: "octo-org/other" },
			workflow_job: { id: 1, run_id: 1, name: "gh-hosted", labels: ["ubuntu-latest"] },
		};
		// Bad signature is still rejected before deciding whether a kind takes the job.
		expect((await deliver("workflow_job", unmatched, "wrong-secret")).status).toBe(401);
		// Warm the HMAC key cache on both replicas.
		expect((await deliver("workflow_job", unmatched)).status).toBe(200);
		const peer = broker("gw_two");
		expect((await peer.receive("ghr_one", await signed("workflow_job", unmatched))).status).toBe(200);

		// Rotate the webhook secret in the shared store: the old secret stops working immediately on both replicas.
		const rotated = await runners.seal("ghr_one", "unused");
		await store.githubRunners.update("ghr_one", (current) => ({
			...current,
			webhookSecret: rotated.webhookSecret,
		}));
		expect((await deliver("workflow_job", unmatched)).status).toBe(401);
		expect((await peer.receive("ghr_one", await signed("workflow_job", unmatched))).status).toBe(401);
		expect((await deliver("workflow_job", unmatched, rotated.secret)).status).toBe(200);
		expect((await peer.receive("ghr_one", await signed("workflow_job", unmatched, rotated.secret))).status).toBe(200);

		// Retiring the integration rejects even the newly cached secret at once on both replicas.
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, retiringAt: 1_234_567 }));
		expect((await deliver("workflow_job", unmatched, rotated.secret)).status).toBe(404);
		expect((await peer.receive("ghr_one", await signed("workflow_job", unmatched, rotated.secret))).status).toBe(404);
	});

	it("sweeps for orphans on schedule rather than on every pass, and always on retirement", async () => {
		const { job, sandboxes, runners, clock } = await setUp();
		let orphanScans = 0;
		const listMadeBy = sandboxes.api.listMadeBy;
		sandboxes.api.listMadeBy = async (...args) => {
			orphanScans++;
			return listMadeBy(...args);
		};

		// The first pass sweeps.
		await job("queued", 1);
		expect(orphanScans).toBe(1);

		// Those within ORPHAN_SWEEP_EVERY_MS of it don't.
		sandboxes.boot();
		await runners.tick();
		await job("queued", 2);
		expect(orphanScans).toBe(1);

		// Plant an orphaned runner sandbox (created without a machine record) older than ORPHAN_MIN_AGE_MS.
		const orphan = await sandboxes.api.create(PRINCIPAL, { labels: { [RUNNER_LABEL]: "ghr_one" } });
		const entry = sandboxes.sandboxes.get(orphan.id);
		if (entry !== undefined) entry.createdAt = clock.now;
		clock.now += ORPHAN_MIN_AGE_MS + 1;
		// Not yet due for the periodic orphan sweep.
		await runners.tick();
		expect(orphanScans).toBe(1);
		expect(sandboxes.sandboxes.has(orphan.id)).toBe(true);

		// Once ORPHAN_SWEEP_EVERY_MS elapses, the next pass sweeps and deletes the orphan.
		clock.now += ORPHAN_SWEEP_EVERY_MS;
		await runners.tick();
		expect(orphanScans).toBe(2);
		expect(sandboxes.sandboxes.has(orphan.id)).toBe(false);

		// Retirement sweeps unconditionally with minAgeMs = 0 even immediately after a live sweep.
		const freshOrphan = await sandboxes.api.create(PRINCIPAL, { labels: { [RUNNER_LABEL]: "ghr_one" } });
		const freshEntry = sandboxes.sandboxes.get(freshOrphan.id);
		if (freshEntry !== undefined) freshEntry.createdAt = clock.now;
		expect(await runners.retire("ghr_one")).toBe(true);
		expect(orphanScans).toBe(3);
		expect(sandboxes.sandboxes.has(freshOrphan.id)).toBe(false);
	});
});
