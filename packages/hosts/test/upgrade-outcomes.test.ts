// Where an upgrade's microVM is made, and what one that failed leaves, one row each.
import { isUpgradeOutcomeUnknown } from "@kantel/compute";
import { KantelError, placementReasonOf } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { HOST_FEATURES } from "../src/protocol.ts";
import type { Candidate } from "../src/scheduler.ts";
import type { HostRecord, PlacementRecord } from "../src/store.ts";
import {
	failedCopy,
	failedHandover,
	mayMoveInstead,
	moveTarget,
	ownHost,
	type RolledBack,
	type SnapshotAt,
} from "../src/upgrade-outcomes.ts";

const { filesExtract, guestFeatures, isolateUpgrade, isolateUpgradeFrom } = HOST_FEATURES;

const host = (id: string, features: readonly string[], freeMemoryMiB = 30_000) =>
	({
		id,
		name: id,
		facts: {
			cpus: 16,
			memoryMiB: 32_768,
			tiers: ["microvm"],
			sizes: [{ name: "default", vcpus: 2, memoryMiB: 2048, diskGiB: 20 }],
			features,
		},
		capacity: { freeMemoryMiB, freeDiskGiB: 400, running: 0, stopped: 0, load1: 0 },
	}) as unknown as HostRecord;

/** What `call` answers, or the code, reason and words it is refused with. */
function outcome<T>(call: () => T) {
	try {
		return call();
	} catch (error) {
		if (!(error instanceof KantelError)) throw error;
		return [error.code, placementReasonOf(error), error.message] as const;
	}
}

describe("the isolate's own host", () => {
	const cant = ["not_supported", "host_unavailable", expect.stringContaining("can't make a microVM from a snapshot")];

	it.each([
		["one that upgrades", [isolateUpgrade], undefined, "own"],
		["one that upgrades, the snapshot elsewhere", [isolateUpgrade], "elsewhere", "own"],
		["one that upgrades from a snapshot, which it has", [isolateUpgrade, isolateUpgradeFrom], "here", "own"],
		["one that can't from the snapshot it has", [isolateUpgrade], "here", cant],
		["one that doesn't upgrade", [], undefined, undefined],
		["one that doesn't upgrade, with the snapshot", [], "here", cant],
	] as const)("(%s) makes the microVM, or not", (_name, features, snapshot: SnapshotAt, made) => {
		const hosts = [host("other", [isolateUpgrade, isolateUpgradeFrom]), host("own", features)];
		expect(outcome(() => ownHost(hosts, "own", snapshot)?.id)).toEqual(made);
	});

	it("is refused for a snapshot it has where it isn't one the sandbox may use", () => {
		expect(outcome(() => ownHost([], "own", "here"))).toEqual(cant);
	});

	it.each([
		["exhausted", true],
		["not_supported", true],
		["conflict", false],
		["unavailable", false],
	] as const)("refusing as %s leaves it to another: %s, never from a snapshot it has", (code, moves) => {
		const refusal = new KantelError(code, "not here");
		expect(mayMoveInstead(refusal, undefined)).toBe(moves);
		expect(mayMoveInstead(refusal, "elsewhere")).toBe(moves);
		expect(mayMoveInstead(refusal, "here")).toBe(false);
		expect(mayMoveInstead(new Error("not here"), undefined)).toBe(false);
	});
});

describe("the host an isolate's files move to", () => {
	const own = host("own", [filesExtract, guestFeatures]);
	const extracts = host("extracts", [filesExtract]);
	const checks = host("checks", [filesExtract, guestFeatures]);
	const up = (each: HostRecord, connected = true): Candidate => ({
		host: each,
		connected,
		reservedMemoryMiB: 0,
		reservedDiskGiB: 0,
		owners: new Set(),
	});

	it.each([
		["one that takes files", undefined, [up(own), up(extracts)], "extracts"],
		["one that checks the snapshot's agent", "elsewhere", [up(checks)], "checks"],
		[
			"none that checks the snapshot's agent",
			"elsewhere",
			[up(extracts)],
			["not_supported", "host_unavailable", expect.stringContaining("can't check its guest agent")],
		],
		[
			"none that checks it, nor has room",
			"elsewhere",
			[up(host("full", [filesExtract], 100))],
			["exhausted", "host_unavailable", expect.stringContaining("no hosts have joined")],
		],
		[
			"only its own, full, with the snapshot",
			"here",
			[up(own)],
			["exhausted", "host_unavailable", expect.stringContaining("where the snapshot is, has no room")],
		],
		[
			"the snapshot's, away",
			"elsewhere",
			[up(checks, false)],
			["exhausted", "host_unavailable", expect.stringContaining("not connected")],
		],
		[
			"the snapshot's, full",
			"elsewhere",
			[up(host("full", [filesExtract, guestFeatures], 100))],
			["exhausted", "insufficient_capacity", expect.stringContaining("full")],
		],
		[
			"none but its own, and one that takes no files",
			undefined,
			[up(own), up(host("old", []))],
			["exhausted", "no_host", expect.stringContaining("No host can make a microVM from this isolate")],
		],
		[
			"one that is away",
			undefined,
			[up(extracts, false)],
			["exhausted", "no_host", expect.stringContaining("not connected")],
		],
	] as const)("is, of %s, that one or none", (_name, snapshot: SnapshotAt, candidates, chosen) => {
		expect(outcome(() => moveTarget({ tier: "microvm" }, candidates, "own", snapshot).host.id)).toEqual(chosen);
	});
});

describe("an upgrade that failed", () => {
	const error = new KantelError("invalid", "the archive is refused");

	it.each([
		["done", false, "the archive is refused"],
		["unreachable", true, "couldn't be rolled back yet"],
		["busy", true, "another gateway is settling it"],
		["superseded", true, "another gateway is settling it"],
	] as const satisfies readonly (readonly [RolledBack, boolean, string])[])(
		"its rollback %s, isn't known to have (%s)",
		(rolled, unknown, words) => {
			const failed = failedCopy(error, rolled);
			expect(isUpgradeOutcomeUnknown(failed)).toBe(unknown);
			expect(String(failed)).toContain(words);
			expect(String(failed)).toContain("the archive is refused");
		},
	);

	const isolate = { tier: "isolate", hostId: "own", upgrade: { operationId: "upg_1" } };
	it.each([
		["the microVM's", { tier: "microvm", hostId: "target" }, "landed"],
		["a microVM's elsewhere", { tier: "microvm", hostId: "other" }, "unknown"],
		["the isolate's still", isolate, "never landed"],
		["the isolate's, in a later upgrade", { ...isolate, upgrade: { operationId: "upg_2" } }, "unknown"],
		["the isolate's, in no upgrade", { ...isolate, upgrade: undefined }, "unknown"],
		["not to be read", undefined, "unknown"],
	] as const)("to hand over, its placement read back as %s", (_name, read, came) => {
		expect(failedHandover(read as PlacementRecord | undefined, "target", "upg_1")).toBe(came);
	});
});
