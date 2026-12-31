// What an isolate's upgrade comes to before anything is stored or sent: what is refused, in what order, the machine it
// becomes and where. The hosts are read and chosen by the real registry; its snapshot is given to it.
import { KantelError, placementReasonOf } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth.ts";
import type { BackendHost, SandboxBackend } from "../src/backend.ts";
import { createHostRegistry } from "../src/host-registry.ts";
import { createPoolRecords } from "../src/pools.ts";
import { createMemoryStore, type StoredSandbox, type StoredSnapshot } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { createUpgradePlans, type UpgradeBody, upgradingRecord } from "../src/upgrade-plan.ts";
import { notFound } from "../src/util.ts";

const TOM: Principal = {
	kind: "person",
	userId: "usr_tom",
	name: "Tom",
	superAdmin: false,
	personalAccountId: "acc_tom",
};
const ISOLATE = {
	id: "sbx_1",
	accountId: "acc_tom",
	type: "isolate",
	state: "running",
	lifecycle: 2,
	hostLabels: {},
	runs: [],
} as unknown as StoredSandbox;
const LARGE = { vcpus: 4, memoryMb: 8192, diskGb: 40 };
const snapshot = (id: string, fields: Partial<StoredSnapshot> = {}) =>
	({
		id,
		sandboxType: "microvm",
		ref: `host_full/${id}`,
		size: "large",
		resources: LARGE,
		...fields,
	}) as StoredSnapshot;
const SNAPSHOTS = [
	snapshot("disk"),
	snapshot("memory", { memory: true }),
	snapshot("roomy", { minMemoryMb: 16_384 }),
	snapshot("odd", { size: "huge" as StoredSnapshot["size"] }),
	snapshot("isolates", { sandboxType: "isolate" }),
	snapshot("copied", { ref: "copied", hostId: "host_full" }),
	snapshot("away", { ref: "host_away/away" }),
];

async function plans(
	hosts: readonly Partial<BackendHost>[] = [{ id: "host_full" }, { id: "host_isolates", tiers: ["isolate"] }],
	isolate: Partial<StoredSandbox> = {},
	upgrades = true,
) {
	const store = createMemoryStore();
	const stub = createStubBackend();
	const base = await stub.capabilities();
	const [its] = base.hosts;
	if (its === undefined) throw new Error("the stub has no host");
	const all = hosts.map((host) => ({ ...its, name: host.id ?? its.id, ...host }));
	const types = [...new Set(all.flatMap((host) => host.tiers))];
	const { upgrade: _upgrade, ...rest } = stub;
	const upgrade: NonNullable<SandboxBackend["upgrade"]> = async () => {
		throw new Error("a plan sends nothing");
	};
	const backend = {
		...rest,
		...(upgrades ? { upgrade } : {}),
		capabilities: async () => ({ ...base, types, hosts: all }),
	};
	const now = () => 1;
	const read: string[] = [];
	const { planUpgrade } = createUpgradePlans({
		backend,
		hosts: createHostRegistry({
			store,
			backend,
			now,
			work: { keepGoing: () => {} },
			pools: createPoolRecords({ store, now }),
			templates: { markDirty: () => {} },
		}),
		snapshots: {
			snapshotFrom: async (_principal, _account, from) => {
				const found = SNAPSHOTS.find((each) => each.id === from);
				if (found === undefined) throw notFound("snapshot");
				return found;
			},
			requireMicrovmSnapshot: (each) => {
				if (each.sandboxType === "isolate") throw new KantelError("invalid", "It is of an isolate");
			},
			poolOfSnapshot: async () => undefined,
		},
		snapshotBytes: { holdsMemory: async (each) => each.memory === true },
		boots: {
			latestRef: async () => {
				read.push("latest");
				return "ref_latest";
			},
		},
	});
	const plan = async (body: UpgradeBody = {}) => {
		const planned = await planUpgrade(TOM, { ...ISOLATE, ...isolate }, body);
		// Nothing is stored but the hosts' own records.
		expect(await store.sandboxes.list()).toEqual([]);
		return planned;
	};
	return { plan, read };
}

