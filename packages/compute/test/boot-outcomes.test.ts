// Every way a boot can end, one row each: what came of it, and what is recorded, sent or destroyed.
import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { bootDroppedMemory, createOutcomeUnknown, type Placement, startOutcomeUnknown } from "../src/backend.ts";
import {
	failedBootOutcome,
	type Lacking,
	lacking,
	memoryLetGo,
	publishedState,
	stoppedForLacking,
	unpublishedMachine,
} from "../src/boot-outcomes.ts";
import { runningOn } from "../src/boots.ts";
import { UNENFORCED, UNSUPPORTED_SIGNING } from "../src/egress/egress-enforcement.ts";
import type { StoredSandbox } from "../src/store.ts";

const failure = () => new KantelError("unavailable", "its host didn't answer");
const nothing: Lacking = { egress: false, signing: false };
const egress: Lacking = { egress: true, signing: false };
const signing: Lacking = { egress: false, signing: true };
const both: Lacking = { egress: true, signing: true };

describe("a boot that failed", () => {
	it.each([
		["a create never answered", "starting", "starting", createOutcomeUnknown(failure())],
		["a start never answered", "starting", "error", startOutcomeUnknown(failure())],
		["one that let its memory go", "memory lost", "memory lost", bootDroppedMemory(failure())],
		["one its host refused", "error", "error", failure()],
		["one that broke here", "error", "error", new Error("the store is down")],
	] as const)("(%s) leaves its sandbox %s, or %s with no lease", (_name, leased, unleased, error) => {
		expect(failedBootOutcome(error, { booting: { heartbeatAt: 1 } })).toBe(leased);
		expect(failedBootOutcome(error, { booting: undefined })).toBe(unleased);
	});
});

describe("the memory a booted sandbox's commands ran in", () => {
	const paused = { heartbeatAt: 1, paused: {} };
	const moving = (keepMemory: boolean) => ({ keepMemory }) as StoredSandbox["moving"];
	const gone = expect.stringContaining("the memory it was paused with was gone");

	const from = (state: StoredSandbox["state"]) => ({ booting: { heartbeatAt: 1, from: state } });
	const afresh = expect.stringContaining("the sandbox was started afresh from its disk");

	it.each([
		["paused, and resumed", { booting: paused }, undefined, gone],
		["in error after a failed resume, and resumed", { pausedSnapshotId: "snap_1" }, undefined, gone],
		["stopped with it for a move, and resumed where it was", { moving: moving(true) }, undefined, gone],
		["stopped for a move without it", { moving: moving(false) }, undefined, undefined],
		["running, and recovered", from("running"), undefined, afresh],
		["in error, and started", from("error"), undefined, afresh],
		["stopped, and resumed", from("stopped"), undefined, undefined],
		["booted by an older gateway", { booting: { heartbeatAt: 1 } }, undefined, undefined],
		["paused, and started from its disk", { booting: paused, memoryDropping: "why" }, "why", "why"],
	] as const)("(%s) goes, or not, by how its machine came back", (_name, sandbox, kept, cold) => {
		const record = {
			memoryDropping: undefined,
			booting: undefined,
			pausedSnapshotId: undefined,
			moving: undefined,
			machineAt: 5,
			...sandbox,
		};
		expect(memoryLetGo(record, {})).toBe(kept);
		// Booted from its disk before the run its record has, as its host says of a machine whose memory came back.
		expect(memoryLetGo(record, { bootedAt: 5 })).toBe(kept);
		expect(memoryLetGo(record, { bootedAt: 6 })).toEqual(cold);
		expect(memoryLetGo(record, { bootedCold: true })).toEqual(cold);
		// A record that names no machine has nothing to compare.
		expect(memoryLetGo({ ...record, machineAt: undefined }, { bootedAt: 6 })).toBe(kept);
	});
});

describe("what a booted machine lacks", () => {
	const takes = true;
	const vm = { type: "microvm", egressRevision: 5, signingFloor: 5 } as const;
	const has = { egressRevision: 5, signingVersion: 5 };

	it.each([
		["nothing it was sent", vm, has, takes, nothing],
		["egress changed since", { ...vm, egressRevision: 6 }, has, takes, egress],
		["egress, where what it was sent isn't known", vm, { ...has, egressRevision: undefined }, takes, egress],
		["signing changed since", { ...vm, signingFloor: 6 }, has, takes, signing],
		["signing it was never sent", vm, { egressRevision: 5 }, takes, signing],
		["no signing its floor is below", { ...vm, signingFloor: 4 }, has, takes, nothing],
		["no signing where none is asked for", { ...vm, signingFloor: undefined }, { egressRevision: 5 }, takes, nothing],
		["no signing as an isolate", { ...vm, type: "isolate", signingFloor: 6 }, has, takes, nothing],
		["nothing its backend can't send", { ...vm, egressRevision: 6, signingFloor: 6 }, has, false, nothing],
	] as const)("is %s", (_name, sandbox, sent, can, lacks) => {
		expect(lacking(sandbox, sent, can)).toEqual(lacks);
	});

	it("keeps its sandbox from running, but not from being in error with its host revoked", () => {
		for (const lacks of [nothing, egress, signing, both]) {
			const state = lacks === nothing ? "running" : undefined;
			expect(publishedState({ strandedOn: undefined }, "host_a", lacks)).toBe(state);
			expect(publishedState({ strandedOn: ["host_b"] }, "host_a", lacks)).toBe(state);
			expect(publishedState({ strandedOn: ["host_b", "host_a"] }, "host_a", lacks)).toBe("error");
		}
	});

	it.each([
		["refused", egress, UNENFORCED],
		["refused", both, UNENFORCED],
		["refused", signing, UNSUPPORTED_SIGNING],
		["spent", egress, "Its egress couldn't be applied to it while it started"],
		["spent", signing, "Its Git signing configuration couldn't be applied to it while it started"],
		["spent", both, "Its Git signing configuration couldn't be applied to it while it started"],
		["failed", both, undefined],
		["sent", both, undefined],
	] as const)("stops it, or not, where sending it was %s (%o)", (sending, lacks, reason) => {
		expect(stoppedForLacking(sending, lacks)).toBe(reason);
	});
});

