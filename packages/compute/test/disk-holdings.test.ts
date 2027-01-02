// What a host's report makes of the catalogue's record of its copies, kind by kind: what is recorded, let go, deleted
// from the host, and when the same report is looked at again. A copy recorded wrongly is one of somebody's disks lost.
import { describe, expect, it } from "vitest";
import { createDiskFetches } from "../src/disks/disk-fetches.ts";
import { createDiskHoldings, HOLDINGS_RECONCILE_MS } from "../src/disks/disk-holdings.ts";
import { createDiskSnapshotRecords } from "../src/disks/disk-snapshot-records.ts";
import type { DiskKind } from "../src/disks/grants.ts";
import { COPY_DELETE_AGAIN_MS, SNAPSHOT_ORPHAN_GRACE_MS } from "../src/disks/holdings-outcomes.ts";
import type { HoldingsReport } from "../src/disks/holdings-report.ts";
import {
	createMemoryStore,
	diskHolderId,
	type StoredDiskHolder,
	type StoredHost,
	type StoredSnapshot,
	type StoredStickyDiskVersion,
	type StoredTemplateSnapshot,
} from "../src/store.ts";
import { openAccounts } from "./accounts-fixture.ts";

const HOST = "host_a";
const AT = 1_800_000_000_000;
const GRACE = 120_000;
const DIGEST = `sha256:${"1".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"2".repeat(64)}`;
const KEY = "a".repeat(64);
const TEMPLATE = `tsn_${"b".repeat(24)}`;
const CPU = { vendor: "AuthenticAMD", family: 25, model: 97, featuresHash: "sha256:01" };

/** Each kind's one object here, and the version of it the host reports. */
const OBJECTS = {
	sticky: ["sdk_1", "sdv_1"],
	rootfs: [KEY, "1"],
	template: [TEMPLATE, "1"],
	snapshot: ["hs_1", "disk"],
} as const;
type Kind = keyof typeof OBJECTS;
const KINDS = Object.keys(OBJECTS) as Kind[];

type Version = { version?: string; mapDigest?: string; pool?: string; runtime?: string; cpu?: typeof CPU; copy?: true };

/** A report of a kind's object, held as `versions` say; of none, that the host holds nothing of the kind. */
function reporting(kind: Kind, versions: readonly Version[], objectId: string = OBJECTS[kind][0]): HoldingsReport {
	const held = versions.map((version) => ({ version: OBJECTS[kind][1], mapDigest: DIGEST, ...version }));
	if (kind === "sticky") return { stickyDisks: held.length === 0 ? [] : [{ diskId: objectId, versions: held }] };
	return { objects: { [kind]: held.length === 0 ? [] : [{ objectId, versions: held }] } };
}

/** The holder a report of a kind's object leaves, as recorded at `since`, or as `more` says. */
function holder(kind: Kind, since: number, more: Partial<StoredDiskHolder> = {}): StoredDiskHolder {
	const [objectId, version] = OBJECTS[kind];
	const facts = {
		sticky: {},
		rootfs: { mapDigest: DIGEST, poolId: "pool_a" },
		template: { mapDigest: DIGEST, poolId: "pool_a" },
		snapshot: { mapDigest: DIGEST, ref: `${HOST}/hs_1` },
	}[kind];
	const its = { kind, objectId, version, hostId: HOST, state: "held", since, ...facts, ...more } as const;
	return { ...its, id: diskHolderId(kind, its.objectId, its.version, its.hostId) };
}
const bare = (kind: Kind, since: number, more: Partial<StoredDiskHolder>): StoredDiskHolder => {
	const { mapDigest: _digest, poolId: _pool, ref: _ref, ...rest } = holder(kind, since, more);
	return rest;
};

