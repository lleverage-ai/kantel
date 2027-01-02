// Where an upgrade's microVM is made, what its placement becomes, and what one that failed leaves, one row each.
import { isUpgradeOutcomeUnknown } from "@kantel/compute";
import { KantelError, placementReasonOf } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { HOST_FEATURES } from "../src/protocol.ts";
import type { Candidate } from "../src/scheduler.ts";
import type { HostRecord, PlacementRecord } from "../src/store.ts";
import {
	claimedBy,
	cleared,
	failedCopy,
	handedOver,
	type Intent,
	intending,
	letGoBy,
	madeOnHost,
	mayMoveInstead,
	moveTarget,
	neverBegins,
	ownHost,
	type RolledBack,
	type SnapshotAt,
	takingOver,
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
			"its own, full, which makes them itself",
			undefined,
			[up(host("own", [isolateUpgrade], 100))],
			["exhausted", "insufficient_capacity", "No host can take a microVM of size default (full)"],
		],
		[
			"its own, full, and another away",
			undefined,
			[up(host("own", [isolateUpgrade], 100)), up(extracts, false)],
			["exhausted", "insufficient_capacity", "No host can take a microVM of size default (full, not connected)"],
		],
		[
			"its own, with room as it last said, that refused it",
			undefined,
			[up(host("own", [isolateUpgrade]))],
			["exhausted", "insufficient_capacity", expect.stringContaining("no room for the microVM after all")],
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

	it.each([
		["the microVM's", { tier: "microvm", hostId: "target", admission: "adm_1" }, true],
		["another upgrade's microVM there", { tier: "microvm", hostId: "target", admission: "adm_2" }, false],
		["a microVM's elsewhere", { tier: "microvm", hostId: "other", admission: "adm_1" }, false],
		["the isolate's still", { tier: "isolate", hostId: "own", upgrade: { operationId: "upg_1" } }, false],
		["gone", undefined, false],
	] as const)("to hand over, its placement read back as %s, was or wasn't all the same", (_name, read, landed) => {
		expect(handedOver(read as PlacementRecord | undefined, "target", "adm_1")).toBe(landed);
	});
});

