// The claim a gateway keeps on a sandbox's lifecycle work: renewed while it works, however a renewal goes; taken over
// once it has gone quiet, by one gateway; and lost to whoever holds it since.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSandboxClaims, keepRenewed, RENEWAL_LOG_AFTER_FAILURES, UPGRADE_HEARTBEAT_MS } from "../src/claims.ts";
import { STOP_LEASE_MS, UPGRADE_STALE_MS } from "../src/due.ts";
import { createSandboxRecords } from "../src/sandbox-records.ts";
import { type ComputeStore, createMemoryStore, type StoredSandbox } from "../src/store.ts";

const START = Date.UTC(2026, 0, 1);
const MOVE = { operationId: "mov_1", at: START, phase: "copying", from: "stopped", before: {} } as const;

beforeEach(() => {
	vi.useFakeTimers({ now: START });
});
afterEach(() => {
	vi.useRealTimers();
});

/** A sandbox being moved, and gateways' claims over the store that has it. */
async function moving() {
	const store = createMemoryStore();
	const sandbox = {
		id: "sbx_1",
		accountId: "acc_1",
		state: "starting",
		lifecycle: 3,
		runs: [],
		moving: { ...MOVE, heartbeatAt: START },
	} as unknown as StoredSandbox;
	await store.sandboxes.put(sandbox);
	const gateway = (update: ComputeStore["sandboxes"]["update"] = store.sandboxes.update, now = () => Date.now()) =>
		createSandboxClaims({
			now,
			records: createSandboxRecords({ store: { ...store, sandboxes: { ...store.sandboxes, update } }, now }),
		});
	const stored = async () => (await store.sandboxes.get(sandbox.id)) as StoredSandbox;
	return { store, sandbox, gateway, stored };
}

describe("a claim kept while its gateway works", () => {
	it("is renewed until the work ends, whether or not it fails", async () => {
		const { sandbox, gateway, stored } = await moving();
		const claim = gateway().keep("moving", sandbox);
		const work = claim.over(async () => {
			await new Promise((resolve) => setTimeout(resolve, UPGRADE_STALE_MS * 2));
			throw new Error("The host refused");
		});
		const failed = expect(work).rejects.toThrow("The host refused");
		await vi.advanceTimersByTimeAsync(UPGRADE_STALE_MS * 2);
		await failed;
		const last = (await stored()).moving?.heartbeatAt ?? 0;
		expect(last).toBeGreaterThan(START + UPGRADE_STALE_MS);
		await vi.advanceTimersByTimeAsync(UPGRADE_STALE_MS);
		expect((await stored()).moving?.heartbeatAt).toBe(last);
	});

	it("outlasts a renewal that fails", async () => {
		const { store, sandbox, gateway, stored } = await moving();
		let failures = 2;
		const claims = gateway(async (...args) => {
			if (failures-- > 0) throw new Error("The store is away");
			return store.sandboxes.update(...args);
		});
		const claim = claims.keep("moving", sandbox);
		await vi.advanceTimersByTimeAsync(UPGRADE_HEARTBEAT_MS * 2);
		expect((await stored()).moving?.heartbeatAt).toBe(START);
		expect(claim.lost()).toBe(false);
		await vi.advanceTimersByTimeAsync(UPGRADE_HEARTBEAT_MS);
		expect((await stored()).moving?.heartbeatAt).toBe(START + UPGRADE_HEARTBEAT_MS * 3);
		claim.end();
	});

	it("is lost once its work is another call's, and renewed no more", async () => {
		const { store, sandbox, gateway, stored } = await moving();
		const update = vi.fn(store.sandboxes.update);
		const claim = gateway(update).keep("moving", sandbox);
		// Settled by another gateway, and moved again, before this one's work ends.
		await store.sandboxes.update(sandbox.id, (current) => ({
			...current,
			moving: { ...MOVE, operationId: "mov_2", heartbeatAt: START },
		}));
		expect(claim.mine(await stored())).toBe(false);
		await vi.advanceTimersByTimeAsync(UPGRADE_HEARTBEAT_MS * 3);
		expect(claim.lost()).toBe(true);
		expect(update).toHaveBeenCalledTimes(1);
		expect((await stored()).moving).toMatchObject({ operationId: "mov_2", heartbeatAt: START });
	});

	it("never moves back what a gateway with a faster clock has said", async () => {
		const { store, sandbox, gateway, stored } = await moving();
		const claim = gateway(store.sandboxes.update, () => Date.now() - UPGRADE_STALE_MS).keep("moving", sandbox);
		await vi.advanceTimersByTimeAsync(UPGRADE_HEARTBEAT_MS);
		expect((await stored()).moving?.heartbeatAt).toBe(START);
		claim.end();
	});

	it("says so where a delete with no claim, from a gateway from before they were kept, is anyone's", async () => {
		const { sandbox, gateway } = await moving();
		const claims = gateway();
		const deleting = (claimedAt?: number): StoredSandbox => ({
			...sandbox,
			state: "deleting",
			deleteOwed: { at: START, previousState: "running", ...(claimedAt === undefined ? {} : { claimedAt }) },
		});
		expect(claims.stale("deleting", deleting())).toBe(true);
		expect(claims.stale("deleting", deleting(START))).toBe(false);
		expect(claims.stale("deleting", deleting(START - STOP_LEASE_MS))).toBe(true);
		expect(claims.stale("deleting", sandbox)).toBe(false);
	});
});

