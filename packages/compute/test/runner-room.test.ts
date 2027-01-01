// When the runner broker asks placement for room again, once it has refused some.
import { expect, it } from "vitest";
import type { RunnerPool } from "../src/runners/github-runners.ts";
import {
	HOST_REPORT_MS,
	ROOM_PROBE_MS,
	refused,
	type StoredWait,
	signed,
	spent,
	turnOf,
} from "../src/runners/runner-room.ts";

const kind = (label: string, vcpus: number): RunnerPool => ({
	label,
	template: "ubuntu",
	resources: { vcpus, memoryMb: vcpus * 1024 },
});
const LARGE = kind("large", 4);
const SMALL = kind("small", 2);
const KINDS = [LARGE, SMALL];
const FULL = { reason: "The hosts are full", account: false };
const T = 1_000_000;

/** The runners a pass makes at `now`: each turn taken by the lowest rank, then the older kind, as the broker does. */
function pass(wait: StoredWait | undefined, now: number) {
	const made: string[] = [];
	for (;;) {
		const [first] = KINDS.map((each) => ({ kind: each, may: turnOf(wait, each, KINDS, now) }))
			.flatMap(({ kind: each, may }) => ("turn" in may ? [{ kind: each, ...may }] : []))
			.sort((a, b) => a.rank - b.rank);
		if (first === undefined || made.length > 5) return { made, wait };
		made.push(`${first.kind.label} on a ${first.turn.as}`);
		wait = spent(wait, first.turn, now);
	}
}

it("makes one runner for one freed place, though a look for room falls due with its sign", () => {
	// Both refused as the hosts were full; then one sandbox goes, which counts from the hosts' next report, as the look does.
	let wait = refused(undefined, LARGE, { as: "free", round: 0 }, T, FULL, T + 1);
	wait = refused(wait, SMALL, { as: "free", round: 0 }, T, FULL, T + 1);
	wait = signed(wait, { many: false, counted: true }, T + 2);
	const at = T + 1 + HOST_REPORT_MS;
	const first = pass(wait, at);
	expect(first.made).toEqual(["large on a sign"]);
	// The look comes in its time, not at the next pass.
	expect(pass(first.wait, at + 5_000).made).toEqual([]);
	expect(pass(first.wait, at + ROOM_PROBE_MS).made).toEqual(["large on a probe"]);
});

it("gives a sign before a look, whichever kind was refused first", () => {
	let wait: StoredWait | undefined = refused(undefined, LARGE, { as: "free", round: 0 }, T, FULL, T + 1);
	// Room is told of after small's runner was made, and large looks for some: refused, it has had its turn at it.
	wait = signed(wait, { many: false, counted: true }, T + 10);
	const looked = T + 5 + HOST_REPORT_MS;
	wait = refused(wait, LARGE, { as: "probe", round: 1 }, looked, FULL, looked + 1);
	// Small's own refusal is recorded only then, and is older than the sign.
	wait = refused(wait, SMALL, { as: "free", round: 0 }, T + 9, FULL, looked + 2);
	expect(pass(wait, looked + 2 + HOST_REPORT_MS).made).toEqual(["small on a sign"]);
});