interface World {
	readonly holders?: readonly StoredDiskHolder[];
	/** The host reporting; null where the compute plane doesn't know it. */
	readonly host?: Partial<StoredHost> | null;
	readonly version?: Partial<StoredStickyDiskVersion> | null;
	readonly template?: Partial<StoredTemplateSnapshot> | null;
	readonly snapshot?: Partial<StoredSnapshot> | null;
	readonly stickyDisks?: boolean;
	readonly templates?: boolean;
	readonly deleteFails?: boolean;
}

/** A host's copies and the catalogue's records of them, and what each report of it did. */
async function world({ holders = [], host, version, template, snapshot, ...options }: World = {}) {
	const { stickyDisks = true, templates = true } = options;
	const store = await openAccounts(createMemoryStore(), "acc_1");
	if (version !== null) {
		const [diskId, id] = OBJECTS.sticky;
		await store.stickyDiskVersions.put({ id, diskId, accountId: "acc_1", ...version } as StoredStickyDiskVersion);
	}
	if (template !== null) {
		await store.templateSnapshots.put({ id: TEMPLATE, accountId: "acc_1", ...template } as StoredTemplateSnapshot);
	}
	if (snapshot !== null) {
		const saved = { id: "snap_1", kind: "saved", state: "ready", accountId: "acc_1", ref: `${HOST}/hs_1` };
		await store.snapshots.put({ ...saved, ...snapshot } as StoredSnapshot);
	}
	for (const each of holders) await store.diskHolders.put(each);

	const calls: string[] = [];
	const said = <Args extends unknown[], Result>(name: string, call: (...args: Args) => Promise<Result>) => {
		return (...args: Args) => {
			calls.push(name);
			return call(...args);
		};
	};
	const written: Parameters<typeof store.diskHolderWrites.reconcile>[2][] = [];
	const seen = {
		diskHolders: {
			...store.diskHolders,
			list: said("holders", store.diskHolders.list),
		},
		diskHolderWrites: {
			claim: said("claim", store.diskHolderWrites.claim),
			reconcile: said("write", async (hostId: string, at: number, changes: (typeof written)[number]) => {
				written.push(structuredClone(changes));
				await store.diskHolderWrites.reconcile(hostId, at, changes);
			}),
		},
		stickyDiskVersions: { ...store.stickyDiskVersions, get: said("version", store.stickyDiskVersions.get) },
		templateSnapshots: { ...store.templateSnapshots, get: said("template", store.templateSnapshots.get) },
		snapshots: { ...store.snapshots, list: said("snapshots", store.snapshots.list) },
	};
	const snapshots = stickyDisks || templates;
	const synced = (kind: string): kind is DiskKind =>
		kind === "sticky" ? stickyDisks : kind === "snapshot" ? snapshots : templates;
	const snapshotRecords = createDiskSnapshotRecords({ store: seen });
	const { savedSnapshot } = snapshotRecords;
	const { fetching } = createDiskFetches({ store: seen, reportGraceMs: GRACE, synced, savedSnapshot });
	const deleted: string[] = [];
	const { recordHoldings, forgetHost } = createDiskHoldings({
		store: seen,
		stickyDisks,
		templates,
		snapshots,
		synced,
		snapshotRecords,
		fetching,
		reportGraceMs: GRACE,
		hosts: said("hosts", async () =>
			host === null ? [] : [{ id: HOST, state: "online", poolId: "pool_a", ...host } as StoredHost],
		),
		deleteSnapshotCopy: said("delete", async (hostId, objectId) => {
			deleted.push(`${hostId}/${objectId}`);
			if (options.deleteFails) throw new Error("the host is away");
		}),
	});

	/** What a report did: written (nothing: `undefined`), asked of the host, told, and every call it made, in order. */
	const report = async (at: number, said: HoldingsReport) => {
		calls.length = 0;
		deleted.length = 0;
		written.length = 0;
		const nowHeld: string[] = [];
		const changed = await recordHoldings(HOST, at, said, (ref) => nowHeld.push(ref));
		expect(written).toHaveLength(changed ? 1 : 0);
		return { wrote: written[0], deleted: [...deleted], nowHeld, calls: [...calls] };
	};
	/** The soonest after `at`, up to `HOLDINGS_RECONCILE_MS`, the same report would be looked at again. */
	const lookedAtAgain = async (at: number, said: HoldingsReport, due: number) => {
		if (due > at + 1) expect((await report(due - 1, said)).calls).toEqual([]);
		expect((await report(due, said)).calls[0]).toBe("claim");
	};
	return { store, report, lookedAtAgain, forgetHost };
}

