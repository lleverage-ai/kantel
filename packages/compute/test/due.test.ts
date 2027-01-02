// What is owed and when, as one table: the sweep acts on what is due by now, and a sleeping deployment is woken for the
// soonest of the rest, from the same times.
import { describe, expect, it, vi } from "vitest";
import {
	ANY_TIME,
	createDutyTimer,
	DROPPED_SWEEP_MS,
	type Duty,
	ENDED_SETTLES_MS,
	evacuationDue,
	IDLE_STOP_GRACE_MS,
	NEVER,
	runDuties,
	type SandboxDue,
	STOP_LEASE_MS,
	sandboxDue,
	soonestWake,
	UPGRADE_STALE_MS,
} from "../src/due.ts";
import type { SweepSandboxSummary } from "../src/store.ts";

const T = 1_000_000;
const soonest = (due: SandboxDue) => Math.min(...Object.values(due));
const PLACED = { hostId: "host_1" };
const cases: readonly (readonly [string, Partial<SweepSandboxSummary>, Partial<SandboxDue>])[] = [
	["running with nothing asked of it", { state: "running" }, {}],
	["running to an auto-stop", { state: "running", stopsAt: T }, { stop: T }],
	["running and owed a stop", { state: "running", stopsAt: T, stopFor: "unenforced" }, { stop: ANY_TIME }],
	[
		"running to an idle stop, sooner than its auto-stop",
		{ state: "running", stopsAt: 2 * T, startedAt: 1, lastActiveAt: T, idleStopMinutes: 1 },
		{ stop: T + 60_000 + IDLE_STOP_GRACE_MS },
	],
	[
		"running past its time as it moves",
		{ state: "running", stopsAt: T, movingHeartbeatAt: T },
		{ settleMove: T + UPGRADE_STALE_MS },
	],
	["a create", { state: "starting", bootingHeartbeatAt: T }, { settleCreate: ANY_TIME }],
	["a create with no lease", { state: "starting" }, { lease: ANY_TIME, settleCreate: ANY_TIME }],
	[
		"made again on another host",
		{ state: "starting", recreatingHeartbeatAt: T },
		{ settleCreate: ANY_TIME, recreate: T + UPGRADE_STALE_MS },
	],
	["a boot", { ...PLACED, state: "starting", bootingHeartbeatAt: T }, { settleStart: T + UPGRADE_STALE_MS }],
	["a boot with no lease", { ...PLACED, state: "starting" }, { lease: ANY_TIME }],
	["a boot of one with a snapshot and no host", { state: "starting", latestSnapshotId: "snap_1" }, { lease: ANY_TIME }],
	[
		"a boot owed a stop",
		{ ...PLACED, state: "starting", bootingHeartbeatAt: T, stopFor: "unenforced", stopsAt: T },
		{ remakeStop: T + STOP_LEASE_MS },
	],
	["starting as it moves", { state: "starting", movingHeartbeatAt: T }, { settleMove: T + UPGRADE_STALE_MS }],
	["upgrading", { state: "starting", upgradingHeartbeatAt: T }, { settleUpgrade: T + UPGRADE_STALE_MS }],
	[
		"upgrading, and owed a stop",
		{ state: "starting", upgradingHeartbeatAt: T, stopFor: "unenforced", stopsAt: 1 },
		{ settleUpgrade: T + UPGRADE_STALE_MS },
	],
	["stopping", { state: "stopping", stopClaimedAt: T }, { remakeStop: T + STOP_LEASE_MS }],
	["stopping with no claim", { state: "stopping" }, { lease: ANY_TIME }],
	["in error", { state: "error" }, {}],
	["in error as its machine ended", { state: "error", memoryDroppedAt: T }, { endCommands: T + ENDED_SETTLES_MS }],
	["running afresh from its disk", { state: "running", memoryDroppedAt: T }, { endCommands: T + ENDED_SETTLES_MS }],
	["the same, over an hour ago", { state: "running", memoryDroppedAt: T - DROPPED_SWEEP_MS }, {}],
	["in error and owed a stop", { ...PLACED, state: "error", stopFor: "unenforced" }, { stop: ANY_TIME }],
	[
		"in error and owed a stop its host refused lately",
		{ ...PLACED, state: "error", stopFor: "unenforced", stopClaimedAt: T },
		{ stop: T + STOP_LEASE_MS },
	],
	["in error and owed a stop, never on a host", { state: "error", stopFor: "unenforced" }, {}],
	[
		"in error and owed a delete before its stop",
		{ ...PLACED, state: "error", stopFor: "unenforced", deleteOwedAt: T },
		{ delete: ANY_TIME },
	],
	["in error as it moved", { state: "error", movingHeartbeatAt: T }, { settleMove: T + UPGRADE_STALE_MS }],
	["in error and owed a delete", { state: "error", deleteOwedAt: T }, { delete: ANY_TIME }],
	["owed a delete its loss settles", { state: "error", deleteOwedAt: T, hasLosing: true }, {}],
	[
		"deleting, by a gateway that may have gone",
		{ state: "deleting", deleteOwedAt: 1, deleteOwedClaimedAt: T },
		{ delete: T + STOP_LEASE_MS },
	],
	["deleting with no claim", { state: "deleting" }, { lease: ANY_TIME }],
	["stopped", { state: "stopped", stopsAt: T, stopFor: "unenforced" }, {}],
];