describe("an isolate's placement, at each step of its upgrade", () => {
	const now = 5_000;
	const size = { name: "default", vcpus: 2, memoryMiB: 2048, diskGiB: 20 };
	const copy: Intent = { operationId: "upg_1", target: "target", phase: "copy", size, admission: "adm_copy" };
	const inPlace: Intent = { operationId: "upg_1", target: "own", phase: "host", size };
	const isolate: PlacementRecord = {
		sandboxId: "sbx_1",
		hostId: "own",
		tier: "isolate",
		size: "isolate",
		owner: "acct_1",
		vcpus: 0,
		memoryMiB: 256,
		diskGiB: 1,
		state: "running",
		createdAt: 1_000,
		updatedAt: 2_000,
		attempt: 3,
		admission: "adm_isolate",
	};
	const claim = { by: "rbk_1", until: now + 100 };
	const on = (upgrade: Intent, more: Partial<PlacementRecord> = {}): PlacementRecord => ({
		...isolate,
		...more,
		upgrade,
	});
	const microvm: PlacementRecord = { ...isolate, tier: "microvm" };
	const later = { ...copy, operationId: "upg_2" };

	it("takes an upgrade, and the same one again with what it kept and the size placed now", () => {
		expect(intending(isolate, "own", copy, now)).toEqual({ ...isolate, upgrade: copy, updatedAt: now });
		const again = { ...copy, admission: "adm_again", size: { ...size, name: "large" } };
		expect(intending(on(copy), "own", again, now)?.upgrade).toEqual({ ...again, admission: "adm_copy" });
	});

	it.each([
		["a microVM already", microvm],
		["on another host since", { ...isolate, hostId: "other" }],
		["held by a lost host's fence", { ...isolate, fenced: {} as NonNullable<PlacementRecord["fenced"]> }],
		["one it was settled on as never to begin", { ...isolate, upgradesOver: ["upg_0", "upg_1"] }],
		["under another upgrade", on(later)],
		["under the same one, to another host", on({ ...copy, target: "other" })],
		["under the same one, by its own host", on({ ...copy, phase: "host" })],
		["being rolled back", on({ ...copy, rollingBack: true })],
		["claimed to be rolled back", on({ ...copy, settling: claim })],
	])("takes no upgrade when %s", (_name, latest) => {
		expect(intending(latest, "own", copy, now)).toBeUndefined();
	});

	const made = {
		sandboxId: "sbx_1",
		tier: "microvm",
		size: "default",
		owner: "acct_1",
		vcpus: 2,
		memoryMiB: 2048,
		diskGiB: 20,
		state: "starting",
		createdAt: 1_000,
		updatedAt: now,
		attempt: 3,
	};

	it("becomes the microVM its own host made, by the isolate's name, only over that upgrade", () => {
		const becomes = (latest: PlacementRecord) => madeOnHost(latest, "upg_1", "own", size, now);
		expect(becomes(on(inPlace))).toEqual({ ...made, hostId: "own", admission: "adm_isolate" });
		for (const latest of [isolate, microvm, on({ ...inPlace, operationId: "upg_2" }), on(copy)]) {
			expect(becomes(latest)).toBeUndefined();
		}
		expect(becomes(on(inPlace, { hostId: "other" }))).toBeUndefined();
	});

	it("becomes the microVM a copy made, by the copy's name, owing its host the isolate's removal", () => {
		const becomes = takingOver(on(copy, { state: "stopped" }), isolate, copy, size, undefined, now);
		const cleanup = { hostId: "own", operationId: "upg_1" };
		expect(becomes).toEqual({ ...made, hostId: "target", admission: "adm_copy", cleanup });
		expect(takingOver(on(copy), isolate, copy, size, "acct_2", now)?.owner).toBe("acct_2");
		// One begun by a gateway from before copies had names of their own goes by the isolate's.
		const { admission: _none, ...unnamed } = copy;
		expect(takingOver(on(unnamed), isolate, unnamed, size, undefined, now)?.admission).toBe("adm_isolate");
	});

	it.each([
		["no upgrade is on it", isolate],
		["it is a microVM already", microvm],
		["another upgrade is on it", on(later)],
		["it was made again since", on(copy, { createdAt: 1_001 })],
		["it is another admission's", on(copy, { admission: "adm_other" })],
		["the copy is to another host", on({ ...copy, target: "other" })],
		["the copy is another of the same upgrade", on({ ...copy, admission: "adm_other" })],
		["a rollback of it has begun, its claim let go", on({ ...copy, rollingBack: true })],
		["a rollback of it is claimed", on({ ...copy, settling: claim })],
	])("isn't handed to a copy's microVM when %s", (_name, latest) => {
		expect(takingOver(latest, isolate, copy, size, undefined, now)).toBeUndefined();
	});

	it("is rid of an upgrade that is over, which never begins on it again, unless it goes on to another host", () => {
		expect(cleared(on(inPlace), "upg_1", {}, now)).toEqual({ ...isolate, upgradesOver: ["upg_1"], updatedAt: now });
		expect(cleared(on(inPlace), "upg_1", { goesOn: true }, now)).toEqual({ ...isolate, updatedAt: now });
		const held = on({ ...copy, settling: claim });
		expect(cleared(held, "upg_1", { token: "rbk_1" }, now)).not.toHaveProperty("upgrade");
		expect(cleared(held, "upg_1", { token: "rbk_2" }, now)).toBeUndefined();
		expect(cleared(on(copy), "upg_1", { token: "rbk_1" }, now)).toBeUndefined();
		for (const latest of [isolate, microvm, on(later)]) expect(cleared(latest, "upg_1", {}, now)).toBeUndefined();
	});

	it("remembers the last 16 upgrades that never begin on it, each once, the newest last", () => {
		const ids = Array.from({ length: 16 }, (_, index) => `upg_old${index}`);
		const over = (upgradesOver: string[]) => neverBegins({ ...isolate, upgradesOver }, "upg_1")?.upgradesOver;
		expect(over(ids)).toEqual([...ids.slice(1), "upg_1"]);
		expect(over(["upg_1", "upg_0"])).toEqual(["upg_0", "upg_1"]);
		// Another's under way stays; its own begun meanwhile, or a microVM, is left.
		expect(neverBegins(on(later), "upg_1")).toEqual({ ...on(later), upgradesOver: ["upg_1"] });
		expect(neverBegins(on(copy), "upg_1")).toBeUndefined();
		expect(neverBegins(microvm, "upg_1")).toBeUndefined();
	});

	it("has one rollback at a time, which has begun for good once claimed", () => {
		const claims = (latest: PlacementRecord) => claimedBy(latest, "upg_1", "rbk_2", now, 100)?.upgrade;
		const claimed = { ...copy, settling: { by: "rbk_2", until: now + 100 }, rollingBack: true };
		expect(claims(on(copy))).toEqual(claimed);
		expect(claims(on({ ...copy, settling: { by: "rbk_1", until: now } }))).toEqual(claimed);
		expect(claims(on({ ...copy, settling: { by: "rbk_1", until: now + 1 } }))).toBeUndefined();
		expect(claims(on(later))).toBeUndefined();
		expect(claims(isolate)).toBeUndefined();

		const held = on({ ...copy, settling: claim, rollingBack: true });
		expect(letGoBy(held, "upg_1", "rbk_1")).toEqual(on({ ...copy, rollingBack: true }));
		expect(letGoBy(held, "upg_1", "rbk_2")).toBeUndefined();
		expect(letGoBy(held, "upg_2", "rbk_1")).toBeUndefined();
	});
});