describe.each(KINDS)("a %s a host reports holding", (kind) => {
	const report = reporting(kind, [{}]);
	const old = AT - GRACE;
	const nowHeld = kind === "snapshot" ? [`${HOST}/hs_1`] : [];

	it("is recorded, then left as it is", async () => {
		const host = await world();
		const first = await host.report(AT, report);
		expect(first).toMatchObject({ wrote: { hold: [holder(kind, AT)], release: [] }, deleted: [], nowHeld });
		expect(first.wrote?.hold).toEqual([holder(kind, AT)]);
		await host.lookedAtAgain(AT, report, AT + HOLDINGS_RECONCILE_MS);
		host.forgetHost(HOST);
		const later = AT + HOLDINGS_RECONCILE_MS + 1;
		expect(await host.report(later, report)).toMatchObject({ wrote: undefined, deleted: [], nowHeld: [] });
		expect(await host.store.diskHolders.list()).toEqual([holder(kind, AT)]);
	});

	it("takes the place of a fetch of it", async () => {
		const fetching = bare(kind, AT - 1, { state: "fetching" });
		const { wrote, nowHeld: told } = await (await world({ holders: [fetching] })).report(AT, report);
		expect(wrote).toEqual({ hold: [holder(kind, AT)], release: [fetching] });
		expect(told).toEqual(nowHeld);
	});

	it("takes the place of one being deleted, but for a sticky disk's, which stays", async () => {
		const deleting = bare(kind, old, { state: "deleting" });
		const { wrote } = await (await world({ holders: [deleting] })).report(AT, report);
		expect(wrote).toEqual(kind === "sticky" ? undefined : { hold: [holder(kind, AT)], release: [deleting] });
	});

	it("is recorded again with other bytes, but for a sticky disk's, whose version has its digest", async () => {
		const held = holder(kind, old);
		const again = reporting(kind, [{ mapDigest: OTHER_DIGEST }]);
		const did = await (await world({ holders: [held] })).report(AT, again);
		const hold = [holder(kind, AT, { mapDigest: OTHER_DIGEST })];
		expect(did.wrote).toEqual(kind === "sticky" ? undefined : { hold, release: [held] });
		// It held a copy already.
		expect(did.nowHeld).toEqual([]);
	});

	it("is taken as last said where it is said twice", async () => {
		const twice = reporting(kind, [{ mapDigest: OTHER_DIGEST }, {}]);
		const { wrote } = await (await world()).report(AT, twice);
		expect(wrote).toEqual({ hold: [holder(kind, AT)], release: [] });
	});

	it.each([
		["held", old, "let go"],
		["held", old + 1, "kept"],
		["deleting", old, "let go"],
		["deleting", old + 1, "kept"],
		["fetching", old, "fetching"],
	] as const)("not reported, its holder %s since %i, is %s", async (state, since, becomes) => {
		const its = state === "held" ? holder(kind, since) : bare(kind, since, { state });
		const host = await world({ holders: [its] });
		const none = reporting(kind, []);
		const did = await host.report(AT, none);
		expect(did.wrote).toEqual(becomes === "let go" ? { hold: [], release: [its] } : undefined);
		// Looked at again as soon as it is due to be let go, though the report says the same.
		await host.lookedAtAgain(AT, none, becomes === "kept" ? since + GRACE : AT + HOLDINGS_RECONCILE_MS);
		expect(await host.store.diskHolders.list()).toEqual(becomes === "fetching" ? [its] : []);
	});

	it("is left alone by a report that says nothing of its kind, or with its kind off", async () => {
		const holders = [holder(kind, old)];
		const other = kind === "rootfs" ? "template" : "rootfs";
		const on = await world({ holders });
		expect((await on.report(AT, reporting(other, []))).wrote).toBeUndefined();
		expect((await on.report(AT + 1, {})).calls).toEqual([]);
		// A saved snapshot's kind is off only with both of the others.
		const off = { stickyDisks: !["sticky", "snapshot"].includes(kind), templates: kind === "sticky" };
		const without = await world({ holders, ...off });
		expect((await without.report(AT, reporting(kind, []))).calls).toEqual([]);
		// A report's fetches are looked at whatever is on, those of kinds that are off left out.
		const fetches = await without.report(AT, { ...reporting(kind, []), fetches: [] });
		expect(fetches).toMatchObject({ wrote: undefined, calls: ["claim", "holders"] });
	});

	it.each([
		["the compute plane doesn't know", null, "refused"],
		["revoked", { state: "revoked" }, "refused"],
		["of its account", { accountId: "acc_1" }, "recorded"],
		["of another account", { accountId: "acc_2" }, "refused"],
	] as const)("on a host %s", async (_name, host, becomes) => {
		// A root filesystem is no account's, so any account's host may hold one.
		const recorded = becomes === "recorded" || (kind === "rootfs" && host !== null && "accountId" in host);
		const did = await (await world({ host })).report(AT, report);
		expect(did.wrote).toEqual(recorded ? { hold: [holder(kind, AT)], release: [] } : undefined);
		expect(did.deleted).toEqual([]);
		// Its holder from before stays, as it is reported.
		const before = bare(kind, old, { state: "fetching" });
		const kept = await (await world({ host, holders: [before] })).report(AT, report);
		expect(kept.wrote).toEqual(recorded ? { hold: [holder(kind, AT)], release: [before] } : undefined);
	});
});