describe("a claim taken over", () => {
	it("is taken only once it is stale, by one gateway, which then keeps it", async () => {
		const { gateway, stored } = await moving();
		const [a, b] = [gateway(), gateway()];
		await vi.advanceTimersByTimeAsync(UPGRADE_STALE_MS - 1);
		expect(await a.takeOver("moving", await stored())).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		const read = await stored();
		const taken = (await Promise.all([a.takeOver("moving", read), b.takeOver("moving", read)])).filter(
			(claim) => claim !== undefined,
		);
		expect(taken).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(UPGRADE_STALE_MS * 2);
		expect(await b.takeOver("moving", await stored())).toBeUndefined();
		expect(taken[0]?.mine(await stored())).toBe(true);
		taken[0]?.end();
	});

	it("is left to its gateway where that has renewed it since it was read", async () => {
		const { store, sandbox, gateway, stored } = await moving();
		await vi.advanceTimersByTimeAsync(UPGRADE_STALE_MS);
		const read = await stored();
		await store.sandboxes.update(sandbox.id, (current) => ({
			...current,
			moving: { ...MOVE, heartbeatAt: Date.now() },
		}));
		expect(await gateway().takeOver("moving", read)).toBeUndefined();
	});

	it("is its gateway's again once that comes back to it: letting it go then changes nothing", async () => {
		const { store, sandbox, gateway, stored } = await moving();
		await vi.advanceTimersByTimeAsync(UPGRADE_STALE_MS);
		const taken = await gateway().takeOver("moving", await stored());
		const back = Date.now() + 5;
		await store.sandboxes.update(sandbox.id, (current) => ({ ...current, moving: { ...MOVE, heartbeatAt: back } }));
		expect(taken?.mine(await stored())).toBe(false);
		await taken?.letGo();
		expect((await stored()).moving?.heartbeatAt).toBe(back);
	});

	it("is quiet as it was found once let go, for another to take at once", async () => {
		const { gateway, stored } = await moving();
		await vi.advanceTimersByTimeAsync(UPGRADE_STALE_MS);
		const taken = await gateway().takeOver("moving", await stored());
		await vi.advanceTimersByTimeAsync(UPGRADE_HEARTBEAT_MS);
		await taken?.letGo();
		expect((await stored()).moving?.heartbeatAt).toBe(START);
		const next = await gateway().takeOver("moving", await stored());
		expect(next).toBeDefined();
		next?.end();
	});

	it("is its own still where a renewal has landed and its answer hasn't come", async () => {
		const { store, gateway, stored } = await moving();
		let answers = true;
		const claims = gateway(async (...args) => {
			const written = await store.sandboxes.update(...args);
			if (!answers) await new Promise(() => undefined);
			return written;
		});
		await vi.advanceTimersByTimeAsync(UPGRADE_STALE_MS);
		const taken = await claims.takeOver("moving", await stored());
		answers = false;
		await vi.advanceTimersByTimeAsync(UPGRADE_HEARTBEAT_MS);
		answers = true;
		expect((await stored()).moving?.heartbeatAt).toBe(Date.now());
		expect(taken?.mine(await stored())).toBe(true);
		await taken?.letGo();
		expect((await stored()).moving?.heartbeatAt).toBe(START);
	});
});

