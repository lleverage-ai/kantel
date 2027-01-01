// Every way a move to another host can begin and end, one row each: what is kept of its sandbox, what is put back, and
// what its caller and its commands are told.
import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { type Placement, upgradeOutcomeUnknown } from "../src/backend.ts";
import { HOST_REVOKED_REASON } from "../src/hosts/host-admin.ts";
import {
	failedMoveOutcome,
	MOVE_OUTCOME_UNKNOWN,
	moveBegun,
	movedMemory,
	movedTo,
	stoppedForMove,
	undoneMove,
} from "../src/move-outcomes.ts";
import type { StoredSandbox } from "../src/store.ts";

type Moving = NonNullable<StoredSandbox["moving"]>;

const mount = { path: "/data", source: { kind: "bundle" as const, digest: "sha256:1" } };
const made: StoredSandbox["mounts"] = [{ ...mount, status: "ready" }];
const toMake: StoredSandbox["mounts"] = [{ ...mount, status: "pending" }];
const sandbox = (fields: Partial<StoredSandbox>) =>
	({ id: "sbx_1", type: "microvm", hostId: "source", lifecycle: 4, runs: [], ports: [], ...fields }) as StoredSandbox;
const moving = (fields: Partial<Moving>): Moving => ({
	operationId: "mov_1",
	at: 9,
	heartbeatAt: 9,
	phase: "copying",
	from: "running",
	before: {},
	...fields,
});

describe("a move that begins", () => {
	const how = { operationId: "mov_1", at: 9, to: "target", egressRevision: 6 };
	const stopped = { stoppedAt: 5, reason: "idle-stop", mounts: made, mountsAt: 3, signingFloor: 2 };

	it("leaves a running sandbox as it is, but for its move and the stop it owes", () => {
		const running = sandbox({ state: "running", mounts: made, stopFor: "left", signingFloor: 2 });
		expect(moveBegun(running, how)).toEqual({
			egressRevision: 6,
			moving: moving({ to: "target", egressRevision: 6, signingVersion: 2, stopAfter: "left" }),
		});
	});

	it.each([
		["paused", "paused", "snap_1"],
		["stopped", "stopped", undefined],
	] as const)("keeps what puts a %s one back", (state, from, pausedSnapshotId) => {
		const { stoppedAt, reason, mounts, mountsAt } = stopped;
		expect(moveBegun(sandbox({ state, pausedSnapshotId, ...stopped }), { ...how, to: undefined })).toEqual({
			mounts: toMake,
			egressRevision: 6,
			moving: moving({
				from,
				before: { stoppedAt, reason, pausedSnapshotId, mounts, mountsAt },
				egressRevision: 6,
				signingVersion: 2,
			}),
		});
	});
});

it("starts one its move stops from what it has as it is stopped, not as its move began", () => {
	const latest = sandbox({ state: "running", mounts: made, egressRevision: 8, signingFloor: 3 });
	const began = moving({ egressRevision: 6, signingVersion: 2, stopAfter: "left" });
	expect(stoppedForMove(latest, began, { to: "target", egressRevision: 9 })).toMatchObject({
		egressRevision: 9,
		mounts: toMake,
		moving: { ...began, phase: "stopping", to: "target", egressRevision: 9, signingVersion: 3 },
	});
});

describe("the memory of a moved sandbox", () => {
	it.each([
		["running", true, undefined, true, undefined],
		["paused", true, undefined, true, undefined],
		["running", false, "Their CPUs differ", false, /restarted there \(their CPUs differ\)/],
		["paused", false, undefined, false, /the move was asked to restart it/],
		// A move from before this was said: it isn't kept.
		["running", undefined, undefined, false, /the move was asked to restart it/],
		["stopped", undefined, undefined, false, undefined],
	] as const)(
		"(%s, kept: %s, %s) is kept, or its commands killed saying why",
		(from, keepMemory, why, kept, saying) => {
			const memory = movedMemory(moving({ from, keepMemory, restartReason: why }));
			expect(memory.kept).toBe(kept);
			if (saying === undefined) expect(memory.killedSaying).toBeUndefined();
			else expect(memory.killedSaying).toMatch(saying);
		},
	);
});

it("publishes a moved sandbox with what became of its memory, its snapshots left behind and its stop owed", () => {
	const move = moving({ keepMemory: false, restartReason: "Their CPUs differ", stopAfter: "left" });
	const latest = sandbox({ state: "starting", latestSnapshotId: "snap_1", latestSnapshotAt: 2, moving: move });
	const changes = movedTo(latest, 20);
	expect(changes).toEqual({
		moved: { at: 20, keptMemory: false, restartReason: "Their CPUs differ" },
		servedBefore: [{ hostId: "source", until: 20 }],
		stopFor: "left",
	});
	// Said to be gone, not left unsaid.
	for (const gone of ["moving", "latestSnapshotId", "latestSnapshotAt", "pausedSnapshotId"]) {
		expect(Object.keys(changes)).toContain(gone);
	}
	expect(movedTo({ ...latest, moving: moving({ keepMemory: true }) }, 20).moved).toEqual({ at: 20, keptMemory: true });
});