describe("a report", () => {
	const all: HoldingsReport = {
		...reporting("sticky", [{}]),
		objects: Object.assign({}, ...KINDS.map((kind) => reporting(kind, [{}]).objects)),
	};

	it("is written at once, its kinds in order, reading no more than it must", async () => {
		const host = await world({ holders: [holder("rootfs", AT - GRACE, { objectId: "c".repeat(64) })] });
		const { wrote, calls } = await host.report(AT, all);
		expect(wrote?.hold.map((each) => each.kind)).toEqual(KINDS);
		expect(wrote?.release.map((each) => each.objectId)).toEqual(["c".repeat(64)]);
		const reads = ["version", "hosts", "template", "holders", "snapshots", "snapshots"];
		expect(calls).toEqual(["claim", "holders", ...reads, "write"]);
		// Again, nothing in it new: nothing but the host itself is read, for the kinds that go by its pool.
		const later = AT + HOLDINGS_RECONCILE_MS;
		expect((await host.report(later, all)).calls).toEqual(["claim", "holders", "hosts"]);
		expect((await host.report(later + HOLDINGS_RECONCILE_MS, reporting("sticky", [{}]))).calls).toEqual([
			"claim",
			"holders",
		]);
	});

	it("older than one already taken changes nothing, and isn't kept as the last", async () => {
		const host = await world();
		await host.store.diskHolderWrites.claim(HOST, AT + 1);
		expect(await host.report(AT, all)).toMatchObject({ wrote: undefined, calls: ["claim"] });
		expect((await host.report(AT + 2, all)).calls.at(-1)).toBe("write");
	});

	it("lets go of a fetch no longer reported once it is due, and keeps one the host now holds from being fetched", async () => {
		const fetching = bare("sticky", AT - 1, { state: "fetching" });
		const host = await world({ holders: [fetching] });
		const none = { ...reporting("sticky", []), fetches: [] };
		expect((await host.report(AT, none)).wrote).toBeUndefined();
		await host.lookedAtAgain(AT, none, AT - 1 + GRACE);
		expect(await host.store.diskHolders.list()).toEqual([]);

		const [objectId, version] = OBJECTS.sticky;
		const fetch = { kind: "sticky", objectId, version };
		const holding = await (await world()).report(AT, { ...reporting("sticky", [{}]), fetches: [fetch] });
		expect(holding.wrote?.hold).toEqual([holder("sticky", AT)]);
		// Let go and fetched again in one report.
		const held = holder("sticky", AT - GRACE);
		const again = await (await world({ holders: [held] })).report(AT, { stickyDisks: [], fetches: [fetch] });
		expect(again.wrote).toEqual({ hold: [bare("sticky", AT, { state: "fetching" })], release: [held] });
	});
});