describe("the machine of a boot whose sandbox moved on", () => {
	const began = { lifecycle: 3, recreating: undefined };
	const again = { lifecycle: 3, recreating: { hostId: "host_lost" } as StoredSandbox["recreating"] };
	const placed = { hostId: "host_a", latestSnapshotId: undefined };
	const unplaced = { hostId: undefined, latestSnapshotId: undefined };

	it.each([
		["its record gone", began, undefined, "destroyed"],
		["being deleted", began, { state: "deleting", lifecycle: 3, ...placed }, "destroyed"],
		["deleted, by a later attempt's delete", began, { state: "deleted", lifecycle: 4, ...placed }, "destroyed"],
		["in error, this attempt's own", began, { state: "error", lifecycle: 3, ...unplaced }, "left"],
		["starting, this attempt's own", began, { state: "starting", lifecycle: 3, ...unplaced }, "left"],
		["given up on as never made", began, { state: "error", lifecycle: 4, ...unplaced }, "attempt destroyed"],
		["given up on, and started again", began, { state: "starting", lifecycle: 5, ...unplaced }, "attempt destroyed"],
		["started again where it was placed", began, { state: "starting", lifecycle: 4, ...placed }, "left"],
		[
			"in error later, with a snapshot of its own",
			began,
			{ state: "error", lifecycle: 4, hostId: undefined, latestSnapshotId: "snap_1" },
			"left",
		],
		["running, a later attempt's", began, { state: "running", lifecycle: 4, ...unplaced }, "left"],
		[
			"lost where it was made again from",
			again,
			{ state: "lost", lifecycle: 4, ...unplaced, hostId: "host_lost" },
			"attempt destroyed",
		],
		["lost on another host", again, { state: "lost", lifecycle: 4, ...placed }, "left"],
		["lost, not made again", began, { state: "lost", lifecycle: 4, ...unplaced }, "left"],
	] as const)("(%s) is destroyed, or left", (_name, from, lost, becomes) => {
		expect(unpublishedMachine(from, lost)).toBe(becomes);
	});
});

describe("what a sandbox is recorded running on", () => {
	const record = {
		type: "microvm",
		resources: { vcpus: 1, memoryMb: 1024, diskGb: 5 },
		egressApplied: 5,
		signingApplied: 5,
		signingAppliedState: "env=5",
	} as StoredSandbox;
	const placement = { hostId: "host_a", capabilities: [] } as unknown as Placement;
	const on = (has: Parameters<typeof runningOn>[2], more: Partial<Placement> = {}, sandbox = record) => ({
		...sandbox,
		...runningOn(sandbox, { ...placement, ...more }, has),
	});

	it("moves on with what its machine was sent, never back", () => {
		const later = on({ egressRevision: 6, signingVersion: 6, signingState: "env=6" });
		expect(later).toMatchObject({ egressApplied: 6, signingApplied: 6, signingAppliedState: "env=6" });
		const earlier = on({ egressRevision: 4, signingVersion: 4, signingState: "env=4" });
		expect(earlier).toMatchObject({ egressApplied: 5, signingApplied: 5, signingAppliedState: "env=5" });
		const unknown = on({ egressRevision: undefined });
		expect(unknown).toMatchObject({ egressApplied: 5, signingApplied: 5, signingAppliedState: "env=5" });
		// The state alone, where no version is known; and none of it, where its machine has none.
		expect(on({ egressRevision: 6, signingState: "" })).toMatchObject({ signingApplied: 5 });
		expect(on({ egressRevision: 6, signingState: "" }).signingAppliedState).toBeUndefined();
	});

	it("takes its size from the machine, where its host says", () => {
		const resources = { vcpus: 2, memoryMb: 4096, diskGb: 20 };
		expect(on({ egressRevision: 5 }, { resources })).toMatchObject({ resources, shape: resources });
		expect(on({ egressRevision: 5 }, { resources: { ...resources, diskGb: 0 } }).shape).toEqual({
			vcpus: 2,
			memoryMb: 4096,
		});
		expect(on({ egressRevision: 5 })).toMatchObject({ resources: record.resources });
		expect(on({ egressRevision: 5 }).shape).toBeUndefined();
		expect(on({ egressRevision: 5 }, { resources }, { ...record, type: "isolate" }).shape).toBeUndefined();
	});
});
