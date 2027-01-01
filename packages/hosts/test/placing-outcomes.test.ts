// What a create or fork may be placed over, and what one that failed leaves, one row each.
import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { refusedTaken, unansweredErrors } from "../src/host-errors.ts";
import { failedPlacing, lostCopyOf, putBackLost, refuseTaken, strayToDelete } from "../src/placing-outcomes.ts";
import type { PlacementRecord } from "../src/store.ts";

const placed = (over: Partial<PlacementRecord> = {}): PlacementRecord => ({
	sandboxId: "sbx_1",
	admission: "adm_1",
	hostId: "host_1",
	tier: "microvm",
	size: "default",
	vcpus: 2,
	memoryMiB: 2048,
	diskGiB: 20,
	state: "running",
	createdAt: 1,
	updatedAt: 1,
	...over,
});
const upgrade = { operationId: "upg_1", target: "host_2", phase: "copy" } as const;
const move = {
	operationId: "mov_1",
	target: "host_2",
	phase: "copy",
	size: { name: "default", vcpus: 2, memoryMiB: 2048, diskGiB: 20 },
} as const;

/** What `call` answers, or the words it is refused with. */
function outcome<T>(call: () => T) {
	try {
		return call();
	} catch (error) {
		if (!(error instanceof KantelError)) throw error;
		expect(error.code).toBe("conflict");
		return error.message;
	}
}

describe("a create or fork of an ID", () => {
	it.each([
		["with no placement", undefined, undefined],
		["its host says it doesn't have", { state: "lost" }, undefined],
		["an earlier attempt's, its host says it doesn't have", { state: "lost", attempt: 1 }, undefined],
		["a later attempt's, whatever became of it", { state: "lost", attempt: 3 }, "made again since"],
		["being made", { state: "starting" }, "is being made"],
		["there already", { state: "running" }, "ID exists"],
		["a copy no longer wanted", { state: "lost", orphan: true }, "still being deleted"],
		["being deleted on its host", { state: "lost", deleter: { by: "a", until: 9 } }, "still being deleted"],
	] as const)("goes in, or not: %s", (_name, over, refused) => {
		const existing = over === undefined ? undefined : placed(over as Partial<PlacementRecord>);
		const call = () => refuseTaken(existing, 2);
		if (refused === undefined) return expect(call()).toBeUndefined();
		expect(call).toThrow(refused);
		try {
			call();
		} catch (error) {
			expect(refusedTaken(error)).toBe(true);
		}
	});
});

describe("a lost host's sandbox made again", () => {
	const fenced = { hostId: "lost", state: "lost", fenced: 5 };
	const owed = { hostId: "lost", operationId: "lst_0", tier: "microvm", fenced: true } as const;
	const notIts = expect.stringContaining("isn't the one its lost host's fence holds");

	it.each([
		["its fence done, its copy deleted", undefined, undefined],
		["held by that host's fence", fenced, { ...owed, operationId: "lst_1", admission: "adm_1" }],
		["an earlier try's, never made, still owing it", { state: "lost", cleanup: owed }, owed],
		["an earlier try's, never made, owing nothing", { state: "lost" }, undefined],
		["an earlier try's, being made", { state: "starting", cleanup: owed }, expect.stringContaining("being made again")],
		["an earlier try's, fenced in turn", { state: "lost", fenced: 6, cleanup: owed }, notIts],
		["on that host, not fenced", { hostId: "lost" }, notIts],
		["a late copy of a deleted sandbox", { ...fenced, orphan: true }, notIts],
		["fenced there, owing another host", { ...fenced, cleanup: { ...owed, hostId: "host_2" } }, notIts],
		["owing another host", { state: "lost", cleanup: { ...owed, hostId: "host_2" } }, notIts],
		["owing that host a copy no fence holds", { state: "lost", cleanup: { ...owed, fenced: undefined } }, notIts],
		["moving", { ...fenced, move }, notIts],
		["upgrading", { ...fenced, upgrade }, notIts],
	] as const)("owes that host what its fence holds, or is refused: %s", (_name, over, owes) => {
		const existing = over === undefined ? undefined : placed(over as Partial<PlacementRecord>);
		expect(outcome(() => lostCopyOf(existing, "lost", "lst_1"))).toEqual(owes);
	});

	const previous = placed({ hostId: "lost", state: "lost", fenced: 5, admission: "adm_0" });
	const cleanup = { ...owed, hostId: "lost" };
	const written = placed({ state: "starting", createdAt: 7, cleanup });
	const { cleanup: _owed, ...done } = written;
	const earlier = placed({ hostId: "host_2", state: "lost", cleanup });
	const { cleanup: _earlier, ...earlierDone } = earlier;

	it.each([
		["still as it wrote it", written, written, previous, { ...previous, updatedAt: 9 }],
		["over an earlier try's", written, written, earlier, { ...earlier, updatedAt: 9 }],
		["over an earlier try's, the copy deleted since", done, written, earlier, { ...earlierDone, updatedAt: 9 }],
		["the copy it took over deleted since", done, written, previous, "removed"],
		["over nothing", done, done, undefined, "removed"],
		["over one owing nothing", done, done, earlierDone, { ...earlierDone, updatedAt: 9 }],
		["made after all", { ...written, state: "running" }, written, previous, "left"],
		["placed again since", { ...written, admission: "adm_2" }, written, previous, "left"],
		["nothing before it, placed again since", { ...done, createdAt: 8 }, done, undefined, "left"],
	] as const)("leaves, once that fails: %s", (_name, latest, wrote, before, left) => {
		expect(putBackLost(latest, wrote, before, 9)).toEqual(left);
	});
});

describe("a create or fork that failed", () => {
	const unanswered = new KantelError("unavailable", "The link dropped");
	unansweredErrors.add(unanswered);
	const late = new KantelError("conflict", "The link dropped as it was refused");
	unansweredErrors.add(late);

	it.each([
		["its host has something by that ID", new KantelError("conflict", "exists"), "another's"],
		["the same, its answer in doubt", late, "another's"],
		["never answered", unanswered, "kept"],
		["its host never reached", new KantelError("unavailable", "not connected"), "removed"],
		["refused for want of room", new KantelError("exhausted", "full"), "removed"],
		["a failure of no host's", new Error("no"), "removed"],
	] as const)("leaves its placement: %s", (_name, error, left) => {
		expect(failedPlacing(error)).toBe(left);
	});
});

describe("a late copy on host_1", () => {
	const cleanup = { hostId: "host_1", operationId: "mov_0" };

	it.each([
		["its sandbox gone", undefined, true, false],
		["its sandbox on another host", { hostId: "host_2" }, false, true],
		["its sandbox placed again there", {}, false, false],
		["its sandbox placed again there, the two told apart", {}, true, true],
		["its sandbox there and fenced, the two told apart", { fenced: 5 }, true, false],
		["its removal owed already", { hostId: "host_2", cleanup }, true, false],
		["its sandbox moving", { hostId: "host_2", move }, true, false],
		["its sandbox upgrading", { hostId: "host_2", upgrade }, true, false],
	] as const)("is deleted by its ID, or not: %s", (_name, over, tellsApart, deleted) => {
		const latest = over === undefined ? undefined : placed(over as Partial<PlacementRecord>);
		expect(strayToDelete(latest, "host_1", tellsApart)).toBe(deleted);
	});
});