describe("a sticky disk's version", () => {
	it.each([
		["the catalogue has no record of", null],
		["the catalogue has as another disk's", { diskId: "sdk_2" }],
	])("%s isn't recorded, nor its host read for it", async (_name, version) => {
		const host = await world({ version });
		const did = await host.report(AT, reporting("sticky", [{}]));
		expect(did).toMatchObject({ wrote: undefined, calls: ["claim", "holders", "version"] });
		// Unlike a saved snapshot's, looked at no sooner than any other report.
		await host.lookedAtAgain(AT, reporting("sticky", [{}]), AT + HOLDINGS_RECONCILE_MS);
	});
});

describe.each(["rootfs", "template"] as const)("the pool of a %s", (kind) => {
	it.each([
		["its stamp", { pool: "pool_b" }, {}, "pool_b"],
		["its stamp, on a host that has moved", { pool: "pool_b" }, { poolSince: 1 }, "pool_b"],
		["its host's, unstamped", {}, {}, "pool_a"],
		["none, unstamped on a host that has moved", {}, { poolSince: 1 }, undefined],
		["none, unstamped on a host in none", {}, { poolId: undefined }, undefined],
	] as const)("is %s", async (_name, version, host, poolId) => {
		const did = await (await world({ host })).report(AT, reporting(kind, [version]));
		expect(did.wrote?.hold).toEqual(poolId === undefined ? undefined : [holder(kind, AT, { poolId })]);
	});

	it("is recorded again where it is another, and its holder kept where it is none", async () => {
		const held = holder(kind, AT - GRACE);
		const moved = await (await world({ holders: [held] })).report(AT, reporting(kind, [{ pool: "pool_b" }]));
		expect(moved.wrote).toEqual({ hold: [holder(kind, AT, { poolId: "pool_b" })], release: [held] });
		const none = await (await world({ holders: [held], host: { poolSince: 1 } })).report(AT, reporting(kind, [{}]));
		expect(none.wrote).toBeUndefined();
	});

	it.each([[null], [{ state: "revoked" }]] as const)("stamped, on a host that is %o", async (host) => {
		const did = await (await world({ host })).report(AT, reporting(kind, [{ pool: "pool_b" }]));
		// A root filesystem with a stamp is recorded whatever its host is: a template snapshot isn't.
		expect(did.wrote?.hold).toEqual(kind === "rootfs" ? [holder(kind, AT, { poolId: "pool_b" })] : undefined);
	});
});

describe("what isn't shaped as its kind", () => {
	it.each([
		["rootfs", "a key", KEY.slice(1), {}],
		["rootfs", "a version", KEY, { version: "2" }],
		["rootfs", "a digest", KEY, { mapDigest: "sha256:1" }],
		["template", "an ID", "tsn_1", {}],
		["template", "a version", TEMPLATE, { version: "2" }],
		["template", "a digest", TEMPLATE, { mapDigest: "" }],
		["snapshot", "an ID", "hs/1", {}],
		["snapshot", "a version", "hs_1", { version: "sticky100" }],
		["snapshot", "a digest", "hs_1", { mapDigest: "" }],
	] as const)("isn't held (a %s, by %s)", async (kind, _what, objectId, version) => {
		const its = holder(kind, AT - GRACE, { objectId, ...("version" in version ? version : {}) });
		const did = await (await world({ holders: [its] })).report(AT, reporting(kind, [version], objectId));
		expect(did).toMatchObject({ wrote: { hold: [], release: [its] }, deleted: [], nowHeld: [] });
		expect(did.calls).toEqual(["claim", "holders", "write"]);
	});
});

