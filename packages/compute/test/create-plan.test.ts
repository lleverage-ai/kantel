// What a create or a fork comes to before anything is stored: what is refused, in what order, and which type `auto` is.
// The hosts are read and chosen by the real registry; what a create is made from is given to it.
import type { computeSchema } from "@kantel/api";
import { KantelError, placementReasonOf } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import type { Principal } from "../src/auth.ts";
import type { BackendHost } from "../src/backend.ts";
import { type CreateBody, createCreatePlans } from "../src/create-plan.ts";
import { resolveEnvironments } from "../src/environments/environment-resolution.ts";
import { createHostRegistry } from "../src/hosts/host-registry.ts";
import { createPoolRecords } from "../src/hosts/pools.ts";
import {
	createMemoryStore,
	type StoredAccount,
	type StoredSandbox,
	type StoredSnapshot,
	type StoredTemplate,
} from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { notFound } from "../src/util.ts";

type MemberRole = computeSchema.MemberRole;

const NOW = Date.UTC(2026, 0, 1);
const TOM: Principal = {
	kind: "person",
	userId: "usr_tom",
	name: "Tom",
	superAdmin: false,
	personalAccountId: "acc_tom",
};
const ROOT: Principal = { ...TOM, userId: "usr_root", name: "Root", superAdmin: true };
/** A key that may make sandboxes and run nothing in them. */
const KEY: Principal = {
	kind: "key",
	keyId: "key_1",
	keyName: "ci",
	accountId: "acc_org",
	scopes: ["sandboxes:write"],
	limits: {},
	userId: "usr_tom",
	superAdmin: false,
	createdAt: NOW,
};
const ORG = { id: "acc_org", kind: "organisation", defaultVisibility: "organisation" } as StoredAccount;
const PERSONAL = { id: "acc_tom", kind: "personal", defaultVisibility: "private" } as StoredAccount;

const snapshot = (id: string, fields: Partial<StoredSnapshot> = {}) =>
	({
		id,
		accountId: ORG.id,
		sandboxId: "sbx_source",
		sandboxType: "microvm",
		state: "ready",
		ref: `ref_${id}`,
		hostId: "host_full",
		resources: { vcpus: 4, memoryMb: 2048, diskGb: 20 },
		...fields,
	}) as StoredSnapshot;
const SNAPSHOTS = [
	snapshot("snap_vm"),
	snapshot("snap_isolate", { sandboxType: "isolate", resources: { vcpus: 0, memoryMb: 256, diskGb: 0 } }),
	snapshot("snap_other", { sandboxId: "sbx_other" }),
];
const TEMPLATES = [
	{ id: "tpl_plain", spec: { env: {} } },
	{ id: "tpl_setup", spec: { env: {}, setup: "apt-get install -y jq" } },
] as unknown as readonly StoredTemplate[];

