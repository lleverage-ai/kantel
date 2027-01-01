// Several sandboxes' or hosts' readings in one call (`listSandboxUsage`, `listHostUsage`), for a page of live graphs:
// what each one's own route says, only for those the caller may see, and without waiting on a slow sandbox.
import { computeSchema } from "@kantel/api";
import { createKantelClient } from "@kantel/api/sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import type { SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { USAGE_INTERVAL_MS } from "../src/usage/usage-series.ts";

const MIB = 1024 * 1024;
const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	tom: { userId: "usr_tom", name: "Tom", email: "tom@example.test" },
	ann: { userId: "usr_ann", name: "Ann", email: "ann@example.test" },
	root: { userId: "usr_root", name: "Root", email: "root@example.test", superAdmin: true },
};

const opened: ComputeApi[] = [];
afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
});

function setup(over: (stub: SandboxBackend) => Partial<SandboxBackend> = () => ({})) {
	const clock = { now: Date.UTC(2026, 10, 4, 12, 0, 0) };
	const { usageReports: _, ...stub } = createStubBackend({ now: () => clock.now });
	const memory = createMemoryStore();
	const gets: string[] = [];
	const roles: string[] = [];
	const store = {
		...memory,
		sandboxesRead: (ids: readonly string[]) => {
			gets.push(...ids);
			return memory.sandboxesRead(ids);
		},
		members: {
			...memory.members,
			get: (id: string) => {
				roles.push(id);
				return memory.members.get(id);
			},
		},
		sandboxes: {
			...memory.sandboxes,
			get: (id: string) => {
				gets.push(id);
				return memory.sandboxes.get(id);
			},
		},
	};
	const api = createComputeApi({
		backend: { ...stub, ...over(stub) },
		store,
		accountHosts: true,
		now: () => clock.now,
		authenticatePerson: async (request) => PEOPLE[request.headers.get("authorization")?.slice(7) ?? ""],
		fetch: async () => new Response(null, { status: 204 }),
	});
	opened.push(api);
	const client = (token: string) =>
		createKantelClient({
			baseUrl: "http://compute.test/v1",
			token,
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
	/** Five seconds on, a tick from `hostId` with each sandbox's CPU. */
	const tick = async (cpus: { readonly [id: string]: number }, hostId = STUB_HOST_ID) => {
		clock.now += USAGE_INTERVAL_MS;
		await api.service.recordUsage(hostId, {
			at: clock.now,
			intervalMs: USAGE_INTERVAL_MS,
			host: { cpu: 0.4, memUsedBytes: MIB, memTotalBytes: 2 * MIB, diskUsedBytes: 10, diskTotalBytes: 100 },
			sandboxes: Object.entries(cpus).map(([id, cpu]) => ({
				id,
				kind: "microvm" as const,
				cpu,
				memUsedBytes: 100 * MIB,
				memLimitBytes: 1024 * MIB,
				diskUsedBytes: 5 * MIB,
				diskTotalBytes: 50 * MIB,
			})),
		});
		return clock.now;
	};
	return { api, clock, client, gets, roles, tick, tom: client("tom"), ann: client("ann"), root: client("root") };
}

describe("several sandboxes' readings", () => {
	it("are each one's own, after its own time", async () => {
		const { tom, tick } = setup();
		const a = await tom.createSandbox({ type: "microvm", wait: true });
		const b = await tom.createSandbox({ type: "microvm", wait: true });
		const first = await tick({ [a.id]: 0.1, [b.id]: 0.2 });
		await tick({ [a.id]: 0.3, [b.id]: 0.4 });

		const { items } = await tom.listSandboxUsage({ since: { [a.id]: 0, [b.id]: first } });
		expect(items.map((item) => item.series.points.map((point) => point.cpu))).toEqual([[0.1, 0.3], [0.4]]);
		for (const [item, since] of [
			[items[0], 0],
			[items[1], first],
		] as const) {
			const own = await tom.getSandboxUsage(item?.sandboxId ?? "", { since });
			expect(item).toEqual({
				sandboxId: own.sandboxId,
				memLimitBytes: own.memLimitBytes,
				diskTotalBytes: own.diskTotalBytes,
				series: own.series,
			});
		}
	});

	it("leave out what the caller may not see and what has gone, and refuse a key without the scope", async () => {
		const { tom, ann, client, tick } = setup();
		const org = await tom.createOrganisation({ name: "Acme" });
		const { code } = await tom.createInvite(org.id, { role: "member" });
		await ann.joinOrganisation({ code: code ?? "" });
		const shared = await tom.createSandbox({ account: org.id, wait: true });
		const hidden = await tom.createSandbox({ account: org.id, visibility: "private", wait: true });
		const personal = await tom.createSandbox({ wait: true });
		const gone = await tom.createSandbox({ account: org.id, wait: true });
		await tick({ [shared.id]: 0.1, [hidden.id]: 0.1, [personal.id]: 0.1, [gone.id]: 0.1 });
		await tom.deleteSandbox(gone.id);
		const since = Object.fromEntries([shared, hidden, personal, gone, { id: "sbx_none" }].map(({ id }) => [id, 0]));
		const seen = async (reader: typeof tom) =>
			(await reader.listSandboxUsage({ since })).items.map((item) => item.sandboxId);

		expect(await seen(ann)).toEqual([shared.id]);
		expect(await seen(tom)).toEqual([shared.id, hidden.id, personal.id]);
		const key = await tom.createApiKey({ name: "one", scopes: ["sandboxes:read"], account: org.id });
		expect(await seen(client(key.secret))).toEqual([shared.id, hidden.id]);
		const blind = await tom.createApiKey({ name: "none", scopes: ["snapshots:read"], account: org.id });
		await expect(seen(client(blind.secret))).rejects.toMatchObject({ status: 403 });
	});

	it("takes at most a hundred, and at least one", async () => {
		const { tom } = setup();
		const since = Object.fromEntries(
			Array.from({ length: computeSchema.MAX_USAGE_READ + 1 }, (_, at) => [`sbx_${at}`, 0]),
		);
		await expect(tom.listSandboxUsage({ since })).rejects.toMatchObject({ status: 400 });
		await expect(tom.listSandboxUsage({ since: {} })).rejects.toMatchObject({ status: 400 });
	});

	it("don't wait for a sandbox whose host has it read by a command", async () => {
		let answer = () => {};
		const { tom } = setup(() => ({
			usage: () =>
				new Promise((resolve) => {
					answer = () => resolve({ cpu: 0.5, memoryBytes: MIB });
				}),
		}));
		const box = await tom.createSandbox({ type: "microvm", wait: true });
		const read = async () => (await tom.listSandboxUsage({ since: { [box.id]: 0 } })).items[0]?.series.points;
		expect(await read()).toEqual([]);
		answer();
		// The next poll has the reading.
		await expect.poll(async () => (await read())?.map((point) => point.cpu)).toEqual([0.5]);
	});

	it("and one sandbox's usage read its record once", async () => {
		const { tom, tick, gets } = setup();
		const box = await tom.createSandbox({ type: "microvm", wait: true });
		await tick({ [box.id]: 0.1 });
		gets.length = 0;
		await tom.getSandboxUsage(box.id);
		expect(gets).toEqual([box.id]);
		gets.length = 0;
		await tom.listSandboxUsage({ since: { [box.id]: 0 } });
		expect(gets).toEqual([box.id]);
	});

	it("read the caller's membership once an account, however many of its sandboxes", async () => {
		const { tom, roles } = setup();
		const org = await tom.createOrganisation({ name: "Acme" });
		const made = [];
		for (const account of [undefined, org.id, undefined, org.id]) made.push(await tom.createSandbox({ account }));
		roles.length = 0;
		const { items } = await tom.listSandboxUsage({ since: Object.fromEntries(made.map(({ id }) => [id, 0])) });
		expect(items.map((item) => item.sandboxId)).toEqual(made.map(({ id }) => id));
		// Of their own account it was read as they signed in.
		expect(roles).toEqual([`${org.id}:usr_tom`]);
		// Told the account they are in, it is read as they sign in too.
		roles.length = 0;
		const since = { [made[1]?.id ?? ""]: 0, [made[3]?.id ?? ""]: 0 };
		expect((await tom.listSandboxUsage({ since, account: org.id })).items).toHaveLength(2);
		expect(roles).toEqual([]);
	});
});

describe("several hosts' readings", () => {
	it("are an account's own hosts' to its people, and any host's to a super-admin", async () => {
		let owner = "";
		const { ann, root, tick, tom } = setup((stub) => ({
			capabilities: async () => {
				const read = await stub.capabilities();
				const [host] = read.hosts;
				if (host === undefined || owner === "") return read;
				return { ...read, hosts: [host, { ...host, id: "host_ann", name: "ann", accountId: owner }] };
			},
		}));
		owner = (await ann.getCaller()).accounts[0]?.id ?? "";
		await tick({});
		const at = await tick({}, "host_ann");
		const since = { [STUB_HOST_ID]: 0, host_ann: at - 1, host_none: 0 };
		const seen = async (reader: typeof tom) => (await reader.listHostUsage({ since })).items;

		expect(await seen(ann)).toEqual([await ann.getAccountHostUsage("host_ann", { since: at - 1 })]);
		expect(await seen(tom)).toEqual([]);
		expect((await seen(root)).map((item) => [item.hostId, item.points.length])).toEqual([
			[STUB_HOST_ID, 1],
			["host_ann", 1],
		]);
	});
});