describe("a template snapshot", () => {
	it("is recorded with what it was made on, and again where that is another", async () => {
		const made = { cpu: CPU, runtime: "ch-1" };
		const host = await world();
		await host.report(AT, reporting("template", [made]));
		expect(await host.store.diskHolders.list()).toEqual([holder("template", AT, made)]);
		let at = AT;
		for (const [version, more] of [
			[
				{ cpu: CPU, runtime: "ch-2" },
				{ cpu: CPU, runtime: "ch-2" },
			],
			[
				{ cpu: { ...CPU, model: 98 }, runtime: "ch-2" },
				{ cpu: { ...CPU, model: 98 }, runtime: "ch-2" },
			],
			[{ runtime: "" }, {}],
		] as const) {
			at += 1;
			expect((await host.report(at, reporting("template", [version]))).wrote?.hold).toEqual([
				holder("template", at, more),
			]);
			host.forgetHost(HOST);
			expect((await host.report(at + 0.5, reporting("template", [version]))).wrote).toBeUndefined();
		}
	});

	it("the catalogue has no record of is recorded, on any host, for its bytes to be deleted", async () => {
		for (const accountId of [undefined, "acc_2"]) {
			const did = await (await world({ template: null, host: { accountId } })).report(AT, reporting("template", [{}]));
			expect(did).toMatchObject({ wrote: { hold: [holder("template", AT)] }, deleted: [] });
		}
	});
});

