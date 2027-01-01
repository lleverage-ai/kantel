import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import type { FailedDelivery } from "../src/runners/github-app.ts";
import {
	IDLE_TICK_MS,
	JOB_CHECK_EVERY_MS,
	RECONCILE_EVERY_MS,
	STALE_QUEUED_CHECK_MS,
} from "../src/runners/github-runners.ts";
import { setUp } from "./github-runners-fixture.ts";

describe("GitHub runners' queue reconciled with GitHub's", () => {
	it("records a job queued on GitHub that no webhook told of, and makes its runner", async () => {
		const { job, sandboxes, runners, github, clock, store, status, settled } = await setUp();
		// A delivery binds the installation; reconciling finds nothing new yet.
		await job("queued", 1);
		expect(github.listed).toEqual(["octo-org/app"]);
		expect(sandboxes.sandboxes.size).toBe(1);
		// Job 2's `queued` delivery never came (the control plane was busy, say): GitHub still has it queued.
		github.queued.set("octo-org/app", [
			{ id: 1, runId: 900, name: "job 1", labels: ["kantel-8vcpu"] },
			{ id: 2, runId: 901, name: "job 2", labels: ["self-hosted", "kantel-8vcpu"], createdAt: clock.now - 60_000 },
			// No kind has these labels, and GitHub's own runners take it.
			{ id: 3, runId: 901, name: "job 3", labels: ["ubuntu-latest"] },
		]);
		// Not before it is due: an unchanged list isn't read again on every pass.
		clock.now += RECONCILE_EVERY_MS - 1;
		await runners.tick();
		await settled();
		expect(github.listed).toHaveLength(1);
		clock.now += 1;
		await runners.tick();
		await settled();
		expect(github.listed).toHaveLength(2);
		expect(await store.githubRunnerJobs.get("ghr_one:2")).toMatchObject({
			state: "queued",
			pool: "kantel-8vcpu",
			installationId: 42,
			runId: 901,
			queuedAt: clock.now - RECONCILE_EVERY_MS - 60_000,
			reason: expect.stringContaining("No webhook"),
		});
		expect(await store.githubRunnerJobs.get("ghr_one:3")).toBeUndefined();
		// A job recorded asks for a pass at once, which makes its runner, as for any queued job.
		expect(sandboxes.sandboxes.size).toBe(2);
		expect(await status()).toMatchObject({ queued: 2, starting: 2 });
		// Its later webhooks move it on as usual, and the reason goes.
		const second = [...sandboxes.sandboxes.keys()][1];
		sandboxes.boot();
		await runners.tick();
		await job("in_progress", 2, { runner_name: second });
		expect(await store.githubRunnerJobs.get("ghr_one:2")).not.toHaveProperty("reason");
	});

	it("finds the App's installation when no webhook has come, and records the jobs the first one would have", async () => {
		const { runners, github, store, settled, sandboxes } = await setUp();
		expect((await store.githubRunners.get("ghr_one"))?.installationId).toBeUndefined();
		github.queued.set("octo-org/app", [{ id: 5, runId: 900, name: "job 5", labels: ["kantel-8vcpu"] }]);
		// Not installed on the owner: nothing to read.
		await runners.tick();
		await settled();
		expect(github.listed).toEqual([]);
		github.installations.set("octo-org", 42);
		await store.githubRunners.update("ghr_one", ({ reconcileAt: _due, ...current }) => current);
		await runners.tick();
		await settled();
		expect((await store.githubRunners.get("ghr_one"))?.installationId).toBe(42);
		expect(await store.githubRunnerJobs.get("ghr_one:5")).toMatchObject({ state: "queued", installationId: 42 });
		expect(sandboxes.sandboxes.size).toBe(1);
	});

	it("reconciles only repositories the integration and a kind serve, and the configured owner's", async () => {
		const { job, runners, github, clock, store, settled } = await setUp({
			pool: { repositories: ["octo-org/app", "octo-org/other"] },
		});
		github.repositories.push("octo-org/other", "octo-org/unserved", "someone-else/app");
		await job("queued", 1);
		expect(github.listed).toEqual(["octo-org/app", "octo-org/other"]);
		// With the integration's own list, only its repositories are read, and the installation's aren't listed.
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, repositories: ["octo-org/other"] }));
		clock.now += RECONCILE_EVERY_MS;
		await runners.tick();
		await settled();
		expect(github.listed.slice(2)).toEqual(["octo-org/other"]);
	});

	it("records a job queued while its kind was moving between pools, once the kind is back", async () => {
		const { job, runners, github, clock, store, sandboxes, settled } = await setUp();
		await job("queued", 1);
		// Moved by taking it out of one pool, then adding it to another: for a moment the integration has no such kind,
		// and a `queued` delivery then matches none and records nothing.
		const kinds = (await store.githubRunners.get("ghr_one"))?.pools ?? [];
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, pools: [] }));
		await job("queued", 2);
		expect(await store.githubRunnerJobs.get("ghr_one:2")).toBeUndefined();
		await store.githubRunners.update("ghr_one", (current) => ({
			...current,
			pools: kinds.map((kind) => ({ ...kind, poolId: "pool_new" })),
		}));
		github.queued.set("octo-org/app", [
			{ id: 1, runId: 900, name: "job 1", labels: ["kantel-8vcpu"] },
			{ id: 2, runId: 900, name: "job 2", labels: ["kantel-8vcpu"] },
		]);
		clock.now += RECONCILE_EVERY_MS;
		await runners.tick();
		await settled();
		expect(await store.githubRunnerJobs.get("ghr_one:2")).toMatchObject({ state: "queued" });
		// Job 1 kept its record and its runner through the move.
		expect(await store.githubRunnerJobs.get("ghr_one:1")).toMatchObject({ state: "queued" });
		expect(sandboxes.sandboxes.size).toBe(2);
	});

	it("asks GitHub to send its installation's failed workflow_job deliveries again, each once", async () => {
		const { job, github, clock, runners, settled, store } = await setUp();
		github.deliveries.push(
			{ id: 11, guid: "g-1", event: "workflow_job", action: "queued", installationId: 42, deliveredAt: clock.now },
			{ id: 12, guid: "g-2", event: "workflow_job", action: "queued", installationId: 99, deliveredAt: clock.now },
			{ id: 13, guid: "g-3", event: "ping", installationId: 42, deliveredAt: clock.now },
			{ id: 14, guid: "g-4", event: "workflow_job", installationId: 42, deliveredAt: clock.now - 2 * 86_400_000 },
		);
		await job("queued", 1);
		expect(github.redelivered).toEqual([11]);
		// Its redelivery failed too: GitHub lists it as failed again, and it isn't asked for a third time.
		github.deliveries[0] = { ...github.deliveries[0], id: 21 } as FailedDelivery;
		clock.now += RECONCILE_EVERY_MS;
		await runners.tick();
		await settled();
		expect(github.redelivered).toEqual([11]);
		expect((await store.githubRunners.get("ghr_one"))?.redelivered).toEqual({ "g-1": expect.any(Number) });
	});

	it("leaves a failed delivery it never got to ask for due, when an earlier ask fails", async () => {
		const { job, github, clock, runners, settled, store } = await setUp();
		github.deliveries.push(
			{ id: 11, guid: "g-1", event: "workflow_job", installationId: 42, deliveredAt: clock.now },
			{ id: 15, guid: "g-5", event: "workflow_job", installationId: 42, deliveredAt: clock.now },
		);
		github.failRedelivery.add(11);
		await job("queued", 1);
		expect(github.redelivered).toEqual([]);
		// The one asked for is spent; the one after it was never asked, and is asked next time.
		expect(Object.keys((await store.githubRunners.get("ghr_one"))?.redelivered ?? {})).toEqual(["g-1"]);
		clock.now += RECONCILE_EVERY_MS;
		await runners.tick();
		await settled();
		expect(github.redelivered).toEqual([15]);
	});

	it("binds an installation it looked up only while the App and owner are still those it looked up", async () => {
		const { runners, github, store, settled } = await setUp();
		github.installations.set("octo-org", 42);
		let found: () => void = () => undefined;
		github.lookups.wait = new Promise<void>((resolve) => {
			found = resolve;
		});
		await runners.tick();
		// The owner changes while GitHub is asked.
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, owner: "new-org" }));
		found();
		await settled();
		expect((await store.githubRunners.get("ghr_one"))?.installationId).toBeUndefined();
		expect(github.listed).toEqual([]);
		// A webhook of the same owner binds it meanwhile: that binding stands.
		await store.githubRunners.update("ghr_one", ({ reconcileAt: _due, ...current }) => ({
			...current,
			owner: "octo-org",
		}));
		github.lookups.wait = new Promise<void>((resolve) => {
			found = resolve;
		});
		await runners.tick();
		await store.githubRunners.update("ghr_one", (current) => ({ ...current, installationId: 77 }));
		found();
		await settled();
		expect((await store.githubRunners.get("ghr_one"))?.installationId).toBe(77);
		expect(github.listed).toEqual(["octo-org/app"]);
	});

	it("keeps going when reconciling fails, and tries again when it is next due", async () => {
		const { job, github, clock, runners, sandboxes, settled } = await setUp();
		const app = github.app;
		let failing = true;
		github.app = () => ({
			...app(),
			async queuedJobs() {
				if (failing) throw new KantelError("exhausted", "GitHub's rate limit is low");
				return [
					{ id: 1, runId: 900, name: "job 1", labels: ["kantel-8vcpu"] },
					{ id: 2, runId: 900, name: "job 2", labels: ["kantel-8vcpu"] },
				];
			},
		});
		await job("queued", 1);
		expect(sandboxes.sandboxes.size).toBe(1);
		failing = false;
		await runners.tick();
		await settled();
		expect(sandboxes.sandboxes.size).toBe(1);
		clock.now += RECONCILE_EVERY_MS;
		await runners.tick();
		await settled();
		expect(sandboxes.sandboxes.size).toBe(2);
	});

	it("clears stale queued jobs whose completed webhook was lost and retires their idle runners", async () => {
		const { job, github, clock, runners, sandboxes, store, settled, status } = await setUp();
		await job("queued", 1);
		sandboxes.boot();
		await runners.tick();
		expect(await status()).toMatchObject({ queued: 1, idle: 1 });
		// Job 1 was cancelled on GitHub while webhooks were missed; GitHub's queued list is now empty.
		github.queued.set("octo-org/app", []);
		github.jobs.set(1, { status: "completed", conclusion: "cancelled" });
		// Reconcile once the job is older than STALE_QUEUED_CHECK_MS.
		clock.now += Math.max(RECONCILE_EVERY_MS, STALE_QUEUED_CHECK_MS);
		await runners.tick();
		await settled();
		expect(await store.githubRunnerJobs.get("ghr_one:1")).toMatchObject({
			state: "completed",
			conclusion: "cancelled",
			reason: expect.stringContaining("Completed on GitHub"),
		});
		// With phantom demand gone and the idle runner past IDLE_GRACE_MS, it is retired immediately.
		expect(sandboxes.sandboxes.size).toBe(0);
		expect(await status()).toMatchObject({ queued: 0, idle: 0 });
	});

	it("keeps a stored queued job when GitHub's single-job check still says queued or the job is newly queued", async () => {
		const { job, github, clock, runners, store, settled } = await setUp();
		await job("queued", 1);
		// Job 1 is absent from queuedJobs (e.g. truncated list), but getJob still says queued.
		github.queued.set("octo-org/app", []);
		github.jobs.set(1, { status: "queued" });
		clock.now += Math.max(RECONCILE_EVERY_MS, STALE_QUEUED_CHECK_MS);
		// Job 2 is newly queued (younger than STALE_QUEUED_CHECK_MS), so reconcile does not query getJob for it even
		// though fakeGithub.getJob would report it as completed.
		github.jobs.set(2, { status: "completed", conclusion: "cancelled" });
		await job("queued", 2);
		await store.githubRunners.update("ghr_one", ({ reconcileAt: _due, ...current }) => current);
		await runners.tick();
		await settled();
		expect(await store.githubRunnerJobs.get("ghr_one:1")).toMatchObject({ state: "queued" });
		expect(await store.githubRunnerJobs.get("ghr_one:2")).toMatchObject({ state: "queued" });
	});

	it("moves a stale queued job on another runner to in_progress and keeps observing it until completed", async () => {
		const { job, github, clock, runners, store, settled } = await setUp();
		await job("queued", 1);
		github.queued.set("octo-org/app", []);
		github.jobs.set(1, { status: "in_progress", runnerName: "external-runner" });
		clock.now += Math.max(RECONCILE_EVERY_MS, STALE_QUEUED_CHECK_MS);
		await runners.tick();
		await settled();
		expect(await store.githubRunnerJobs.get("ghr_one:1")).toMatchObject({
			state: "in_progress",
			reason: expect.stringContaining("Started on GitHub"),
		});
		// Later, without a completed webhook, reconciling observes its completion on GitHub.
		github.jobs.set(1, { status: "completed", conclusion: "success", runnerName: "external-runner" });
		clock.now += Math.max(RECONCILE_EVERY_MS, JOB_CHECK_EVERY_MS);
		await runners.tick();
		await settled();
		expect(await store.githubRunnerJobs.get("ghr_one:1")).toMatchObject({
			state: "completed",
			conclusion: "success",
		});
	});

	it("marks a matching Kantel runner busy when reconciling discovers an in_progress job whose webhook was lost", async () => {
		const { job, github, clock, runners, sandboxes, store, settled, status } = await setUp();
		await job("queued", 1);
		const [sandboxId] = [...sandboxes.sandboxes.keys()];
		sandboxes.boot();
		await runners.tick();
		expect(await status()).toMatchObject({ queued: 1, idle: 1, busy: 0 });
		// GitHub handed job 1 to our registered runner (runnerId 1, name sandboxId), but the in_progress webhook was lost.
		github.queued.set("octo-org/app", []);
		github.jobs.set(1, { status: "in_progress", runnerId: 1, runnerName: sandboxId });
		clock.now += Math.max(RECONCILE_EVERY_MS, STALE_QUEUED_CHECK_MS);
		await runners.tick();
		await settled();
		expect(await store.githubRunnerJobs.get("ghr_one:1")).toMatchObject({
			state: "in_progress",
			sandboxId,
		});
		expect(await store.githubRunnerMachines.get(sandboxId ?? "")).toMatchObject({
			state: "busy",
			jobId: 1,
		});
		// Not retired as an unused idle runner.
		expect(sandboxes.sandboxes.has(sandboxId ?? "")).toBe(true);
		expect(await status()).toMatchObject({ queued: 0, idle: 0, busy: 1 });
	});

	it("schedules stale job checks fairly across repositories so ongoing jobs in an earlier repo cannot starve a later repo", async () => {
		const { job, github, clock, runners, store, settled } = await setUp({
			pool: { repositories: ["octo-org/app", "octo-org/other"] },
		});
		github.repositories.push("octo-org/other");
		// Bind installation via an initial completed webhook, then seed 25 ongoing external in_progress jobs in repo 1
		// and 1 stale queued job (actually cancelled) in repo 2 with a slightly newer timestamp.
		await job("queued", 1);
		await job("completed", 1, { conclusion: "success" });
		const t0 = clock.now;
		for (let i = 100; i < 125; i++) {
			github.jobs.set(i, { status: "in_progress", runnerName: "external-runner" });
			await store.githubRunnerJobs.put({
				id: `ghr_one:${i}`,
				integrationId: "ghr_one",
				accountId: "acc_org",
				jobId: i,
				runId: 900,
				repository: "octo-org/app",
				name: `ext ${i}`,
				labels: ["kantel-8vcpu"],
				pool: "kantel-8vcpu",
				installationId: 42,
				state: "in_progress",
				queuedAt: t0,
				startedAt: t0,
				updatedAt: t0,
			});
		}
		github.jobs.set(200, { status: "completed", conclusion: "cancelled" });
		await store.githubRunnerJobs.put({
			id: "ghr_one:200",
			integrationId: "ghr_one",
			accountId: "acc_org",
			jobId: 200,
			runId: 901,
			repository: "octo-org/other",
			name: "cancelled later repo",
			labels: ["kantel-8vcpu"],
			pool: "kantel-8vcpu",
			installationId: 42,
			state: "queued",
			queuedAt: t0 + 1,
			updatedAt: t0 + 1,
		});
		github.queued.set("octo-org/app", []);
		github.queued.set("octo-org/other", []);
		// First reconcile spends its 25-check budget on the 25 older repo-1 jobs and stamps their reconciledAt.
		clock.now += Math.max(RECONCILE_EVERY_MS, JOB_CHECK_EVERY_MS);
		await runners.tick();
		await settled();
		expect(await store.githubRunnerJobs.get("ghr_one:200")).toMatchObject({ state: "queued" });
		// Second reconcile sees repo-2's unchecked job has an older check timestamp than the 25 repo-1 jobs checked in
		// the first reconcile, so it is checked and marked completed without starvation.
		clock.now += Math.max(RECONCILE_EVERY_MS, JOB_CHECK_EVERY_MS);
		await runners.tick();
		await settled();
		expect(await store.githubRunnerJobs.get("ghr_one:200")).toMatchObject({
			state: "completed",
			conclusion: "cancelled",
		});
	});

	it("recovers a missed queued delivery on the idle tick and reconcile cadence without unrelated webhooks starting passes", async () => {
		const { deliver, runners, github, sandboxes, clock, settled } = await setUp();
		// An unmatched delivery binds the installation without starting a pass.
		await deliver("workflow_job", {
			action: "queued",
			installation: { id: 42 },
			repository: { full_name: "octo-org/other" },
			workflow_job: { id: 1, run_id: 1, name: "gh-hosted", labels: ["ubuntu-latest"] },
		});
		// A matching job's queued webhook was dropped; GitHub has it queued.
		github.queued.set("octo-org/app", [{ id: 2, runId: 2, name: "build", labels: ["kantel-8vcpu"] }]);
		// Idle tick schedules the next tick at IDLE_TICK_MS and kicks off reconcile when due.
		const next = await runners.tick();
		await settled();
		expect(next).toBe(clock.now + IDLE_TICK_MS);
		expect(sandboxes.sandboxes.size).toBe(1);
	});
});
