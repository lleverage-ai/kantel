// What becomes of each kind of copy a host reports, one row each: what its holder is recorded as, or why it is left.
// `disk-holdings.test.ts` has what is read and written for them.
import { describe, expect, it } from "vitest";
import {
	COPY_DELETE_AGAIN_MS,
	type CopyOutcome,
	mayHold,
	type OutcomeOnceRead,
	objectCopies,
	rootfsOutcome,
	SNAPSHOT_ORPHAN_GRACE_MS,
	snapshotOutcome,
	stickyCopies,
	stickyOutcome,
	templateOutcome,
	unreportedOutcome,
} from "../src/disks/holdings-outcomes.ts";
import type { StoredDiskHolder } from "../src/store.ts";

const AT = 1_800_000_000_000;
const DIGEST = `sha256:${"1".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"2".repeat(64)}`;
const shared = { state: "online", accountId: undefined, poolId: "pool_a", poolSince: undefined } as const;
const its = { ...shared, accountId: "acc_1" };
const others = { ...shared, accountId: "acc_2" };
const revoked = { ...shared, state: "revoked" } as const;
const moved = { ...shared, poolSince: 1 };

const holder = (state: StoredDiskHolder["state"], more: Partial<StoredDiskHolder> = {}) =>
	({ state, since: 1, ...more }) as StoredDiskHolder;

/** What an outcome is once the catalogue says `read`. */
const once = <Read>(outcome: OutcomeOnceRead<Read>, read: Read): CopyOutcome => {
	if (typeof outcome !== "function") throw new Error("nothing was to be read");
	return outcome(read);
};

describe("a host", () => {
	it.each([
		["unknown", undefined, false],
		["revoked", revoked, false],
		["shared", shared, true],
		["of the account", its, true],
		["of another", others, false],
	] as const)("(%s) may hold an account's data, or not", (_name, host, may) => {
		expect(mayHold(host, "acc_1")).toBe(may);
	});
});

describe("a sticky disk's version", () => {
	const recorded = { accountId: "acc_1" };

	it("is left, nothing read, with a holder that isn't a fetch of it", () => {
		expect(stickyOutcome(holder("held"))).toEqual({});
		expect(stickyOutcome(holder("deleting"))).toEqual({});
	});

	it.each([
		["the catalogue's, on a host that may have it", { recorded, host: its }, { record: { state: "held" } }],
		["the catalogue's, on a host that may not", { recorded, host: others }, {}],
		["not the catalogue's", { recorded: undefined, host: undefined }, {}],
	] as const)("(%s) is held, or left", (_name, read, outcome) => {
		expect(once(stickyOutcome(undefined), read)).toEqual(outcome);
		expect(once(stickyOutcome(holder("fetching")), read)).toEqual(outcome);
	});
});

describe("a template's copy", () => {
	const copy = { objectId: "x", version: "1", mapDigest: DIGEST };
	const stamped = { ...copy, pool: "pool_b" };
	const held = { mapDigest: DIGEST, poolId: "pool_a" };
	const record = { state: "held", ...held };
	const inB = { ...record, poolId: "pool_b" };

	it.each([
		["new", copy, undefined, shared, record, record],
		["being fetched", copy, holder("fetching", held), shared, record, record],
		["being deleted", copy, holder("deleting", held), shared, record, record],
		["held as it is", copy, holder("held", held), shared, undefined, undefined],
		["held with other bytes", copy, holder("held", { ...held, mapDigest: OTHER_DIGEST }), shared, record, record],
		["held in another pool", stamped, holder("held", held), shared, inB, inB],
		["unstamped, its host moved", copy, undefined, moved, undefined, undefined],
		["stamped, its host moved", stamped, undefined, moved, inB, inB],
		["unstamped, its host in no pool", copy, undefined, { ...shared, poolId: undefined }, undefined, undefined],
		["unstamped, its host unknown", copy, undefined, undefined, undefined, undefined],
		["unstamped, its host revoked", copy, undefined, revoked, undefined, undefined],
		// Where the two differ: a stamp is enough for a root filesystem.
		["stamped, its host unknown", stamped, undefined, undefined, inB, undefined],
		["stamped, its host revoked", stamped, undefined, revoked, inB, undefined],
	] as const)("(%s) is recorded as it is now, or left", (_name, reported, had, host, rootfs, template) => {
		expect(rootfsOutcome(reported, had, host)).toEqual(rootfs === undefined ? {} : { record: rootfs });
		const outcome = templateOutcome(reported, had, host);
		if (template === undefined) expect(outcome).toEqual({});
		else expect(once(outcome, undefined)).toEqual({ record: template });
	});

	it("(a snapshot) goes only where its account's data may, unless the catalogue has no record of it", () => {
		for (const [host, entry, may] of [
			[its, { accountId: "acc_1" }, true],
			[others, { accountId: "acc_1" }, false],
			[others, undefined, true],
		] as const) {
			expect(once(templateOutcome(copy, undefined, host), entry)).toEqual(may ? { record } : {});
		}
	});

	it("(a snapshot) is recorded again where it was made on another CPU or runtime", () => {
		const cpu = { vendor: "AuthenticAMD", family: 25, model: 97, featuresHash: "sha256:01" };
		const made = { cpu, runtime: "ch-1" };
		const had = holder("held", { ...held, ...made });
		expect(templateOutcome({ ...copy, ...made }, had, shared)).toEqual({});
		for (const other of [{ cpu, runtime: "ch-2" }, { cpu: { ...cpu, model: 98 }, runtime: "ch-1" }, { cpu }]) {
			const outcome = templateOutcome({ ...copy, ...other }, had, shared);
			expect(once(outcome, undefined)).toEqual({ record: { ...record, ...other } });
		}
		// An empty runtime is none.
		expect(templateOutcome({ ...copy, runtime: "" }, holder("held", held), shared)).toEqual({});
	});
});