describe("a saved snapshot", () => {
	const disk = reporting("snapshot", [{}]);

	it.each([
		["its ID alone", "hs_1", []],
		["its holder's ref", "host_b/hs_1", [holder("snapshot", 1, { state: "fetching", ref: "host_b/hs_1" })]],
		["another holder's host", "host_b/hs_1", [holder("snapshot", 1, { hostId: "host_b", ref: undefined })]],
	] as const)("is found by %s", async (_name, ref, holders) => {
		const did = await (await world({ snapshot: { ref }, holders })).report(AT, disk);
		expect(did.wrote?.hold).toEqual([holder("snapshot", AT, { ref })]);
		expect(did.nowHeld).toEqual([ref]);
	});

	it("is told of once its disk is held, not another of its versions, and its record read once for them all", async () => {
		const versions = ["memory", "bundle0", "sticky1"].map((version) => ({ version }));
		const some = await (await world()).report(AT, reporting("snapshot", versions));
		expect(some).toMatchObject({ nowHeld: [], wrote: { hold: versions } });
		expect(some.calls).toEqual(["claim", "holders", "hosts", "holders", "snapshots", "snapshots", "write"]);
		const every = await (await world()).report(AT, reporting("snapshot", [...versions, {}]));
		expect(every.nowHeld).toEqual([`${HOST}/hs_1`]);
	});

	it.each([
		["being deleted", { state: "deleting" }],
		["an automatic one", { kind: "auto" }],
	] as const)(
		"whose record is %s is neither recorded nor deleted, and is looked at in the next report",
		async (_name, snapshot) => {
			for (const copy of [{}, { copy: true }] as const) {
				const host = await world({ snapshot: snapshot as Partial<StoredSnapshot> });
				const report = reporting("snapshot", [copy]);
				expect(await host.report(AT, report)).toMatchObject({ wrote: undefined, deleted: [], nowHeld: [] });
				await host.lookedAtAgain(AT, report, AT + 1);
			}
		},
	);

	describe("the catalogue has no record of", () => {
		const marked = (since: number) => bare("snapshot", since, { state: "deleting" });
		const owed = (since: number) => ({ ...marked(since), ref: "hs_1" });
		const again = AT - COPY_DELETE_AGAIN_MS;
		const due = AT - SNAPSHOT_ORPHAN_GRACE_MS;
		it.each([
			["a copy", { copy: true }, [], "deleted"],
			["one the host saved", {}, [], "marked"],
			[
				"a copy it was fetching",
				{ copy: true },
				[holder("snapshot", AT - 1, { state: "fetching", ref: "hs_1" })],
				"deleted",
			],
			["one it held", {}, [holder("snapshot", due, { mapDigest: OTHER_DIGEST })], "marked"],
			["one marked too lately", {}, [marked(due + 1)], "left"],
			["a copy told to go too lately", { copy: true }, [owed(again + 1)], "left"],
			["one marked long enough", {}, [marked(due)], "deleted"],
			["a copy told to go long enough", { copy: true }, [owed(again)], "deleted"],
		] as const)("(%s) is deleted, marked for it, or left", async (_name, version, holders, becomes) => {
			const report = reporting("snapshot", [version]);
			const host = await world({ snapshot: null, holders });
			const did = await host.report(AT, report);
			const held = "copy" in version ? owed(AT) : marked(AT);
			expect(did.wrote).toEqual(becomes === "left" ? undefined : { hold: [held], release: holders });
			expect(did.deleted).toEqual(becomes === "deleted" ? [`${HOST}/hs_1`] : []);
			expect(did.nowHeld).toEqual([]);
			await host.lookedAtAgain(AT, report, AT + 1);
		});

		it("is left while it is held with the bytes it was recorded with", async () => {
			const did = await (await world({ snapshot: null, holders: [holder("snapshot", 1)] })).report(AT, disk);
			expect(did).toMatchObject({ wrote: undefined, deleted: [], calls: ["claim", "holders", "hosts"] });
		});

		it("is deleted once however many of its versions are reported, after the write, though its host fails", async () => {
			const versions = [{ copy: true }, { version: "memory", copy: true }] as const;
			const host = await world({ snapshot: null, deleteFails: true });
			const did = await host.report(AT, reporting("snapshot", versions));
			expect(did.wrote?.hold.map((each) => [each.version, each.state])).toEqual([
				["disk", "deleting"],
				["memory", "deleting"],
			]);
			expect(did.deleted).toEqual([`${HOST}/hs_1`]);
			expect(did.calls.slice(-2)).toEqual(["write", "delete"]);
		});

		it("is recorded held once its record is there", async () => {
			const host = await world({ holders: [marked(AT - 1)] });
			const did = await host.report(AT, disk);
			expect(did.wrote).toEqual({ hold: [holder("snapshot", AT)], release: [marked(AT - 1)] });
			expect(did).toMatchObject({ deleted: [], nowHeld: [`${HOST}/hs_1`] });
		});
	});
});

