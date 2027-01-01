import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { IDLE_GRACE_MS, type RunnerPool } from "../src/runners/github-runners.ts";
import { HOST_REPORT_MS, ROOM_PROBE_MS } from "../src/runners/runner-room.ts";
import { POOL, PRINCIPAL, setUp } from "./github-runners-fixture.ts";

describe("GitHub runners", () => {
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
});