describe("a move that didn't happen", () => {
	const before = { stoppedAt: 5, reason: "idle-stop", pausedSnapshotId: "snap_1", mounts: made, mountsAt: 3 };
	const undone = (state: StoredSandbox["state"], move: Partial<Moving>, fields: Partial<StoredSandbox> = {}) => {
		const latest = sandbox({ state, mounts: toMake, ...fields, moving: moving(move) });
		const outcome = undoneMove(latest);
		return outcome && { is: outcome.is, record: { ...latest, ...outcome.changes } };
	};

	it("leaves one never stopped for it running, and owing the stop its move owed it", () => {
		const left = undone("running", { stopAfter: "left" });
		expect(left).toMatchObject({ is: "put back", record: { state: "running", lifecycle: 4, stopFor: "left" } });
		expect(left?.record.moving).toBeUndefined();
		// One it came to owe itself is the one it keeps.
		expect(undone("running", { stopAfter: "left" }, { stopFor: "idle-stop" })?.record.stopFor).toBe("idle-stop");
	});

	it("leaves one that exited meanwhile as that left it, owing no stop", () => {
		const left = undone("error", { stopAfter: "left" }, { reason: "it exited" });
		expect(left).toMatchObject({ is: "put back", record: { state: "error", reason: "it exited", lifecycle: 4 } });
		expect(left?.record).toMatchObject({ moving: undefined });
		expect(left?.record.stopFor).toBeUndefined();
	});

	it("has one stopped for it started again, its move on it until it runs", () => {
		expect(undone("starting", { phase: "stopping", stopAfter: "left" })).toEqual({
			is: "to start",
			record: expect.objectContaining({ state: "starting", moving: expect.objectContaining({ stopAfter: "left" }) }),
		});
	});

	it.each(["stopped", "paused"] as const)("puts a %s one back as it was", (from) => {
		// Its target revoked meanwhile is nothing to it now.
		const back = undone("starting", { from, before }, { strandedOn: ["target"] });
		expect(back).toMatchObject({ is: "put back", record: { state: from, lifecycle: 5, ...before } });
		expect(back?.record.moving).toBeUndefined();
		expect(back?.record.strandedOn).toBeUndefined();
	});

	it("leaves one in error, as a revocation does, where its own host was revoked", () => {
		const strandedOn = ["target", "source"];
		for (const state of ["running", "starting"] as const) {
			const left = undone(state, { stopAfter: "left" }, { strandedOn });
			expect(left).toMatchObject({ is: "revoked", record: { reason: HOST_REVOKED_REASON, ports: [], mounts: toMake } });
			expect(left?.record).toMatchObject({ moving: undefined });
		}
		const left = undone("starting", { from: "stopped", before }, { strandedOn });
		// With its mounts as they were: its move never made them again.
		expect(left).toMatchObject({ is: "revoked", record: { reason: HOST_REVOKED_REASON, mounts: made, mountsAt: 3 } });
	});

	it("does nothing to one that isn't moving, or that another call has moved on", () => {
		expect(undoneMove(sandbox({ state: "running" }))).toBeUndefined();
		expect(undone("error", { from: "stopped", before })).toBeUndefined();
	});
});

describe("a move its backend failed", () => {
	const refused = new KantelError("conflict", "the sandbox changed");
	const unanswered = upgradeOutcomeUnknown("its host didn't answer");
	const placement = { hostId: "target" } as Placement;

	it("is undone, its caller told why, where its backend is sure", () => {
		expect(failedMoveOutcome(refused, undefined)).toEqual({ undone: true, told: refused });
	});

	it("is left moving for the sweep where its backend can't tell yet", () => {
		const outcome = failedMoveOutcome(unanswered, undefined);
		expect(outcome).toMatchObject({ undone: false, told: { code: "unavailable", message: MOVE_OUTCOME_UNKNOWN } });
	});

	it("goes by what its backend says once asked again", () => {
		expect(failedMoveOutcome(unanswered, { state: "done", placement })).toEqual({ placement });
		for (const [reason, why] of [
			["no room there", "no room there"],
			[undefined, "its host didn't answer"],
		] as const) {
			const outcome = failedMoveOutcome(unanswered, { state: "failed", reason });
			expect(outcome).toMatchObject({ undone: true, told: { message: `The move didn't happen: ${why}` } });
		}
	});
});