describe("keepRenewed", () => {
	it("says a claim is lost, not that its work failed, when it is lost as the work ends", async () => {
		let mine = true;
		const renewal = keepRenewed(async () => mine, 1_000);
		const work = renewal.over(async () => {
			await new Promise((resolve) => setTimeout(resolve, 2_500));
			return "done";
		});
		await vi.advanceTimersByTimeAsync(1_500);
		expect(renewal.lost()).toBe(false);
		mine = false;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(await work).toBe("done");
		expect(renewal.lost()).toBe(true);
	});

	it("starts at most one renewal at a time when the store stalls across multiple intervals", async () => {
		let calls = 0;
		let resolveAttempt: ((mine: boolean) => void) | undefined;
		const renewal = keepRenewed(
			() => {
				calls += 1;
				return new Promise<boolean>((resolve) => {
					resolveAttempt = resolve;
				});
			},
			1_000,
			{ now: () => Date.now() },
		);
		expect(renewal.lastRenewedAt()).toBeUndefined();
		expect(renewal.consecutiveFailures()).toBe(0);
		await vi.advanceTimersByTimeAsync(5_500);
		expect(calls).toBe(1);
		resolveAttempt?.(true);
		await Promise.resolve();
		expect(renewal.lastRenewedAt()).toBe(START + 5_500);
		expect(renewal.consecutiveFailures()).toBe(0);
		// Once the stalled call finishes, the next interval starts a new renewal.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(calls).toBe(2);
		resolveAttempt?.(true);
		renewal.end();
	});

	it("logs once per streak of consecutive failures, resets on recovery, and stays silent after end", async () => {
		let fail = true;
		const logged: unknown[] = [];
		const renewal = keepRenewed(
			async () => {
				if (fail) throw new Error("store unavailable");
				return true;
			},
			1_000,
			{ now: () => Date.now(), onFailure: (error) => logged.push(error) },
		);
		// First failure is not logged yet.
		await vi.advanceTimersByTimeAsync(1_000);
		expect(renewal.consecutiveFailures()).toBe(1);
		expect(logged).toHaveLength(0);
		// Reaching the threshold logs once, and subsequent failures in the same streak do not repeat it.
		await vi.advanceTimersByTimeAsync(1_000 * (RENEWAL_LOG_AFTER_FAILURES + 2));
		expect(renewal.consecutiveFailures()).toBe(RENEWAL_LOG_AFTER_FAILURES + 3);
		expect(logged).toHaveLength(1);
		expect(renewal.lastRenewedAt()).toBeUndefined();
		// A successful renewal resets the failure count and re-arms the log for a later outage.
		fail = false;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(renewal.consecutiveFailures()).toBe(0);
		expect(renewal.lastRenewedAt()).toBe(START + 1_000 * (RENEWAL_LOG_AFTER_FAILURES + 4));
		fail = true;
		await vi.advanceTimersByTimeAsync(1_000 * RENEWAL_LOG_AFTER_FAILURES);
		expect(logged).toHaveLength(2);
		renewal.end();

		// A synchronous throw counts as a failure without wedging future ticks, and a rejection after `end()` does not log.
		let rejectStalled: ((error: Error) => void) | undefined;
		let step = 0;
		const loggedAfter = vi.fn();
		const second = keepRenewed(
			() => {
				step += 1;
				if (step === 1) throw new Error("sync failure");
				return new Promise<boolean>((_resolve, reject) => {
					rejectStalled = reject;
				});
			},
			1_000,
			{ onFailure: loggedAfter },
		);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(second.consecutiveFailures()).toBe(1);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(step).toBe(2);
		second.end();
		rejectStalled?.(new Error("late failure"));
		await Promise.resolve();
		expect(loggedAfter).not.toHaveBeenCalled();
	});
});