/** What a plan was refused with: its code, its placement reason where it has one, and its words. */
async function refusal(planning: Promise<unknown>): Promise<string> {
	try {
		await planning;
	} catch (error) {
		if (!(error instanceof KantelError)) throw error;
		return [error.code, placementReasonOf(error), error.message].filter((part) => part !== undefined).join(": ");
	}
	return "planned";
}

describe("an upgrade's plan", () => {
	const refused: readonly [what: string, body: UpgradeBody, as: RegExp][] = [
		["a snapshot there isn't", { from: "gone" }, /^not_found/],
		["an isolate's snapshot", { from: "isolates" }, /^invalid: It is of an isolate/],
		["a size and a shape", { size: "large", resources: { vcpus: 2 } }, /^invalid: Give resources or a size, not both$/],
		["a snapshot's disk changed", { from: "disk", resources: { diskGb: 80 } }, /^invalid: .*leave out diskGb$/],
		["a size no host names", { size: "huge" as "large" }, /^not_supported: no_host_offers_size: This deployment/],
		["resources of nothing", { resources: {} }, /^invalid: resources need memoryMb/],
		["a disk of no whole GB", { resources: { diskGb: 1.5 } }, /^invalid: A microVM's disk is/],
		["a disk no host gives", { resources: { diskGb: 2000 } }, /^not_supported: no_host_offers_size: .*2000 GB disk/],
		["a shape no host makes", { resources: { vcpus: 32, memoryMb: 262_144, diskGb: 2000 } }, /^not_supported/],
		[
			"a snapshot's memory as another machine",
			{ from: "memory", size: "small" },
			/^invalid: .*holds its sandbox's memory/,
		],
		["less memory than its snapshot needs", { from: "roomy" }, /^invalid: .*needs at least 16 GB/],
		[
			"a snapshot on a host it can't use",
			{ from: "away" },
			/^unavailable: host_unavailable: The snapshot is on a host .*\(not one you can name\)/,
		],
	];
	it.each(refused)("refuses %s", async (_what, body, as) => {
		expect(await refusal((await plans()).plan(body))).toMatch(as);
	});

	it("refuses an isolate neither running nor stopped, and a deployment that can't, before anything else", async () => {
		const wrong = { from: "gone" };
		for (const state of ["starting", "stopping", "error"] as const) {
			expect(await refusal((await plans(undefined, { state }, false)).plan(wrong))).toMatch(
				new RegExp(`^conflict: The sandbox is ${state}`),
			);
		}
		expect(await refusal((await plans(undefined, {}, false)).plan(wrong))).toMatch(/^not_supported: .*don't upgrade/);
	});

	it("refuses where no host runs microVMs, or none has its labels", async () => {
		const isolates = await plans([{ id: "host_isolates", tiers: ["isolate"] }]);
		// Before a size no host names.
		expect(await refusal(isolates.plan({ size: "huge" as "large" }))).toBe(
			"unavailable: no_host_for_type: No host runs microvm sandboxes",
		);
		const elsewhere = await plans(undefined, { hostLabels: { site: "moon" } });
		expect(await refusal(elsewhere.plan())).toMatch(/^unavailable: no_host_with_labels/);
	});

	it.each([
		["nothing", {}, { size: "default" }],
		["a size", { size: "large" }, { size: "large" }],
		["a shape", { resources: { vcpus: 3, memoryMb: 6144 } }, { shape: { vcpus: 3, memoryMb: 6144 } }],
		["a size's shape", { resources: LARGE }, { size: "large", shape: LARGE }],
		[
			"a disk alone",
			{ resources: { diskGb: 60 } },
			{ size: "default", shape: { vcpus: 2, memoryMb: 4096, diskGb: 60 } },
		],
		[
			"a size and its disk",
			{ size: "large", resources: { diskGb: 60 } },
			{ size: "large", shape: { ...LARGE, diskGb: 60 } },
		],
		["a snapshot", { from: "disk" }, { size: "large", shape: LARGE }],
		["a snapshot's memory, as its own size", { from: "memory", size: "large" }, { size: "large", shape: LARGE }],
		["a snapshot's own size, which no host names", { from: "odd", size: "huge" }, { size: "huge", shape: LARGE }],
	] as const)("makes the machine asked for by %s", async (_what, body, machine) => {
		const planned = await (await plans()).plan(body as UpgradeBody);
		expect(planned.machine).toEqual(machine);
		expect(planned).toMatchObject({ eligibleHosts: ["host_full"], image: "ubuntu-26.04" });
	});

	it("names its snapshot on the host that holds it, and the image asked for", async () => {
		const { plan } = await plans();
		expect(await plan({ from: "disk", image: "debian" })).toMatchObject({
			from: { id: "disk" },
			intoSnapshot: "host_full/disk",
			image: "debian",
		});
		expect((await plan({ from: "copied" })).intoSnapshot).toBe("host_full/copied");
		expect(await plan()).toMatchObject({ from: undefined, intoSnapshot: undefined });
	});

	it("reads a stopped isolate's last snapshot for its files, and none of a running one's", async () => {
		const running = await plans();
		expect((await running.plan()).fromSnapshot).toBeUndefined();
		expect(running.read).toEqual([]);
		expect((await (await plans(undefined, { state: "stopped" })).plan()).fromSnapshot).toBe("ref_latest");
	});
});

describe("an isolate's record as its upgrade begins", () => {
	const begun = { operationId: "upg_1", at: 100, isolateRate: 0.02, egressRevision: 9 };
	const planned = { machine: { size: "large" }, image: undefined, from: undefined } as const;

	it("says what puts it back, and ends its isolate time at its isolate's rate", () => {
		const runs = [{ from: 1, to: 5 }, { from: 6, to: 8, ratePerHour: 0.5 }, { from: 10 }];
		const latest = {
			...ISOLATE,
			runs,
			startedAt: 10,
			stopsAt: 200,
			egressRevision: 7,
			egressApplied: 7,
			signingFloor: 3,
		};
		const from = { id: "snap_1" } as StoredSnapshot;
		const shape = { vcpus: 4, memoryMb: 8192 };
		const record = upgradingRecord(latest, { machine: { size: "large", shape }, image: "debian", from }, begun);
		expect(record).toEqual({
			...latest,
			state: "starting",
			lifecycle: 3,
			egressRevision: 9,
			runs: [
				{ from: 1, to: 5, ratePerHour: 0.02 },
				{ from: 6, to: 8, ratePerHour: 0.5 },
				{ from: 10, to: 100, ratePerHour: 0.02 },
			],
			upgrading: {
				operationId: "upg_1",
				at: 100,
				heartbeatAt: 100,
				from: "running",
				before: { runs, startedAt: 10, stopsAt: 200, egressInSync: true },
				size: "large",
				shape,
				image: "debian",
				snapshotId: "snap_1",
				egressRevision: 9,
				signingVersion: 3,
			},
		});
	});

	it.each([
		["none to have", undefined, undefined, true],
		["what it was sent", 7, 7, true],
		["later than it was sent", 7, 8, true],
		["an update it hasn't had", 7, 6, false],
		["one it never had", 7, undefined, false],
	] as const)("says whether its host had its egress (%s)", (_what, egressRevision, egressApplied, inSync) => {
		const latest = { ...ISOLATE, state: "stopped", egressRevision, egressApplied } as StoredSandbox;
		expect(upgradingRecord(latest, planned, begun).upgrading).toMatchObject({
			from: "stopped",
			before: { egressInSync: inSync },
		});
	});
});