describe("sandboxDue", () => {
	it.each(cases)("%s", (_name, fields, expected) => {
		const sandbox: SweepSandboxSummary = { id: "sbx_1", type: "microvm", state: "running", ...fields };
		const due = sandboxDue(sandbox, { seenAt: undefined, settles: true, now: T });
		const owed = Object.fromEntries(Object.entries(due).filter(([, at]) => at !== NEVER));
		expect(owed).toEqual(expected);
		expect(soonest(due)).toBe(Math.min(NEVER, ...Object.values(expected)));
	});

	it("counts a use this gateway saw and hasn't stored, and leaves what its backend can't settle", () => {
		const idle = { id: "sbx_1", type: "microvm", state: "running", startedAt: 1, idleStopMinutes: 1 } as const;
		expect(sandboxDue(idle, { seenAt: T, settles: true, now: T }).stop).toBe(T + 60_000 + IDLE_STOP_GRACE_MS);
		const none = { seenAt: undefined, settles: false, now: T };
		expect(soonest(sandboxDue({ id: "sbx_1", type: "microvm", state: "starting" }, none))).toBe(NEVER);
		expect(soonest(sandboxDue({ id: "sbx_1", type: "microvm", state: "starting", ...PLACED }, none))).toBe(NEVER);
	});
});

it("has an evacuation due once its lease is over, and one that ended until its moves have", () => {
	const moving = [{ sandboxId: "sbx_1", accountId: "acc_1", type: "microvm", state: "moving" }] as const;
	expect(evacuationDue({ state: "running", sandboxes: [] })).toBe(ANY_TIME);
	expect(evacuationDue({ state: "running", sandboxes: [], lease: { token: "t", until: T } })).toBe(T);
	expect(evacuationDue({ state: "stopped", sandboxes: moving })).toBe(ANY_TIME);
	expect(evacuationDue({ state: "stopped", sandboxes: [] })).toBe(NEVER);
});