/** Plans over hosts: `host_full` runs both types and `host_isolates` isolates alone, unless told which. */
async function plans(
	hosts: readonly Partial<BackendHost>[] = [{ id: "host_full" }, { id: "host_isolates", tiers: ["isolate"] }],
	source: Partial<StoredSandbox> = {},
	{
		requireConfinedVms,
		fetch = false,
		accountHosts,
		sharedHosts,
		defaultImage = "ubuntu-26.04",
	}: {
		readonly requireConfinedVms?: boolean;
		readonly fetch?: boolean;
		readonly accountHosts?: boolean;
		readonly sharedHosts?: () => Promise<boolean>;
		/** `null`: a backend that doesn't say, as hosts don't. */
		readonly defaultImage?: string | null;
	} = {},
) {
	const store = createMemoryStore();
	const { defaultImage: _stubs, ...given } = await createStubBackend().capabilities();
	const base = { ...given, ...(defaultImage === null ? {} : { defaultImage }) };
	const [stub] = base.hosts;
	if (stub === undefined) throw new Error("the stub has no host");
	const all = hosts.map((host) => ({ ...stub, name: host.id ?? stub.id, ...host }));
	const types = [...new Set(all.flatMap((host) => host.tiers))];
	const backend = { ...createStubBackend(), capabilities: async () => ({ ...base, types, hosts: all }) };
	const now = () => NOW;
	const pools = createPoolRecords({ store, now });
	const registry = createHostRegistry({
		store,
		backend,
		now,
		work: { keepGoing: () => {} },
		pools,
		templates: { markDirty: () => {} },
		...(requireConfinedVms === undefined ? {} : { requireConfinedVms }),
		...(accountHosts === undefined ? {} : { accountHosts }),
		...(sharedHosts === undefined ? {} : { sharedHosts }),
	});
	for (const account of [ORG, PERSONAL]) await store.accounts.put(account);
	for (const each of SNAPSHOTS) await store.snapshots.put(each);
	await store.sandboxes.put({
		id: "sbx_source",
		accountId: ORG.id,
		type: "microvm",
		state: "running",
		hostId: "host_full",
		hostLabels: {},
		size: "default",
		resources: { vcpus: 4, memoryMb: 2048, diskGb: 20 },
		runs: [],
		...source,
	} as unknown as StoredSandbox);
	const snapshotNamed = async (id: string) => {
		const found = await store.snapshots.get(id);
		if (found === undefined) throw notFound("snapshot");
		return found;
	};
	const made = createCreatePlans({
		store,
		backend,
		now,
		hosts: registry,
		snapshots: {
			snapshotFrom: (_principal, _account, from) => snapshotNamed(from),
			checkAutoUpgradeFrom: (_principal, _account, from) => snapshotNamed(from),
			poolOfSnapshot: async () => undefined,
			readyRef: (each) => {
				if (each.ref === undefined) throw new KantelError("conflict", "The snapshot isn't ready");
				return each.ref;
			},
		},
		snapshotBytes: {
			holdsMemory: async (each) => each.memory === true,
			hostOfSnapshot: async (each) => each.hostId,
			snapshotCopiesOf: async (each) => ({
				holders: [{ hostId: each.hostId ?? "", memory: false }],
				fetch,
				memory: each.memory === true,
			}),
		},
		stickyDisks: {
			requireSticky: () => {},
			stickyDisksFor: async () => [{ diskId: "sdk_1", name: "cache", path: "/cache", state: "pending" }],
			poolOfStickyDisks: async () => undefined,
			stickyPoolRefusal: async () => new KantelError("unavailable", "Its sticky disk is in another pool"),
		},
		templates: {
			templateIn: async (_account, id) => {
				const found = TEMPLATES.find((each) => each.id === id);
				if (found === undefined) throw notFound("template");
				return found;
			},
			startFor: async () => {
				throw new Error("no template starts here");
			},
		},
		environments: { environmentsNamed: async () => [], refuseProtectedClashes: () => {} },
		egress: { resolved: (environments) => resolveEnvironments(environments, (repo) => repo.url) },
	});
	return {
		store,
		create: (body: CreateBody, account = ORG, principal: Principal = TOM, role: MemberRole = "member") =>
			made.planCreate(principal, { account, role }, body),
		fork: async (body: Parameters<typeof made.planFork>[2]) =>
			made.planFork(TOM, (await store.sandboxes.get("sbx_source")) as StoredSandbox, body),
	};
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

const NO_IMAGE = /^invalid: There is no image by that name. Leave image out .*\(from\).*\(template\)/;

describe("a create's plan", () => {
	const refused: readonly [what: string, body: CreateBody, as: RegExp][] = [
		["a snapshot there isn't", { from: "snap_gone" }, /^not_found/],
		["a template and a snapshot", { from: "snap_vm", template: "tpl_plain" }, /^invalid: .*not both$/],
		["a template's image", { template: "tpl_plain", image: "ubuntu" }, /^invalid: A template names its own image/],
		["an isolate from a template", { template: "tpl_plain", type: "isolate" }, /^invalid: A template makes microVMs/],
		["mounts with mounts off", { mounts: [{ source: { kind: "bundle", digest: "d" }, path: "/d" }] }, /^not_supported/],
		["an isolate's sticky disk", { stickyDisks: [{ disk: "cache", path: "/cache" }] }, /^invalid: Sticky disks/],
		["a name of Kantel's own in env", { env: { KANTEL_URL: "x" } }, /^invalid: .*KANTEL_URL/],
		["a host there isn't", { host: "host_gone" }, /^not_found/],
		["a shared host, by anyone but a super-admin", { host: "host_full" }, /^not_found/],
		["a pool there isn't", { pool: "ci" }, /^not_found: No pool named ci/],
		["an isolate's size", { type: "isolate", size: "large" }, /^invalid: Isolates have no size/],
		[
			"a microVM to upgrade",
			{ type: "microvm", autoUpgradeFrom: "snap_vm" },
			/^invalid: autoUpgradeFrom is an isolate's/,
		],
		[
			"a size and a shape",
			{ type: "microvm", size: "large", resources: { vcpus: 2, memoryMb: 2048 } },
			/^invalid: Give resources or a size, not both/,
		],
		["a disk smaller than its snapshot's", { from: "snap_vm", resources: { diskGb: 10 } }, /^invalid/],
		["an image there isn't", { type: "microvm", image: "registry.example/none:1" }, NO_IMAGE],
		["an image there isn't, of type auto", { type: "auto", image: "registry.example/none:1" }, NO_IMAGE],
		["an isolate's image there isn't", { type: "isolate", image: "registry.example/none:1" }, NO_IMAGE],
		["an image beside a snapshot", { from: "snap_vm", image: "registry.example/none:1" }, NO_IMAGE],
		["labels no host has", { type: "microvm", hostLabels: { site: "moon" } }, /^unavailable: no_host_with_labels/],
		[
			"an isolate's vCPUs",
			{ type: "isolate", resources: { vcpus: 2, memoryMb: 256 } },
			/^invalid: An isolate has no vCPUs/,
		],
	];
	it.each(refused)("refuses %s", async (_what, body, as) => {
		expect(await refusal((await plans()).create(body))).toMatch(as);
	});

	describe("where shared hosts are asked to confine their VMs", () => {
		const silent = { id: "host_full", vmsConfined: undefined };
		const not = { id: "host_not", vmsConfined: false };
		const confined = { id: "host_confined", vmsConfined: true };
		const own = { ...not, id: "host_own", accountId: ORG.id };
		const asking = (hosts: readonly Partial<BackendHost>[], fetch = false) =>
			plans(hosts, {}, { requireConfinedVms: true, fetch });

		it("puts a new microVM only on one that says it does, and says why where none has", async () => {
			const { create } = await asking([silent, not, confined]);
			expect((await create({ type: "microvm" })).eligibleHosts).toEqual(["host_confined"]);
			const none = await asking([silent, not]);
			expect(await refusal(none.create({ type: "microvm" }))).toMatch(
				/^unavailable: no_host_for_type: .*confines each VM's process/,
			);
			expect(await refusal(none.create({ type: "microvm", host: "host_not" }, ORG, ROOT))).toMatch(
				/^unavailable: host_unavailable: The host host_not is shared .*confines each VM's process/,
			);
			const away = await asking([silent, { ...not, connected: false }]);
			expect(await refusal(away.create({ type: "microvm", host: "host_not" }, ORG, ROOT))).toMatch(/it is offline/);
			// Labels no host has are why, whatever the hosts that lack them say of their VMs.
			expect(await refusal(none.create({ type: "microvm", hostLabels: { site: "moon" } }))).toMatch(
				/no_host_with_labels/,
			);
		});

		it("asks nothing of an account's own hosts, of isolates, or while the deployment doesn't", async () => {
			expect((await (await asking([not, own])).create({ type: "microvm" })).eligibleHosts).toEqual(["host_own"]);
			expect((await (await asking([silent, not])).create({ type: "isolate" })).eligibleHosts).toHaveLength(2);
			expect((await (await plans([silent, not])).create({ type: "microvm" })).eligibleHosts).toHaveLength(2);
		});

		it("makes one from a snapshot where its disk is, or on a confined host that fetches it, and forks where it is", async () => {
			const { create, fork } = await asking([silent, not, confined], true);
			expect((await create({ from: "snap_vm" })).eligibleHosts).toEqual(["host_full", "host_confined"]);
			expect((await fork({})).eligibleHosts).toContain("host_full");
		});
	});

	it("refuses a personal account's sandbox shared, and a template's setup to a key that may not exec", async () => {
		const { create } = await plans();
		expect(await refusal(create({ visibility: "organisation" }, PERSONAL))).toMatch(/^invalid: .*always private/);
		expect(await refusal(create({ template: "tpl_setup" }, ORG, KEY))).toMatch(/^forbidden/);
	});

	it("refuses a shape none of its hosts makes", async () => {
		// A host that makes its named sizes alone.
		const { create } = await plans([{ id: "host_presets", features: [] }]);
		const odd = { vcpus: 3, memoryMb: 6144 };
		expect(await refusal(create({ type: "microvm", resources: odd }))).toMatch(/^not_supported: no_host_offers_size/);
	});

	describe("where no host can take it", () => {
		const isolates = { id: "host_isolates", tiers: ["isolate" as const] };
		const away = { id: "host_away", connected: false };
		const OWN = "or under Hosts in the console";
		/** Someone kept off the shared hosts, in an account that may have hosts of its own. */
		const ownOnly = { accountHosts: true, sharedHosts: async () => false };

		it("says a type is missing only where that type was asked for", async () => {
			const none = await plans([]);
			for (const body of [{ type: "auto" }, { type: "auto", env: { A: "1" } }, {}] as const) {
				const said = await refusal(none.create(body));
				expect(said).toMatch(/^unavailable: no_host: No host can run a sandbox/);
				expect(said).not.toMatch(/isolate|microvm/);
			}
			const { create } = await plans([isolates]);
			expect(await refusal(create({ type: "microvm" }))).toMatch(
				/^unavailable: no_host_for_type: No host can run a microvm sandbox now\./,
			);
			expect(await refusal(none.create({ from: "snap_vm" }))).toBe(
				"unavailable: host_unavailable: No host can run a sandbox from that snapshot now",
			);
		});

		it("tells who may add a host to the deployment how, and anyone else whom to ask", async () => {
			const { create } = await plans([]);
			expect(await refusal(create({ type: "auto" }, ORG, ROOT))).toBe(
				`unavailable: no_host: No host can run a sandbox now. Add one with kantel-admin host add, ${OWN}`,
			);
			// Running the account is no way to add a host where accounts have none of their own.
			expect(await refusal(create({ type: "auto" }, ORG, TOM, "owner"))).toBe(
				"unavailable: no_host: No host can run a sandbox now. Ask an admin of this deployment to add one",
			);
		});

		it("tells who runs an account how to add a host of its own, and a member or a key without the scope whom to ask", async () => {
			const { create } = await plans([], {}, ownOnly);
			const said = (then: string) =>
				`unavailable: no_host: No host of this account's own can run a sandbox now. ${then}`;
			const body = { type: "auto" } as const;
			expect(await refusal(create(body, ORG, TOM, "admin"))).toBe(said(`Add one with kantel hosts add, ${OWN}`));
			expect(await refusal(create(body))).toBe(said("Ask an admin of the account to add one"));
			expect(await refusal(create(body, ORG, KEY, "owner"))).toBe(said("Ask an admin of the account to add one"));
		});

		it("says to bring back a host that is away, to those who may know there is one", async () => {
			const shared = await plans([away]);
			expect(await refusal(shared.create({ type: "microvm" }, ORG, ROOT))).toMatch(
				/^unavailable: no_host: .* now\. Bring one back online, or add one with kantel-admin host add/,
			);
			expect(await refusal(shared.create({ type: "microvm" }))).toMatch(
				/^unavailable: no_host: .* now\. Ask an admin of this deployment to add one$/,
			);
			const { create } = await plans([{ ...away, accountId: ORG.id }], {}, ownOnly);
			expect(await refusal(create({ type: "microvm" }))).toMatch(
				/^unavailable: no_host: .* now\. Ask an admin of the account to bring one back online, or add one$/,
			);
		});
	});

	it("says the first thing wrong, in the order the checks have always had", async () => {
		const { create } = await plans([{ id: "host_isolates", tiers: ["isolate"] }]);
		// Each body is wrong as the one before was put right, down to nothing.
		const wrong: CreateBody = {
			type: "microvm",
			env: { KANTEL_URL: "x" },
			host: "host_gone",
			size: "large",
			resources: { vcpus: 2, memoryMb: 2048 },
			visibility: "organisation",
		};
		expect(await refusal(create(wrong, PERSONAL))).toMatch(/KANTEL_URL/);
		const { env: _env, ...unnamed } = wrong;
		expect(await refusal(create(unnamed, PERSONAL))).toMatch(/^not_found/);
		const { host: _host, ...anywhere } = unnamed;
		expect(await refusal(create(anywhere, PERSONAL))).toMatch(/^unavailable: no_host_for_type/);
		expect(await refusal(create({ ...anywhere, type: "isolate" }, PERSONAL))).toMatch(/Isolates have no size/);
		const { size: _size, resources: _resources, ...plain } = anywhere;
		expect(await refusal(create({ ...plain, type: "isolate" }, PERSONAL))).toMatch(/always private/);
		expect(await refusal(create({ type: "isolate" }, PERSONAL))).toBe("planned");
	});

	it("answers what the sandbox is to be, having stored none", async () => {
		const { store, create } = await plans();
		const isolate = await create({ env: { A: "1" } });
		expect(isolate).toMatchObject({ type: "isolate", isolateShape: { memoryMb: 256 }, image: undefined });
		expect(isolate).toMatchObject({ env: { A: "1" }, eligibleHosts: ["host_full", "host_isolates"] });
		const vm = await create({ type: "microvm", size: "large" });
		expect(vm).toMatchObject({ machine: { size: "large" }, eligibleHosts: ["host_full"], image: "ubuntu-26.04" });
		expect((await create({ from: "snap_vm" })).type).toBe("microvm");
		expect((await store.sandboxes.list()).map((sandbox) => sandbox.id)).toEqual(["sbx_source"]);
	});
});

describe("the image a create names", () => {
	const body = { type: "microvm", image: "ubuntu-26.04" } as const;

	it("is taken where it is the one its microVMs are on, and said", async () => {
		expect((await (await plans()).create(body)).image).toBe("ubuntu-26.04");
		const other = await plans(undefined, {}, { defaultImage: "debian-13" });
		expect((await other.create({ type: "microvm", image: "debian-13" })).image).toBe("debian-13");
		expect(await refusal(other.create(body))).toMatch(/^invalid: There is no image by/);
	});

	it("is taken as Kantel's own where no host says which it has, and isn't said", async () => {
		const unsaid = await plans(undefined, {}, { defaultImage: null });
		expect((await unsaid.create(body)).image).toBeUndefined();
		expect((await unsaid.create({ type: "microvm" })).image).toBeUndefined();
		expect(await refusal(unsaid.create({ type: "microvm", image: "debian" }))).toMatch(/^invalid: There is no image/);
	});
});

describe("a create of type auto", () => {
	const HOSTS: readonly Partial<BackendHost>[] = [
		{ id: "host_full", labels: { site: "work" } },
		{ id: "host_isolates", tiers: ["isolate"], labels: { site: "home" } },
	];
	const typeOf = async (body: CreateBody, hosts = HOSTS, principal: Principal = TOM) =>
		(await (await plans(hosts)).create({ type: "auto", ...body }, ORG, principal)).type;

	it("is a microVM where a host it may go on runs them, else an isolate", async () => {
		expect(await typeOf({})).toBe("microvm");
		expect(await typeOf({ hostLabels: { site: "home" } })).toBe("isolate");
		expect(await typeOf({ host: "host_isolates" }, HOSTS, ROOT)).toBe("isolate");
		expect(await typeOf({ host: "host_full" }, HOSTS, ROOT)).toBe("microvm");
		// The one that runs them is away, or another account's.
		const away = HOSTS.map((host) => (host.id === "host_full" ? { ...host, connected: false } : host));
		expect(await typeOf({}, away)).toBe("isolate");
		const theirs = HOSTS.map((host) => (host.id === "host_full" ? { ...host, accountId: "acc_ann" } : host));
		expect(await typeOf({}, theirs)).toBe("isolate");
		// Its own host runs only isolates, and a shared one microVMs: there, as a create of type microvm would go.
		const own = HOSTS.map((host) => (host.id === "host_isolates" ? { ...host, accountId: ORG.id } : host));
		expect(await typeOf({}, own)).toBe("microvm");
	});

	it("is what its snapshot is of", async () => {
		expect(await typeOf({ from: "snap_isolate" })).toBe("isolate");
		expect(await typeOf({ from: "snap_vm" })).toBe("microvm");
	});

	it("is a microVM where it names what only one has, refused as one where none can be made", async () => {
		const none = [{ id: "host_isolates", tiers: ["isolate" as const] }];
		for (const body of [
			{ size: "large" },
			{ image: "ubuntu" },
			{ resources: { diskGb: 60 } },
			{ resources: { vcpus: 2, memoryMb: 2048 } },
			{ stickyDisks: [{ disk: "cache", path: "/cache" }] },
		] satisfies CreateBody[]) {
			expect(await refusal((await plans(none)).create({ type: "auto", ...body }))).toMatch(
				/^unavailable: no_host_for_type/,
			);
		}
		expect(await typeOf({ resources: { memoryMb: 512 } }, none)).toBe("isolate");
	});

	it("is refused where no host takes either", async () => {
		expect(await refusal((await plans([{ id: "host_away", connected: false }])).create({ type: "auto" }))).toMatch(
			/^unavailable: no_host: /,
		);
	});
});

describe("a fork's plan", () => {
	it("refuses what can't be forked, before anything is stored", async () => {
		const stopped = { state: "stopped" } as const;
		const cases: readonly [Partial<StoredSandbox>, Parameters<Awaited<ReturnType<typeof plans>>["fork"]>[0], RegExp][] =
			[
				[{}, { snapshotId: "snap_other" }, /^not_found/],
				[stopped, {}, /^conflict: The sandbox has no snapshot to fork from/],
				[{ moving: {} as NonNullable<StoredSandbox["moving"]> }, {}, /^conflict/],
				[{ type: "isolate" }, { size: "large" }, /^invalid: Isolates have no size/],
				[{ accountId: PERSONAL.id }, { visibility: "organisation" }, /^invalid: .*always private/],
				[{ hostLabels: { site: "moon" } }, {}, /^unavailable: host_unavailable/],
			];
		for (const [source, body, as] of cases) {
			const { store, fork } = await plans(undefined, source);
			expect(await refusal(fork(body))).toMatch(as);
			expect(await store.sandboxes.list()).toHaveLength(1);
		}
	});

	it("copies the running machine, or the one its snapshot was taken of", async () => {
		const { fork } = await plans();
		expect(await fork({ count: 2 })).toMatchObject({ count: 2, snapshot: undefined, type: "microvm" });
		const upgraded = await fork({ snapshotId: "snap_isolate" });
		expect(upgraded).toMatchObject({ type: "isolate", ref: "ref_snap_isolate", machine: undefined });
	});
});
