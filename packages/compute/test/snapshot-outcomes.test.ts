// What becomes of a snapshot as it is taken, saved, used or deleted, one row each.
import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import {
	becomesNewest,
	leastMemory,
	newestMovesBack,
	olderThan,
	poolToMakeIn,
	replacedBy,
	sameTier,
} from "../src/snapshots/snapshot-outcomes.ts";
import type { StoredSnapshot } from "../src/store.ts";

/** What `call` answers, or the code and words it is refused with. */
function outcome<T>(call: () => T) {
	try {
		return call();
	} catch (error) {
		if (!(error instanceof KantelError)) throw error;
		return [error.code, error.message] as const;
	}
}
const snapshot = (id: string, createdAt: number, over: Partial<StoredSnapshot> = {}) =>
	({ id, createdAt, kind: "automatic", state: "ready", sandboxType: "microvm", ...over }) as StoredSnapshot;

describe("a snapshot taken as its sandbox runs", () => {
	const asked = { lifecycle: 1, latestSnapshotId: "a" };

	it.each([
		["the one it had when asked still its newest", asked, true],
		["the same, by a clock ahead", { ...asked, latestSnapshotAt: 9 }, true],
		["an older one published since", { lifecycle: 1, latestSnapshotId: "b", latestSnapshotAt: 4 }, true],
		["a newer one published since", { lifecycle: 1, latestSnapshotId: "b", latestSnapshotAt: 6 }, false],
		["left with none since, as it ran", { lifecycle: 1, latestSnapshotId: undefined }, true],
		["stopped, moved or upgraded since", { ...asked, lifecycle: 2 }, false],
	] as const)("becomes its newest, or not: %s", (_name, latest, becomes) => {
		expect(becomesNewest({ createdAt: 5 }, asked, latest)).toBe(becomes);
	});

	const upgradedFrom = (at: number) => ({ at }) as never;
	it.each([
		["as it was", { type: "microvm" }, true],
		["gone", undefined, true],
		["an upgrade begun", { type: "microvm", upgrading: {} as never }, false],
		["upgraded", { type: "microvm", upgradedFrom: upgradedFrom(3) }, false],
		["of another tier", { type: "isolate" }, false],
	] as const)("is of what its sandbox was, or can't be told: %s", (_name, latest, same) => {
		expect(sameTier({ type: "microvm" }, latest)).toBe(same);
	});
});

describe("the pool a sandbox made from a snapshot goes in", () => {
	it.each([
		["its own", { recorded: "a", holderPool: "a" }, undefined, { pool: "a" }],
		["its own, its holder's not known", { recorded: "a" }, undefined, { pool: "a" }],
		["its holder's, for one from before pools", { holderPool: "b" }, undefined, { pool: "b" }],
		["not known", {}, undefined, { pool: undefined }],
		[
			"none, its host moved",
			{ recorded: "a", holderPool: "b" },
			undefined,
			{ refused: "its host moved", pool: "a", holderPool: "b" },
		],
		[
			"its own, of a ref naming no host",
			{ recorded: "a", holderPool: "b", namesHost: false },
			undefined,
			{ pool: "a" },
		],
		["the one it must go in", { recorded: "a" }, "a", { pool: "a" }],
		["none, where it must go in another", { recorded: "a" }, "c", { refused: "another pool", pool: "a" }],
		["none, where it must go in one and its own isn't known", {}, "c", { refused: "pool unknown" }],
		[
			"none, its host moved to the one it must go in",
			{ recorded: "a", holderPool: "c" },
			"c",
			{ refused: "its host moved", pool: "a", holderPool: "c" },
		],
	] as const)("is %s", (_name, pools, kept, pool) => {
		expect(poolToMakeIn({ recorded: undefined, holderPool: undefined, namesHost: true, ...pools }, kept)).toEqual(pool);
	});
});

describe("a snapshot deleted", () => {
	const resumes = ["conflict", "A stopped sandbox's newest snapshot is what it resumes from"];
	const stopping = ["conflict", expect.stringContaining("once it has stopped")];

	it.each([
		["not its sandbox's newest", "automatic", "stopped", "other", false],
		["its running sandbox's newest", "automatic", "running", "snap", true],
		["the newest of one lost", "automatic", "lost", "snap", true],
		["what a stopped one resumes from", "automatic", "stopped", "snap", resumes],
		["what a paused one resumes from", "automatic", "paused", "snap", resumes],
		["what one in error resumes from", "automatic", "error", "snap", resumes],
		["what one is starting from", "automatic", "starting", "snap", resumes],
		["of one stopping, about to name one", "automatic", "stopping", "other", stopping],
		["a saved one, as its sandbox stops", "saved", "stopping", "other", false],
	] as const)("moves its sandbox's newest back first, or is refused: %s", (_name, kind, state, newest, back) => {
		expect(outcome(() => newestMovesBack({ id: "snap", kind }, { state, latestSnapshotId: newest }))).toEqual(back);
	});

	const history = [
		snapshot("first", 1),
		snapshot("isolate's", 2, { sandboxType: "isolate" }),
		snapshot("going", 3, { state: "deleting" }),
		snapshot("second", 4),
		snapshot("from", 5),
		snapshot("later", 6),
	];
	it.each([
		["those before it, ready and of its tier", history, { id: "from", createdAt: 5 }, ["second", "first"]],
		["none before the first", history, { id: "first", createdAt: 1 }, []],
		["its record gone, those of an earlier time", history, { id: "gone", createdAt: 4 }, ["first"]],
	] as const)("may be followed as the newest by %s", (_name, kept, from, older) => {
		expect(olderThan(from, { type: "microvm" }, kept).map(({ id }) => id)).toEqual(older);
	});
});

describe("a save", () => {
	const named = [snapshot("old", 1, { kind: "saved" })];
	const full = ["exhausted", "The account may keep 2 saved snapshots"];

	it.each([
		["nothing", {}, { named: [], count: 1 }, []],
		["the one of its name", { replace: true }, { named, count: 2 }, named],
		["none of its name, asked to", { replace: true }, { named: [], count: 1 }, []],
		["nothing: its name is taken", {}, { named, count: 1 }, ["conflict", "A saved snapshot is already named one"]],
		["nothing: there are too many", {}, { named: [], count: 2 }, full],
		["nothing: there are too many, asked to", { replace: true }, { named: [], count: 2 }, full],
	] as const)("replaces %s", (_name, asked, saved, replaced) => {
		expect(outcome(() => replacedBy({ name: "one", ...asked }, saved, 2))).toEqual(replaced);
	});

	const refused = ["invalid", "Only a microVM's snapshot takes minMemoryMb"];
	it.each([
		["as asked", 512, "microvm", { minMemoryMb: 256 }, 512],
		["none, asked for 0", 0, "microvm", { minMemoryMb: 256 }, undefined],
		["that of the one it replaces", undefined, "microvm", { minMemoryMb: 256 }, 256],
		["none", undefined, "microvm", undefined, undefined],
		["refused of an isolate", 512, "isolate", undefined, refused],
		["none of an isolate, asked for 0", 0, "isolate", undefined, undefined],
	] as const)("has a least memory: %s", (_name, asked, type, replacing, least) => {
		expect(outcome(() => leastMemory(asked, type, replacing))).toEqual(least);
	});
});