describe("a saved snapshot's version", () => {
	const disk = { objectId: "hs_1", version: "disk", mapDigest: DIGEST };
	const found = { record: { accountId: "acc_1" }, ref: "host_b/hs_1" };
	const record = { state: "held", mapDigest: DIGEST, ref: found.ref };

	it.each([
		["held as it is", holder("held", { mapDigest: DIGEST }), shared],
		["on a host unknown", undefined, undefined],
		["on a host revoked", undefined, revoked],
	] as const)("(%s) is left, nothing read", (_name, had, host) => {
		expect(snapshotOutcome(disk, had, host, AT)).toEqual({});
	});

	it.each([
		["its disk", "disk", undefined, its, { record, nowHeld: found.ref }],
		["its disk, being fetched", "disk", holder("fetching"), its, { record, nowHeld: found.ref }],
		["its disk, being deleted", "disk", holder("deleting"), its, { record, nowHeld: found.ref }],
		["its disk, held with other bytes", "disk", holder("held", { mapDigest: OTHER_DIGEST }), its, { record }],
		["its memory", "memory", undefined, its, { record }],
		["its disk, on another account's host", "disk", undefined, others, {}],
	] as const)("(%s) is held with its record's ref, or left", (_name, version, had, host, outcome) => {
		expect(once(snapshotOutcome({ ...disk, version }, had, host, AT), found)).toEqual(outcome);
	});

	const due = AT - SNAPSHOT_ORPHAN_GRACE_MS;
	const marked = { record: { state: "deleting" }, unsettled: true };
	const deleted = { ...marked, deleted: true };
	const again = AT - COPY_DELETE_AGAIN_MS;
	const owed = (ref: string) => ({ ...deleted, record: { state: "deleting", ref } });
	const left = { unsettled: true };
	it.each([
		["nothing", undefined, marked, owed("hs_1")],
		["a fetch", holder("fetching", { since: due, ref: "host_b/hs_1" }), marked, owed("host_b/hs_1")],
		["other bytes", holder("held", { since: due, mapDigest: OTHER_DIGEST }), marked, owed("hs_1")],
		["being deleted, lately", holder("deleting", { since: AT - COPY_DELETE_AGAIN_MS + 1 }), left, left],
		["being deleted, nearly a grace ago", holder("deleting", { since: due + 1 }), left, owed("hs_1")],
		["being deleted, a grace ago", holder("deleting", { since: due }), deleted, owed("hs_1")],
		["owed its deletion, told lately", holder("deleting", { since: again + 1, ref: "hs_1" }), left, left],
		["owed its deletion", holder("deleting", { since: again, ref: "hs_1" }), owed("hs_1"), owed("hs_1")],
	] as const)("with no record at all, its holder %s, is marked, deleted or left", (_name, had, saved, copy) => {
		expect(once(snapshotOutcome(disk, had, shared, AT), "no record")).toEqual(saved);
		expect(once(snapshotOutcome({ ...disk, copy: true }, had, shared, AT), "no record")).toEqual(copy);
		// With a record of another kind or state, never deleted here, and looked at again.
		expect(once(snapshotOutcome({ ...disk, copy: true }, had, shared, AT), "another record")).toEqual(left);
	});
});

describe("a holder whose version its host no longer reports", () => {
	it.each([
		["held", AT - 100, "let go"],
		["held", AT - 99, { dueAt: AT + 1 }],
		["deleting", AT - 100, "let go"],
		["deleting", AT, { dueAt: AT + 100 }],
		["fetching", 1, "left"],
	] as const)("(%s since %i) is let go once the report can tell", (state, since, outcome) => {
		expect(unreportedOutcome({ state, since }, AT, 100)).toEqual(outcome);
	});
});

describe("the copies a report says its host holds", () => {
	it("are each taken once, as last said, where they are shaped as their kind", () => {
		expect([...stickyCopies([{ diskId: "sdk_1", versions: [{ version: "v1" }, { version: "v1" }] }])]).toEqual([
			["sdk_1/v1", { objectId: "sdk_1", version: "v1" }],
		]);
		const key = "a".repeat(64);
		const versions = [
			{ version: "1", mapDigest: OTHER_DIGEST },
			{ version: "1", mapDigest: DIGEST },
			{ version: "1", mapDigest: "sha256:1" },
			{ version: "2", mapDigest: DIGEST },
		];
		const report = [
			{ objectId: key, versions },
			{ objectId: `tsn_${"b".repeat(24)}`, versions },
			{ objectId: "hs/1", versions: [{ version: "disk", mapDigest: DIGEST }] },
			{ objectId: "hs_1", versions: [{ version: "memory", mapDigest: DIGEST }] },
		];
		const taken = (kind: Parameters<typeof objectCopies>[0]) => [...objectCopies(kind, report).values()];
		expect(taken("rootfs")).toEqual([{ objectId: key, version: "1", mapDigest: DIGEST }]);
		expect(taken("template")).toMatchObject([{ objectId: `tsn_${"b".repeat(24)}`, mapDigest: DIGEST }]);
		expect(taken("snapshot")).toMatchObject([{ objectId: "hs_1", version: "memory" }]);
	});
});
