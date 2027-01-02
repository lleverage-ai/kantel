// What becomes of what a host says of a sandbox, one row each.
import { describe, expect, it } from "vitest";
import { type EventKnown, eventComesTo, mayApply, toldOf } from "../src/report-outcomes.ts";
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
	updatedAt: 10,
	...over,
});

describe("an event comes to", () => {
	const named = { state: "stopped", admission: "adm_1" };
	const unnamed = { state: "stopped" };
	const rows: readonly (readonly [what: string, known: Partial<EventKnown>, outcome: string])[] = [
		["what its host says of a sandbox placed there", {}, "applied"],
		["a word from a connection whose hello was refused", { helloTaken: false }, "ignored"],
		["a sandbox with no placement", { placement: undefined }, "ignored"],
		["a sandbox on another host by now", { placement: placed({ hostId: "host_2" }) }, "ignored"],
		["a sandbox a lost host's fence holds", { placement: placed({ fenced: 1 }) }, "ignored"],
		["an earlier attempt's machine", { said: { ...named, admission: "adm_0" } }, "ignored"],
		["an earlier attempt's machine, deleted", { said: { state: "deleted", admission: "adm_0" } }, "ignored"],
		["one whose placement names no admission", { placement: placed({ admission: undefined }) }, "applied"],
		["a word that names its admission, its host connected again since", { stillLast: false }, "applied"],
		["a word that names none, its host still on that connection", { said: unnamed }, "applied"],
		["a word that names none, its host connected again since", { said: unnamed, stillLast: false }, "ignored"],
		["that it was deleted", { said: { ...named, state: "deleted" } }, "forgotten"],
		["that it was deleted, of no named admission", { said: { state: "deleted" } }, "forgotten"],
		["a sandbox recorded as lost", { placement: placed({ state: "lost" }) }, "applied"],
	];
	it.each(rows)("%s", (_, known, outcome) => {
		const all = { hostId: "host_1", said: named, helloTaken: true, placement: placed(), stillLast: true, ...known };
		expect(eventComesTo(all)).toBe(outcome);
	});
});

describe("an event said at 5 may be applied", () => {
	const event = { state: "stopped", at: 5, late: true, isNewest: false };
	const since = { state: "running", updatedAt: 6 };
	it.each([
		["taken at once, whatever was written since", { late: false }, since, true],
		["taken late, and the newest still, whatever was written since", { isNewest: true }, since, true],
		["taken late, where the placement says the same", {}, { ...since, state: "stopped" }, true],
		["taken late, over what was written before it was said", {}, { ...since, updatedAt: 4 }, true],
		["taken late, over what was written as it was said", {}, { ...since, updatedAt: 5 }, true],
		["taken late, over what was written since", {}, since, false],
	] as const)("%s", (_, over, latest, may) => {
		expect(mayApply(latest, { ...event, ...over })).toBe(may);
	});
});

describe("the compute plane is told", () => {
	it.each([
		["that it is back, where it was lost", { state: "lost" }, { state: "stopped" }, ["back"]],
		["that it is back, where that is still to be told", { returned: 3 }, { state: "stopped" }, ["back"]],
		["that its machine ended", {}, { state: "stopped", exit: "crashed" }, ["end"]],
		["that it is back, and ended", { state: "lost" }, { state: "error", exit: "crashed" }, ["back", "end"]],
		["how its guest is, where it runs", {}, { state: "running" }, ["health"]],
		["nothing of a stop that Kantel asked for", {}, { state: "stopped" }, []],
	] as const)("%s", (_, placement, said, told) => {
		const all = Object.entries(toldOf(placed(placement), said));
		expect(all.filter(([, is]) => is).map(([what]) => what)).toEqual(told);
	});
});