describe("runDuties", () => {
	const duty = (fields: Partial<Duty>): Duty => ({
		name: "a duty",
		run: async () => NEVER,
		againMs: 60_000,
		...fields,
	});

	it("has a duty that never ends, or fails, hold up neither the others nor the next wake", async () => {
		const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const ran: string[] = [];
		const next = await runDuties(
			[
				duty({ run: () => new Promise(() => {}), againMs: 5_000 }),
				duty({ run: () => Promise.reject(new Error("no store")) }),
				duty({
					run: async () => {
						ran.push("last");
						return T + 90_000;
					},
				}),
			],
			() => T,
			{ turnMs: 20 },
		);
		expect(ran).toEqual(["last"]);
		expect(next).toBe(T + 5_000);
		expect(said).toHaveBeenCalled();
		said.mockRestore();
	});

	it("leaves what is still due its wait, and wakes for nothing where nothing is owed", async () => {
		expect(await runDuties([duty({ run: async () => ANY_TIME })], () => T)).toBe(T + 60_000);
		expect(await runDuties([duty({})], () => T)).toBeUndefined();
	});

	it("bounds a stalled duty run by turnMs and falls back to againMs instead of hanging", async () => {
		const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
		let rejectLate: ((error: Error) => void) | undefined;
		const next = await runDuties(
			[
				duty({
					name: "stalled duty",
					run: () =>
						new Promise<number>((_resolve, reject) => {
							rejectLate = reject;
						}),
					againMs: 30_000,
				}),
				duty({ name: "healthy", run: async () => T + 90_000 }),
			],
			() => T,
			{ turnMs: 20 },
		);
		expect(next).toBe(T + 30_000);
		expect(said).toHaveBeenCalledWith(expect.stringContaining("stalled duty timed out"));
		// A late rejection after timeout is caught and logged rather than leaking unhandled.
		rejectLate?.(new Error("late failure"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		said.mockRestore();
	});

	it("asks for a wake at what a duty that ended after its turn answers, and for none where it owes nothing", async () => {
		const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const answers: ((dueAt: number) => void)[] = [];
		const late = () => duty({ run: () => new Promise<number>((resolve) => answers.push(resolve)) });
		const wakeAt = vi.fn();
		const next = await runDuties([late(), late(), late()], () => T, { turnMs: 20, wakeAt });
		expect(next).toBe(T + 60_000);
		expect(wakeAt).not.toHaveBeenCalled();
		[T + 5_000, NEVER, ANY_TIME].forEach((dueAt, index) => {
			answers[index]?.(dueAt);
		});
		await vi.waitFor(() => expect(wakeAt).toHaveBeenCalledTimes(2));
		// The one still due waits its time, as one answered within its turn does.
		expect(wakeAt.mock.calls).toEqual([[T + 5_000], [T + 60_000]]);
		said.mockRestore();
	});
});

it("doesn't let something overdue hide what falls due before it is tried again", () => {
	expect(soonestWake([ANY_TIME, T + 5_000, NEVER], 60_000, T)).toBe(T + 5_000);
	expect(soonestWake([T, T + 90_000], 60_000, T)).toBe(T + 60_000);
	expect(soonestWake([], 60_000, T)).toBe(NEVER);
});

describe("createDutyTimer", () => {
	it("wakes at the earliest requested deadline, re-arms from run(), respects reconcileMs, and stops cleanly", async () => {
		vi.useFakeTimers();
		try {
			const now = () => Date.now();
			let runs = 0;
			let nextAnswer: number | undefined;
			const timer = createDutyTimer({
				now,
				reconcileMs: 60_000,
				run: async () => {
					runs++;
					return nextAnswer;
				},
			});
			timer.start();
			// It looks soon after it starts, for what fell due before; then, with nothing asked for, every reconcileMs.
			await vi.advanceTimersByTimeAsync(5_000);
			expect(runs).toBe(1);
			await vi.advanceTimersByTimeAsync(59_000);
			expect(runs).toBe(1);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(runs).toBe(2);

			// An earlier wake pre-empts reconcileMs, and a later wake does not push it back.
			nextAnswer = now() + 25_000;
			timer.wakeAt(now() + 10_000);
			timer.wakeAt(now() + 40_000);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(runs).toBe(3);

			// Re-armed from run()'s returned deadline (25 s from when it was set, sooner than 60 s reconcileMs).
			nextAnswer = undefined;
			await vi.advanceTimersByTimeAsync(15_000);
			expect(runs).toBe(4);

			timer.stop();
			await vi.advanceTimersByTimeAsync(120_000);
			expect(runs).toBe(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it("waits for a deadline further off than a timer can be set for", async () => {
		vi.useFakeTimers();
		try {
			let runs = 0;
			const timer = createDutyTimer({
				now: () => Date.now(),
				run: async () => {
					runs++;
					return undefined;
				},
			});
			timer.wakeAt(Date.now() + 90 * 86_400_000);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(runs).toBe(0);
			timer.stop();
		} finally {
			vi.useRealTimers();
		}
	});
});
