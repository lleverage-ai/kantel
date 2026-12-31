import { describe, expect, it } from "vitest";
import { LAST_WEBHOOK_EVERY_MS, RECONCILE_EVERY_MS } from "../src/github-runners.ts";
import { setUp } from "./github-runners-fixture.ts";

describe("GitHub runners' webhooks", () => {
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

	it("refuses a webhook body larger than any delivery before reading it all", async () => {
		const { runners } = await setUp();
		const response = await runners.receive(
			"ghr_one",
			new Request("https://kantel.example/v1/github-runners/ghr_one/webhook", {
				method: "POST",
				headers: {
					"x-github-event": "workflow_job",
					"x-hub-signature-256": `sha256=${"0".repeat(64)}`,
				},
				body: "x".repeat(1024 * 1024 + 1),
			}),
		);
		expect(response.status).toBe(413);
	});

	it("refuses a missing or malformed signature header before reading the body or the store", async () => {
		const { runners, store } = await setUp();
		let integrationReads = 0;
		const origGet = store.githubRunners.get;
		store.githubRunners.get = async (id) => {
			integrationReads++;
			return origGet(id);
		};
		const badHeaders: (string | undefined)[] = [
			undefined,
			"",
			"sha1=0000",
			`sha256=${"0".repeat(63)}`,
			`sha256=${"0".repeat(65)}`,
			`sha256=${"A".repeat(64)}`,
			`sha256=${"g".repeat(64)}`,
		];
		for (const header of badHeaders) {
			let bodyRead = false;
			const stream = new ReadableStream(
				{
					pull(controller) {
						bodyRead = true;
						controller.enqueue(new TextEncoder().encode("{}"));
						controller.close();
					},
				},
				{ highWaterMark: 0 },
			);
			const headers: Record<string, string> = { "x-github-event": "workflow_job" };
			if (header !== undefined) headers["x-hub-signature-256"] = header;
			const request = new Request("https://kantel.example/v1/github-runners/ghr_one/webhook", {
				method: "POST",
				headers,
				body: stream,
				duplex: "half",
			} as RequestInit);
			const response = await runners.receive("ghr_one", request);
			expect(response.status, `header=${String(header)}`).toBe(401);
			expect(bodyRead, `header=${String(header)}`).toBe(false);
			expect(request.body?.locked).toBe(false);
		}
		expect(integrationReads).toBe(0);
	});

	it("skips job and machine lookups for non-Kantel runners while still following Kantel runners and cancelled jobs", async () => {
		const { deliver, job, sandboxes, runners, store } = await setUp();
		// Bind installation.
		await deliver("workflow_job", {
			action: "queued",
			installation: { id: 42 },
			repository: { full_name: "octo-org/app" },
			workflow_job: { id: 1, run_id: 1, name: "gh-hosted", labels: ["ubuntu-latest"] },
		});

		let jobGets = 0;
		const origJobGet = store.githubRunnerJobs.get;
		store.githubRunnerJobs.get = async (id) => {
			jobGets++;
			return origJobGet(id);
		};
		let machineGets = 0;
		const origMachineGet = store.githubRunnerMachines.get;
		store.githubRunnerMachines.get = async (id) => {
			machineGets++;
			return origMachineGet(id);
		};

		// Unmatched pool on a non-Kantel runner (`in_progress` and `completed`): neither lookup runs.
		for (const action of ["in_progress", "completed"] as const) {
			expect(
				(
					await deliver("workflow_job", {
						action,
						installation: { id: 42 },
						repository: { full_name: "octo-org/app" },
						workflow_job: {
							id: 2,
							run_id: 1,
							name: "gh-hosted",
							labels: ["ubuntu-latest"],
							runner_name: "GitHub Actions 4",
							...(action === "completed" ? { conclusion: "success" } : {}),
						},
					})
				).status,
			).toBe(200);
		}
		// Another org's installation on a non-Kantel runner (`admit` path): neither lookup runs.
		expect(
			(
				await deliver("workflow_job", {
					action: "completed",
					installation: { id: 77 },
					repository: { full_name: "other-org/app" },
					workflow_job: {
						id: 3,
						run_id: 1,
						name: "gh-hosted",
						labels: ["ubuntu-latest"],
						runner_name: "GitHub Actions 9",
						conclusion: "success",
					},
				})
			).status,
		).toBe(202);
		expect(jobGets).toBe(0);
		expect(machineGets).toBe(0);

		// A job matching a current pool taken by a non-Kantel runner still updates the job, without probing machines.
		await job("queued", 4);
		jobGets = 0;
		machineGets = 0;
		await job("in_progress", 4, { runner_name: "other-self-hosted" });
		expect(machineGets).toBe(0);
		expect((await store.githubRunnerJobs.get("ghr_one:4"))?.state).toBe("in_progress");

		// A queued job whose pool is then renamed/removed is still marked completed when cancelled without a runner,
		// and a Kantel runner (`sbx_…`) still finishes its job after a pool rename.
		await job("queued", 5);
		await job("queued", 6);
		sandboxes.boot();
		await runners.tick();
		const [sandboxId = ""] = [...sandboxes.sandboxes.keys()];
		await job("in_progress", 6, { runner_name: sandboxId });
		await store.githubRunners.update("ghr_one", (current) => ({
			...current,
			pools: current.pools.map((pool) => ({ ...pool, label: "kantel-16vcpu" })),
		}));
		await job("completed", 5, { conclusion: "cancelled" });
		expect((await store.githubRunnerJobs.get("ghr_one:5"))?.state).toBe("completed");
		await job("completed", 6, { runner_name: sandboxId, conclusion: "success" });
		await runners.tick();
		expect(sandboxes.sandboxes.has(sandboxId)).toBe(false);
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
});