describe("multi-copy reports", () => {
	it("batches sticky, template and snapshot holder reads and bounds snapshot lookup concurrency", async () => {
		const store = await openAccounts(createMemoryStore(), "acc_1");
		const stickies: { diskId: string; versions: { version: string }[] }[] = [];
		const templates: { objectId: string; versions: { version: string; mapDigest: string }[] }[] = [];
		const snapshots: { objectId: string; versions: { version: string; mapDigest: string }[] }[] = [];
		for (let i = 0; i < 15; i += 1) {
			const version = `sdv_${i}`;
			const diskId = `sdk_${i}`;
			await store.stickyDiskVersions.put({ id: version, diskId, accountId: "acc_1" } as StoredStickyDiskVersion);
			stickies.push({ diskId, versions: [{ version }] });

			const templateId = `tsn_${String(i).padStart(24, "0")}`;
			await store.templateSnapshots.put({ id: templateId, accountId: "acc_1" } as StoredTemplateSnapshot);
			templates.push({ objectId: templateId, versions: [{ version: "1", mapDigest: DIGEST }] });
		}
		for (let i = 0; i < 12; i += 1) {
			const snapId = `hs_${i}`;
			await store.snapshots.put({
				id: `snap_${i}`,
				kind: "saved",
				state: "ready",
				accountId: "acc_1",
				ref: `${HOST}/${snapId}`,
			} as StoredSnapshot);
			snapshots.push({ objectId: snapId, versions: [{ version: "disk", mapDigest: DIGEST }] });
		}
		let stickyListCalls = 0;
		let stickyGetCalls = 0;
		let templateListCalls = 0;
		let templateGetCalls = 0;
		let holderListCalls = 0;
		let snapshotInFlight = 0;
		let snapshotMaxInFlight = 0;
		const wrapped = {
			diskHolders: {
				...store.diskHolders,
				list: async (...args: Parameters<typeof store.diskHolders.list>) => {
					holderListCalls += 1;
					return store.diskHolders.list(...args);
				},
			},
			diskHolderWrites: store.diskHolderWrites,
			stickyDiskVersions: {
				...store.stickyDiskVersions,
				get: async (...args: Parameters<typeof store.stickyDiskVersions.get>) => {
					stickyGetCalls += 1;
					return store.stickyDiskVersions.get(...args);
				},
				list: async (...args: Parameters<typeof store.stickyDiskVersions.list>) => {
					stickyListCalls += 1;
					return store.stickyDiskVersions.list(...args);
				},
			},
			templateSnapshots: {
				...store.templateSnapshots,
				get: async (...args: Parameters<typeof store.templateSnapshots.get>) => {
					templateGetCalls += 1;
					return store.templateSnapshots.get(...args);
				},
				list: async (...args: Parameters<typeof store.templateSnapshots.list>) => {
					templateListCalls += 1;
					return store.templateSnapshots.list(...args);
				},
			},
			snapshots: {
				...store.snapshots,
				list: async (...args: Parameters<typeof store.snapshots.list>) => {
					snapshotInFlight += 1;
					snapshotMaxInFlight = Math.max(snapshotMaxInFlight, snapshotInFlight);
					await new Promise((resolve) => setTimeout(resolve, 10));
					snapshotInFlight -= 1;
					return store.snapshots.list(...args);
				},
			},
		};
		const synced = (_kind: string): _kind is DiskKind => true;
		const snapshotRecords = createDiskSnapshotRecords({ store: wrapped });
		const { fetching } = createDiskFetches({
			store: wrapped,
			reportGraceMs: GRACE,
			synced,
			savedSnapshot: snapshotRecords.savedSnapshot,
		});
		const { recordHoldings } = createDiskHoldings({
			store: wrapped,
			stickyDisks: true,
			templates: true,
			snapshots: true,
			synced,
			snapshotRecords,
			fetching,
			reportGraceMs: GRACE,
			hosts: async () => [{ id: HOST, state: "online", poolId: "pool_a" } as StoredHost],
		});
		const nowHeld: string[] = [];
		const changed = await recordHoldings(
			HOST,
			AT,
			{ stickyDisks: stickies, objects: { template: templates, snapshot: snapshots } },
			(ref) => nowHeld.push(ref),
		);
		expect(changed).toBe(true);
		expect(stickyGetCalls).toBe(0);
		expect(stickyListCalls).toBe(1);
		expect(templateGetCalls).toBe(0);
		expect(templateListCalls).toBe(1);
		// One list for the host's current holders + one batched list for all 12 snapshots' holders.
		expect(holderListCalls).toBe(2);
		expect(snapshotMaxInFlight).toBeGreaterThan(1);
		expect(snapshotMaxInFlight).toBeLessThanOrEqual(8);
		expect(nowHeld).toHaveLength(12);
		expect(await store.diskHolders.list({ hostId: HOST })).toHaveLength(15 + 15 + 12);
	});
});
