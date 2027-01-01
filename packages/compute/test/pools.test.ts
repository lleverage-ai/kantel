import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import type { BackendHost, BackendJoinedHosts, SandboxBackend } from "../src/backend.ts";
import { firstPoolId } from "../src/hosts/pools.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { joinTokenSpender } from "../src/join-tokens.ts";
import type { ComputeServiceOptions } from "../src/service.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore, OPERATOR_POOLS } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { whole } from "./whole.ts";

const BASE_URL = "http://compute.test/v1";

const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
	"ann-token": { userId: "usr_ann", name: "Ann", email: "ann@example.com" },
	"root-token": { userId: "usr_root", name: "Root", email: "root@example.com", superAdmin: true },
};

const opened: ComputeApi[] = [];
const databases: { close(): Promise<void> }[] = [];
afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
	for (const database of databases.splice(0)) await database.close();
});

const STORES: readonly { readonly name: string; readonly make: () => Promise<ComputeStore> }[] = [
	{ name: "in memory", make: async () => createMemoryStore() },
	{
		name: "in SQL",
		make: async () => {
			const database = await pgliteDatabase.open();
			databases.push(database);
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	},
];
const sqlTimeout = pgliteDatabase.testTimeoutMs === undefined ? {} : { timeout: pgliteDatabase.testTimeoutMs };

/** A host change the backend was told of (`updateHost`). */
type Told = { readonly hostId: string } & Parameters<BackendJoinedHosts["update"]>[1];

/**
 * The stub backend with more hosts beside its own (`extra`, read on every call), recording what it is told of hosts,
 * and keeping the pool it is told as a registry would.
 */
function hostsBackend(extra: () => readonly BackendHost[] = () => []) {
	const stub = createStubBackend();
	const told: Told[] = [];
	const registry = new Map<string, string>();
	const backend: SandboxBackend = {
		...stub,
		capabilities: async () => {
			const base = await stub.capabilities();
			const [template] = base.hosts;
			const hosts = template === undefined ? base.hosts : [...base.hosts, ...extra()];
			return {
				...base,
				hosts: hosts.map((host) => {
					const poolId = registry.get(host.id) ?? host.poolId;
					return poolId === undefined ? host : { ...host, poolId };
				}),
			};
		},
		joinedHosts: whole({
			revoke: async () => undefined,
			update: async (hostId, change) => {
				told.push({ hostId, ...change });
				if (change.poolId !== undefined) registry.set(hostId, change.poolId);
			},
		}),
	};
	return { backend, told, registry, stub };
}

function setup(
	store: ComputeStore,
	backend: SandboxBackend,
	accountHosts = true,
	stickyDisks = false,
	limits: ComputeServiceOptions["limits"] = {},
) {
	const api = createComputeApi({
		limits,
		store,
		accountHosts,
		stickyDisks,
		backend,
		authenticatePerson: async (request) => {
			const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
			return token === undefined ? undefined : PEOPLE[token];
		},
		fetch: async () => new Response(null, { status: 204 }),
	});
	opened.push(api);
	const client = (token: string) =>
		createKantelClient({
			baseUrl: BASE_URL,
			token,
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
	return { api, tom: client("tom-token"), ann: client("ann-token"), root: client("root-token") };
}

async function failure(call: Promise<unknown>): Promise<KantelApiError> {
	try {
		await call;
	} catch (error) {
		if (error instanceof KantelApiError) return error;
		throw error;
	}
	throw new Error("Expected the call to fail");
}

/** A host like the stub's, by another ID, for an account's own when `accountId` is given. */
async function hostLike(id: string, accountId?: string): Promise<BackendHost> {
	const [template] = (await createStubBackend().capabilities()).hosts;
	if (template === undefined) throw new Error("The stub has no host");
	return { ...template, id, ...(accountId === undefined ? {} : { accountId }) };
}

describe.each(STORES)("pools, stored $name", sqlTimeout, ({ make }) => {
	it("puts the hosts from before pools into their owner's default pool, and creates go on as before", async () => {
		const store = await make();
		let own: BackendHost | undefined;
		const before = hostsBackend(() => (own === undefined ? [] : [own]));
		const first = setup(store, before.backend);
		const personal = (await first.ann.getCaller()).accountId;
		own = await hostLike("host_own", personal);
		// Both hosts' records as a control plane from before pools kept them: no pool, and none in the registry.
		await first.root.listHosts();
		await first.api.service.idle();
		await first.api.close();
		for (const id of [STUB_HOST_ID, "host_own"]) {
			await store.hosts.update(id, ({ poolId: _pool, ...rest }) => rest);
		}
		await store.pools.delete(firstPoolId(OPERATOR_POOLS));
		await store.pools.delete(firstPoolId(personal));

		// A gateway with pools.
		const { backend, told } = hostsBackend(() => (own === undefined ? [] : [own]));
		const { api, ann, root, tom } = setup(store, backend);
		const shared = (await root.listHosts()).items.find((host) => host.id === STUB_HOST_ID);
		expect(shared?.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		const [mine] = (await ann.listAccountHosts({})).items;
		expect(mine?.poolId).toBe(firstPoolId(personal));
		expect((await store.hosts.get("host_own"))?.poolId).toBe(firstPoolId(personal));

		// Each owner has its default pool, holding its hosts.
		expect((await root.listPools()).items).toEqual([
			expect.objectContaining({ id: firstPoolId(OPERATOR_POOLS), name: "default", default: true, hosts: 1 }),
		]);
		const [pool] = (await ann.listAccountPools({})).items;
		expect(pool).toMatchObject({ name: "default", accountId: personal, default: true, hosts: 1 });

		// The registry is told each host's pool, once.
		await api.service.idle();
		expect(told).toEqual(
			expect.arrayContaining([
				{ hostId: STUB_HOST_ID, poolId: firstPoolId(OPERATOR_POOLS) },
				{ hostId: "host_own", poolId: firstPoolId(personal) },
			]),
		);
		const count = told.length;
		await root.listHosts();
		await api.service.idle();
		expect(told).toHaveLength(count);

		// A create goes on the shared host, as it did.
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		expect(sandbox.state).toBe("running");
		expect((await store.sandboxes.get(sandbox.id))?.hostId).toBe(STUB_HOST_ID);
	});

	it("makes, renames, defaults and deletes pools, an empty one that isn't the default only", async () => {
		const store = await make();
		const { backend } = hostsBackend();
		const { root, tom } = setup(store, backend);
		expect((await failure(tom.listPools())).code).toBe("forbidden");

		const ci = await root.createPool({ name: "ci" });
		expect(ci).toMatchObject({ name: "ci", default: false, hosts: 0 });
		expect(ci).not.toHaveProperty("accountId");
		expect((await root.listPools()).items.map((pool) => pool.name)).toEqual(["default", "ci"]);
		expect((await failure(root.createPool({ name: "ci" }))).code).toBe("conflict");
		expect((await failure(root.createPool({ name: "Not A Name" }))).code).toBe("invalid");
		expect((await failure(root.updatePool(ci.id, { name: "default" }))).code).toBe("conflict");

		const renamed = await root.updatePool("ci", { name: "builds" });
		expect(renamed).toMatchObject({ id: ci.id, name: "builds" });

		// The default can't be deleted; another made the default, the old one can.
		const first = firstPoolId(OPERATOR_POOLS);
		expect((await failure(root.deletePool("default"))).code).toBe("conflict");
		expect(await root.updatePool("builds", { default: true })).toMatchObject({ default: true });
		expect((await root.listPools()).items.filter((pool) => pool.default).map((pool) => pool.id)).toEqual([ci.id]);
		// The shared host is in the first default: that pool isn't empty.
		const refused = await failure(root.deletePool(first));
		expect(refused.code).toBe("conflict");
		expect(refused.message).toContain("a host");
		expect((await failure(root.deletePool("builds"))).code).toBe("conflict");
		expect((await failure(root.deletePool("nowhere"))).code).toBe("not_found");

		await root.updatePool(first, { default: true });
		await root.deletePool("builds");
		expect((await root.listPools()).items.map((pool) => pool.name)).toEqual(["default"]);
	});

	it("keeps a pool's sync, off by default, and tells the backend when it is turned on or off", async () => {
		const store = await make();
		const { backend } = hostsBackend();
		const pools: { readonly poolId: string; readonly sync: boolean }[] = [];
		let refuse = false;
		const { api, root, tom } = setup(store, {
			...backend,
			diskSync: whole({
				poolChanged: async (poolId, change) => {
					if (refuse) throw new Error("the registry is away");
					pools.push({ poolId, ...change });
				},
			}),
		});
		const ci = await root.createPool({ name: "ci" });
		expect(ci.sync).toBe(false);
		expect(await api.service.poolSync(ci.id)).toBe(false);
		const synced = await root.createPool({ name: "builds", sync: true });
		expect(synced.sync).toBe(true);
		expect(await api.service.poolSync(synced.id)).toBe(true);
		// A new pool has no hosts to tell.
		expect(pools).toEqual([]);

		expect(await root.updatePool("ci", { sync: true })).toMatchObject({ sync: true });
		expect(await api.service.poolSync(ci.id)).toBe(true);
		// A rename keeps it, and tells nothing.
		expect(await root.updatePool("ci", { name: "web" })).toMatchObject({ name: "web", sync: true });
		expect(await root.updatePool("web", { sync: false })).toMatchObject({ sync: false });
		expect(await api.service.poolSync(ci.id)).toBe(false);
		expect(pools).toEqual([
			{ poolId: ci.id, sync: true },
			{ poolId: ci.id, sync: false },
		]);
		// A telling that fails is answered so, the sync kept; the same call again tells them again.
		refuse = true;
		expect((await failure(root.updatePool("web", { sync: true }))).code).toBe("unavailable");
		expect(await api.service.poolSync(ci.id)).toBe(true);
		refuse = false;
		expect(await root.updatePool("web", { sync: true })).toMatchObject({ sync: true });
		expect(pools.at(-1)).toEqual({ poolId: ci.id, sync: true });
		expect((await root.listPools()).items.map((pool) => [pool.name, pool.sync])).toEqual([
			["default", false],
			["web", true],
			["builds", true],
		]);
		expect(await api.service.poolSync("pool_gone")).toBe(false);

		// An account's pools too.
		const own = await tom.createAccountPool({ name: "ci", sync: true });
		expect(own.sync).toBe(true);
		expect(await tom.updateAccountPool(own.id, { sync: false })).toMatchObject({ sync: false });
		expect(pools.at(-1)).toEqual({ poolId: own.id, sync: false });
	});

	it("keeps a pool's vCPU cap, none by default, until a call sets another or removes it", async () => {
		const store = await make();
		const { backend } = hostsBackend();
		const { api, root, tom } = setup(store, backend);
		const ci = await root.createPool({ name: "ci" });
		expect(ci.vcpusPerCpu).toBeUndefined();
		expect((await api.service.poolPlacement(ci.id))?.vcpusPerCpu).toBeUndefined();
		const capped = await root.createPool({ name: "builds", vcpusPerCpu: 1.5 });
		expect(capped.vcpusPerCpu).toBe(1.5);
		expect((await api.service.poolPlacement(capped.id))?.vcpusPerCpu).toBe(1.5);

		expect(await root.updatePool("ci", { vcpusPerCpu: 1 })).toMatchObject({ vcpusPerCpu: 1 });
		// Another change keeps it.
		expect(await root.updatePool("ci", { name: "web", sync: true })).toMatchObject({ name: "web", vcpusPerCpu: 1 });
		expect((await api.service.poolPlacement(ci.id))?.vcpusPerCpu).toBe(1);
		// null removes it.
		const removed = await root.updatePool("web", { vcpusPerCpu: null });
		expect(removed.vcpusPerCpu).toBeUndefined();
		expect((await api.service.poolPlacement(ci.id))?.vcpusPerCpu).toBeUndefined();
		// Outside 0.25 to 16 it is refused, and nothing changes.
		for (const vcpusPerCpu of [0.2, 16.5]) {
			expect((await failure(root.updatePool("builds", { vcpusPerCpu }))).code).toBe("invalid");
		}
		expect((await api.service.poolPlacement(capped.id))?.vcpusPerCpu).toBe(1.5);
		expect(await api.service.poolPlacement("pool_gone")).toBeUndefined();

		// An account's pools too.
		const own = await tom.createAccountPool({ name: "ci", vcpusPerCpu: 2 });
		expect(own.vcpusPerCpu).toBe(2);
		expect(await tom.updateAccountPool(own.id, { vcpusPerCpu: 0.75 })).toMatchObject({ vcpusPerCpu: 0.75 });
		expect((await tom.listAccountPools()).items.find((pool) => pool.id === own.id)?.vcpusPerCpu).toBe(0.75);
	});

	it("keeps a pool's placement, warm by default, until a call sets the other", async () => {
		const store = await make();
		const { backend } = hostsBackend();
		const { api, root, tom } = setup(store, backend);
		const ci = await root.createPool({ name: "ci" });
		expect(ci.placement).toBe("warm");
		expect(await api.service.poolPlacement(ci.id)).toEqual({});
		const balanced = await root.createPool({ name: "builds", placement: "balanced", vcpusPerCpu: 1 });
		expect(balanced).toMatchObject({ placement: "balanced", vcpusPerCpu: 1 });
		expect(await api.service.poolPlacement(balanced.id)).toEqual({ balanced: true, vcpusPerCpu: 1 });
		expect(await root.updatePool("ci", { placement: "balanced" })).toMatchObject({ placement: "balanced" });
		// Another change keeps it, and going back to warm keeps the cap.
		expect(await root.updatePool("ci", { name: "web", vcpusPerCpu: 2 })).toMatchObject({
			placement: "balanced",
			vcpusPerCpu: 2,
		});
		expect(await root.updatePool("web", { placement: "warm" })).toMatchObject({ placement: "warm", vcpusPerCpu: 2 });
		expect(await api.service.poolPlacement(ci.id)).toEqual({ vcpusPerCpu: 2 });
		// Only the two modes.
		expect((await failure(root.updatePool("web", { placement: "spread" as "warm" }))).code).toBe("invalid");
		// An account's pools too.
		const own = await tom.createAccountPool({ name: "ci", placement: "balanced" });
		expect(own.placement).toBe("balanced");
		expect(await tom.updateAccountPool(own.id, { placement: "warm" })).toMatchObject({ placement: "warm" });
	});

	it("keeps an account's pools to the account", async () => {
		const store = await make();
		const { backend } = hostsBackend();
		const { root, tom, ann } = setup(store, backend);
		const anns = await ann.createAccountPool({ name: "ci" });
		const personal = (await ann.getCaller()).accountId;
		expect(anns.accountId).toBe(personal);
		// Names are each owner's own.
		await tom.createAccountPool({ name: "ci" });
		await root.createPool({ name: "ci" });
		expect((await ann.listAccountPools({})).items.map((pool) => pool.name)).toEqual(["default", "ci"]);
		expect((await failure(tom.updateAccountPool(anns.id, { name: "mine" }))).code).toBe("not_found");
		expect((await failure(tom.deleteAccountPool(anns.id))).code).toBe("not_found");
		// The deployment's pools aren't an account's.
		const [operatorDefault] = (await root.listPools()).items;
		expect((await failure(ann.deleteAccountPool(operatorDefault?.id ?? ""))).code).toBe("not_found");
		expect(await ann.updateAccountPool("ci", { name: "builds" })).toMatchObject({ id: anns.id, name: "builds" });
		await ann.deleteAccountPool(anns.id);
		expect((await ann.listAccountPools({})).items.map((pool) => pool.name)).toEqual(["default"]);

		// Off with account hosts.
		const off = setup(store, backend, false);
		expect((await failure(off.ann.listAccountPools({}))).code).toBe("not_supported");
	});

	it("joins a host to the pool its token names", async () => {
		const store = await make();
		let joined: BackendHost | undefined;
		const { backend } = hostsBackend(() => (joined === undefined ? [] : [joined]));
		const { root } = setup(store, backend);
		const ci = await root.createPool({ name: "ci" });
		expect((await failure(root.createHostJoinToken({ pool: "nowhere" }))).code).toBe("not_found");
		const { id } = await root.createHostJoinToken({ name: "builder", pool: "ci" });
		const [token] = await store.joinTokens.list({ name: "builder" });
		expect(token?.poolId).toBe(ci.id);
		const hash = token?.tokenHash ?? "";
		const spent = await joinTokenSpender(store).spendJoinToken(hash, "host_new", Date.now());
		expect(spent?.poolId).toBe(ci.id);

		// The registry may not keep it (an older one): the token says.
		joined = await hostLike("host_new");
		const listed = (await root.listHosts()).items.find((host) => host.id === "host_new");
		expect(listed?.poolId).toBe(ci.id);
		expect(listed?.joinTokenId).toBe(id);
		expect((await root.listPools()).items.find((pool) => pool.id === ci.id)?.hosts).toBe(1);
	});

	it("moves a drained host with no sandboxes to another pool, and no other", async () => {
		const store = await make();
		const { backend, told } = hostsBackend();
		const { root, tom } = setup(store, backend);
		const ci = await root.createPool({ name: "ci" });
		const sandbox = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		told.splice(0);

		// Not while it takes sandboxes, nor with another change, nor while it holds one.
		expect((await failure(root.updateHost(STUB_HOST_ID, { pool: "ci" }))).code).toBe("conflict");
		expect((await failure(root.updateHost(STUB_HOST_ID, { pool: "ci", draining: true }))).code).toBe("invalid");
		await root.updateHost(STUB_HOST_ID, { draining: true });
		const held = await failure(root.updateHost(STUB_HOST_ID, { pool: "ci" }));
		expect(held.code).toBe("conflict");
		expect(held.message).toContain("sandboxes");
		expect((await root.getHost(STUB_HOST_ID)).poolId).toBe(firstPoolId(OPERATOR_POOLS));

		// Drained and empty, it moves, here and in the registry, and stays draining until undrained.
		await tom.deleteSandbox(sandbox.id);
		const moved = await root.updateHost(STUB_HOST_ID, { pool: "ci" });
		expect(moved).toMatchObject({ state: "draining", poolId: ci.id });
		expect(told).toContainEqual({ hostId: STUB_HOST_ID, poolId: ci.id });
		expect((await root.listPools()).items.map((pool) => [pool.name, pool.hosts])).toEqual([
			["default", 0],
			["ci", 1],
		]);
		expect((await failure(root.deletePool("ci"))).code).toBe("conflict");
		expect((await root.updateHost(STUB_HOST_ID, { draining: false })).state).toBe("online");
		// Its own pool is no move; another account's pool isn't one of its owner's.
		expect((await root.updateHost(STUB_HOST_ID, { pool: "ci" })).poolId).toBe(ci.id);
		await tom.createAccountPool({ name: "mine" });
		expect((await failure(root.updateHost(STUB_HOST_ID, { pool: "mine" }))).code).toBe("not_found");
	});

	it("doesn't move a host whose drain was ended (and made again) while its sandboxes were checked", async () => {
		const store = await make();
		const made = hostsBackend();
		let meanwhile: (() => Promise<unknown>) | undefined;
		const order: string[] = [];
		const backend: SandboxBackend = {
			...made.backend,
			scheduler: whole({
				placedOn: async () => undefined,
				holds: async () => {
					const run = meanwhile;
					meanwhile = undefined;
					await run?.();
					return false;
				},
			}),
			joinedHosts: whole({
				revoke: async () => undefined,
				update: async (hostId, change) => {
					// An undrain ends the drain here before the registry takes sandboxes again.
					if (change.draining === false)
						order.push(`registry undrained, here ${(await store.hosts.get(hostId))?.state}`);
					await made.backend.joinedHosts?.update(hostId, change);
				},
			}),
		};
		const { root } = setup(store, backend);
		const ci = await root.createPool({ name: "ci" });
		await root.updateHost(STUB_HOST_ID, { draining: true });
		// Undrained and drained again by another call while the move checks the host: the drain it checked under is gone.
		meanwhile = async () => {
			await root.updateHost(STUB_HOST_ID, { draining: false });
			await root.updateHost(STUB_HOST_ID, { draining: true });
		};
		const refused = await failure(root.updateHost(STUB_HOST_ID, { pool: "ci" }));
		expect(refused.code).toBe("conflict");
		expect(refused.message).toContain("undrained meanwhile");
		expect(order).toEqual(["registry undrained, here online"]);
		expect((await root.getHost(STUB_HOST_ID)).poolId).toBe(firstPoolId(OPERATOR_POOLS));
		// Uninterrupted, it moves; the drain's token never shows.
		const moved = await root.updateHost(STUB_HOST_ID, { pool: "ci" });
		expect(moved).toMatchObject({ state: "draining", poolId: ci.id });
		expect(moved).not.toHaveProperty("drainToken");
	});

	it("counts a create still under way on the host as holding it", async () => {
		const store = await make();
		const made = hostsBackend();
		let placing: string | undefined;
		const backend: SandboxBackend = {
			...made.backend,
			scheduler: whole({
				holds: async () => false,
				placedOn: async (sandboxId) => (sandboxId === placing ? STUB_HOST_ID : undefined),
			}),
		};
		const { root, tom } = setup(store, backend);
		await root.createPool({ name: "ci" });
		// A create the host is making, whose record doesn't name the host yet.
		const sandbox = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		await store.sandboxes.update(sandbox.id, ({ hostId: _host, ...rest }) => ({
			...rest,
			state: "starting",
			booting: { heartbeatAt: Date.now() },
		}));
		placing = sandbox.id;
		await root.updateHost(STUB_HOST_ID, { draining: true });
		expect((await failure(root.updateHost(STUB_HOST_ID, { pool: "ci" }))).code).toBe("conflict");
		// One whose create was never answered, which its host may still have made, holds it too.
		await store.sandboxes.update(sandbox.id, (current) => ({ ...current, state: "error", booting: undefined }));
		expect((await failure(root.updateHost(STUB_HOST_ID, { pool: "ci" }))).code).toBe("conflict");
		placing = undefined;
		await store.sandboxes.update(sandbox.id, (current) => ({ ...current, state: "deleted" }));
		expect((await root.updateHost(STUB_HOST_ID, { pool: "ci" })).state).toBe("draining");
	});

	it("puts a host whose pool has gone into its owner's default", async () => {
		const store = await make();
		let joined: BackendHost | undefined;
		const { backend } = hostsBackend(() => (joined === undefined ? [] : [joined]));
		const { root } = setup(store, backend);
		const ci = await root.createPool({ name: "ci" });
		// A token for ci, spent once ci has gone (a join that raced its delete).
		await root.createHostJoinToken({ name: "late", pool: "ci" });
		await root.deletePool("ci");
		const [token] = await store.joinTokens.list({ name: "late" });
		await joinTokenSpender(store).spendJoinToken(token?.tokenHash ?? "", "host_late", Date.now());
		joined = await hostLike("host_late");
		const late = (await root.listHosts()).items.find((host) => host.id === "host_late");
		expect(late?.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		// A host moved into a pool as it was deleted.
		await store.hosts.update(STUB_HOST_ID, (current) => ({ ...current, poolId: ci.id }));
		await root.listHosts();
		expect((await store.hosts.get(STUB_HOST_ID))?.poolId).toBe(firstPoolId(OPERATOR_POOLS));
	});

	it("keeps a host in a pool made after the pools were read, and makes no pools for an account that has gone", async () => {
		const store = await make();
		let stale: string | undefined;
		const made: string[] = [];
		const viewed: ComputeStore = {
			...store,
			pools: {
				...store.pools,
				insert: async (pool) => {
					made.push(pool.owner);
					return store.pools.insert(pool);
				},
				// A read of the pools from before one was made (another connection's).
				list: async (where) => (await store.pools.list(where)).filter((pool) => pool.id !== stale),
			},
		};
		let own: BackendHost | undefined;
		const { backend } = hostsBackend(() => (own === undefined ? [] : [own]));
		const { root, tom } = setup(viewed, backend);
		const ci = await root.createPool({ name: "ci" });
		await root.listHosts();
		await store.hosts.update(STUB_HOST_ID, (current) => ({ ...current, poolId: ci.id }));
		stale = ci.id;
		await root.listHosts();
		expect((await store.hosts.get(STUB_HOST_ID))?.poolId).toBe(ci.id);
		stale = undefined;

		// An organisation's host, the organisation deleted: its pools aren't made again on every read.
		const org = await tom.createOrganisation({ name: "Acme" });
		own = await hostLike("host_org", org.id);
		await root.listHosts();
		await tom.deleteOrganisation(org.id);
		made.splice(0);
		await root.listHosts();
		await root.listHosts();
		expect(made).not.toContain(org.id);
		expect(await store.pools.list({ owner: org.id })).toEqual([]);
	});

	it("tells the registry again where a move's call to it failed", async () => {
		const store = await make();
		const made = hostsBackend();
		let refuse = false;
		const backend: SandboxBackend = {
			...made.backend,
			joinedHosts: whole({
				revoke: async () => undefined,
				update: async (hostId, change) => {
					if (change.poolId !== undefined && change.draining === undefined && refuse) {
						refuse = false;
						throw new Error("the registry is away");
					}
					await made.backend.joinedHosts?.update(hostId, change);
				},
			}),
		};
		const { api, root } = setup(store, backend);
		const ci = await root.createPool({ name: "ci" });
		await root.listHosts();
		await api.service.idle();
		expect(made.registry.get(STUB_HOST_ID)).toBe(firstPoolId(OPERATOR_POOLS));
		refuse = true;
		await root.updateHost(STUB_HOST_ID, { draining: true });
		expect((await root.updateHost(STUB_HOST_ID, { pool: "ci" })).poolId).toBe(ci.id);
		expect(made.registry.get(STUB_HOST_ID)).toBe(firstPoolId(OPERATOR_POOLS));
		// The next read, here or on any gateway, finds the registry's pool differs and tells it.
		await root.listHosts();
		await api.service.idle();
		expect(made.registry.get(STUB_HOST_ID)).toBe(ci.id);
	});

	it("places a sandbox in the deployment's pool it names, keeps its pool, and says which pool when none can take it", async () => {
		const store = await make();
		const { backend } = hostsBackend();
		const { root, tom } = setup(store, backend);
		await root.createPool({ name: "ci" });
		// Naming none: the deployment's default, as before pools, kept on the sandbox and its fork.
		const plain = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		expect(plain.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		expect((await store.sandboxes.get(plain.id))?.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		const named = await tom.createSandbox({ type: "microvm", pool: "default", wait: true });
		expect(named.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		// The empty pool can't take it: refused, saying which.
		const refused = await failure(tom.createSandbox({ type: "microvm", pool: "ci" }));
		expect(refused.code).toBe("unavailable");
		expect(refused.details).toMatchObject({ reason: "no_host" });
		expect(refused.message).toContain("pool ci");
		expect((await failure(tom.createSandbox({ type: "microvm", pool: "nowhere" }))).code).toBe("not_found");
	});

	it("keeps a sandbox from a snapshot to the snapshot's pool, and one whose pool has gone to none", async () => {
		const store = await make();
		const other = await hostLike("host_ci");
		const made = hostsBackend(() => [other]);
		const specs: { readonly sandboxId: string; readonly poolId?: string }[] = [];
		const backend: SandboxBackend = {
			...made.backend,
			create: async (spec) => {
				specs.push({ sandboxId: spec.sandboxId, ...(spec.poolId === undefined ? {} : { poolId: spec.poolId }) });
				return made.backend.create(spec);
			},
		};
		const { root, tom } = setup(store, backend);
		await root.createPool({ name: "ci" });
		// Another shared host, in ci.
		await root.listHosts();
		await root.updateHost("host_ci", { draining: true });
		await root.updateHost("host_ci", { pool: "ci" });
		await root.updateHost("host_ci", { draining: false });
		const source = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		const saved = await tom.saveSnapshot({ name: "golden", sandboxId: source.id });
		// Made from it, in its host's pool; naming another pool is refused, not left to run elsewhere later.
		const restored = await tom.createSandbox({ from: saved.id, autoStopMinutes: null, wait: true });
		expect(restored.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		// Its admission is kept to that pool too, as a fresh create's is.
		expect(specs.find((spec) => spec.sandboxId === restored.id)?.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		expect(specs.find((spec) => spec.sandboxId === source.id)?.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		const elsewhere = await failure(tom.createSandbox({ from: saved.id, pool: "ci" }));
		expect(elsewhere.code).toBe("unavailable");
		expect(elsewhere.message).toContain("The snapshot is in pool default, not ci");
		expect(saved.poolId).toBe(firstPoolId(OPERATOR_POOLS));

		// Never placed, its pool gone: started again, it isn't placed in another.
		const lost = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		await tom.stopSandbox(lost.id, { wait: true });
		await store.sandboxes.update(lost.id, ({ hostId: _host, latestSnapshotId: _snap, ...rest }) => ({
			...rest,
			state: "error",
			poolId: "pool_gone",
		}));
		const refused = await failure(tom.startSandbox(lost.id));
		expect(refused.code).toBe("unavailable");
		expect(refused.message).toContain("pool_gone");
	});

	it("upgrades an isolate into a snapshot in its own pool, and refuses one in another as a create naming its pool", async () => {
		const store = await make();
		const other = await hostLike("host_ci");
		const { backend } = hostsBackend(() => [other]);
		const { root, tom } = setup(store, backend);
		const ci = await root.createPool({ name: "ci" });
		await root.listHosts();
		await root.updateHost("host_ci", { draining: true });
		await root.updateHost("host_ci", { pool: "ci" });
		await root.updateHost("host_ci", { draining: false });
		const source = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		const saved = await tom.saveSnapshot({ name: "golden", sandboxId: source.id });

		// In the snapshot's pool: upgraded into it, its pool kept.
		const here = await tom.createSandbox({ type: "isolate", autoStopMinutes: null, wait: true });
		expect(here.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		const upgraded = await tom.upgradeSandbox(here.id, { from: saved.id });
		expect(upgraded).toMatchObject({
			type: "microvm",
			poolId: firstPoolId(OPERATOR_POOLS),
			upgradedFrom: { snapshotId: saved.id },
		});

		// Kept to ci, whose hosts don't hold it: refused before anything changes, as a create from it naming ci is.
		const there = await tom.createSandbox({ type: "isolate", autoStopMinutes: null, wait: true });
		await store.sandboxes.update(there.id, (latest) => ({ ...latest, poolId: ci.id }));
		const before = await store.sandboxes.get(there.id);
		const created = await failure(tom.createSandbox({ from: saved.id, pool: "ci" }));
		const refused = await failure(tom.upgradeSandbox(there.id, { from: saved.id }));
		expect(refused.code).toBe(created.code);
		expect(refused.details).toMatchObject({ reason: "host_unavailable" });
		expect(refused.message).toBe(created.message);
		expect(await store.sandboxes.get(there.id)).toEqual(before);
		expect((await tom.getSnapshot(saved.id)).uses).toBe(1);

		// Its automatic upgrade's snapshot, by the same rule as it is set.
		const patched = await failure(tom.updateSandbox(there.id, { autoUpgrade: true, autoUpgradeFrom: "golden" }));
		expect(patched.message).toBe(created.message);
		expect((await store.sandboxes.get(there.id))?.autoUpgradeFrom).toBeUndefined();
		const count = (await store.sandboxes.list({ accountId: there.accountId })).length;
		const made = await failure(
			tom.createSandbox({ type: "isolate", pool: "ci", autoUpgrade: true, autoUpgradeFrom: "golden" }),
		);
		expect(made.message).toBe(created.message);
		expect(await store.sandboxes.list({ accountId: there.accountId })).toHaveLength(count);

		// Its source gone, the stub's ref no longer tells its host: the pool it was taken in, kept with it, still does.
		await tom.deleteSandbox(source.id);
		const later = await tom.createSandbox({ type: "isolate", autoStopMinutes: null, wait: true });
		expect(await tom.upgradeSandbox(later.id, { from: saved.id })).toMatchObject({
			type: "microvm",
			upgradedFrom: { snapshotId: saved.id },
		});
	});

	it("upgrades nothing into a snapshot whose host has moved to the isolate's pool since it was taken", async () => {
		const store = await make();
		const { backend } = hostsBackend();
		const { root, tom } = setup(store, backend);
		const ci = await root.createPool({ name: "ci" });
		const source = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		const saved = await tom.saveSnapshot({ name: "golden", sandboxId: source.id });
		await tom.deleteSandbox(source.id);
		await store.snapshots.update(saved.id, (current) => ({ ...current, ref: `${STUB_HOST_ID}/${current.ref}` }));
		await root.updateHost(STUB_HOST_ID, { draining: true });
		await root.updateHost(STUB_HOST_ID, { pool: ci.id });
		await root.updateHost(STUB_HOST_ID, { draining: false });
		// The isolate is in ci with the snapshot's host, but the snapshot stays in the pool it was taken in, as for a create.
		const isolate = await tom.createSandbox({ type: "isolate", pool: "ci", autoStopMinutes: null, wait: true });
		const before = await store.sandboxes.get(isolate.id);
		const refused = await failure(tom.upgradeSandbox(isolate.id, { from: saved.id }));
		expect(refused.code).toBe("unavailable");
		expect(refused.details).toMatchObject({ reason: "host_unavailable" });
		expect(refused.message).toContain("The snapshot is in pool default, and the host holding it is in pool ci now");
		expect(await store.sandboxes.get(isolate.id)).toEqual(before);
		const patched = await failure(tom.updateSandbox(isolate.id, { autoUpgrade: true, autoUpgradeFrom: "golden" }));
		expect(patched.message).toBe(refused.message);
	});

	it("keeps a snapshot to the pool it was taken in, and makes nothing from it once its host is in another", async () => {
		const store = await make();
		const { backend } = hostsBackend();
		const { root, tom } = setup(store, backend);
		const ci = await root.createPool({ name: "ci" });
		const source = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		const taken = await tom.takeSnapshot(source.id, {});
		const saved = await tom.saveSnapshot({ name: "golden", sandboxId: source.id });
		// Each records its host's pool, and answers it.
		expect(taken.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		expect(saved.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		expect((await tom.getSnapshot(saved.id)).poolId).toBe(firstPoolId(OPERATOR_POOLS));
		// Of a sandbox from before pools, its host's pool too, though the stub's refs don't name their host; so is a stop's.
		const legacy = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		await store.sandboxes.update(legacy.id, ({ poolId: _pool, ...rest }) => rest);
		expect((await tom.takeSnapshot(legacy.id, {})).poolId).toBe(firstPoolId(OPERATOR_POOLS));
		const stopped = await tom.stopSandbox(legacy.id, { wait: true });
		expect((await tom.getSnapshot(stopped.latestSnapshotId ?? "")).poolId).toBe(firstPoolId(OPERATOR_POOLS));
		await tom.deleteSandbox(legacy.id);
		// Its sandbox deleted, its host (drained, empty) moves to ci, the snapshot still on it. A host backend's ref names
		// its host, as the stub's doesn't: given one here, so the snapshot's host is known once its sandbox has gone.
		await tom.deleteSandbox(source.id);
		await store.snapshots.update(saved.id, (current) => ({ ...current, ref: `${STUB_HOST_ID}/${current.ref}` }));
		await root.updateHost(STUB_HOST_ID, { draining: true });
		await root.updateHost(STUB_HOST_ID, { pool: ci.id });
		await root.updateHost(STUB_HOST_ID, { draining: false });
		// Made from it, in neither pool: refused, saying both, and nothing is stored.
		const before = (await store.sandboxes.list()).length;
		const moved = await failure(tom.createSandbox({ from: saved.id }));
		expect(moved.code).toBe("unavailable");
		expect(moved.details).toMatchObject({ reason: "host_unavailable" });
		expect(moved.message).toContain("The snapshot is in pool default, and the host holding it is in pool ci now");
		// Naming the pool its host is in now changes nothing.
		const named = await failure(tom.createSandbox({ from: saved.id, pool: "ci" }));
		expect(named.message).toContain("The snapshot is in pool default, and the host holding it is in pool ci now");
		expect(await store.sandboxes.list()).toHaveLength(before);
	});

	it("gives a sticky disk no pool by a create its account's limit refuses", async () => {
		const { tom } = setup(await make(), hostsBackend().backend, true, true, { concurrentSandboxes: 1 });
		await tom.createSandbox({ wait: true });
		await tom.createStickyDisk({ name: "loose", sizeGb: 10 });
		const refused = await failure(
			tom.createSandbox({ type: "microvm", stickyDisks: [{ disk: "loose", path: "/loose" }], autoStopMinutes: null }),
		);
		expect(refused).toMatchObject({ status: 429, reason: "account_limit" });
		expect((await tom.getStickyDisk("loose")).poolId).toBeUndefined();
	});

	it("keeps a sticky disk to its pool: its sandboxes go there, and one in another pool is refused, naming both", async () => {
		const store = await make();
		// A shared host in the default pool, which the stub can't make sandboxes on: a create that goes there fails.
		const other = await hostLike("host_other");
		const { backend } = hostsBackend(() => [other]);
		const { root, tom } = setup(store, backend, true, true);
		const ci = await root.createPool({ name: "ci" });
		await root.listHosts();
		await root.updateHost(STUB_HOST_ID, { draining: true });
		await root.updateHost(STUB_HOST_ID, { pool: ci.id });
		await root.updateHost(STUB_HOST_ID, { draining: false });
		const named = await tom.createStickyDisk({ name: "cache", sizeGb: 10, pool: "ci" });
		expect(named.poolId).toBe(ci.id);
		// Naming no pool, a sandbox with it goes in its pool, not the default.
		const runner = await tom.createSandbox({
			type: "microvm",
			stickyDisks: [{ disk: "cache", path: "/cache" }],
			autoStopMinutes: null,
			wait: true,
		});
		expect(runner.poolId).toBe(ci.id);
		expect((await store.sandboxes.get(runner.id))?.hostId).toBe(STUB_HOST_ID);
		// Naming another: refused before anything is stored, naming both.
		const before = (await store.sandboxes.list()).length;
		const refused = await failure(
			tom.createSandbox({ type: "microvm", pool: "default", stickyDisks: [{ disk: "cache", path: "/cache" }] }),
		);
		expect(refused.code).toBe("unavailable");
		expect(refused.message).toContain("The sticky disk cache is in pool ci, not pool default");
		expect(await store.sandboxes.list()).toHaveLength(before);
		// A disk with no pool gets its first sandbox's, then holds the next to it.
		const loose = await tom.createStickyDisk({ name: "loose", sizeGb: 10 });
		expect(loose.poolId).toBeUndefined();
		await tom.createSandbox({
			type: "microvm",
			pool: "ci",
			stickyDisks: [{ disk: "loose", path: "/loose" }],
			autoStopMinutes: null,
			wait: true,
		});
		expect((await tom.getStickyDisk("loose")).poolId).toBe(ci.id);
		expect((await tom.listStickyDisks()).items.map((disk) => disk.poolId)).toEqual([ci.id, ci.id]);
		// A create refused after its pool was chosen (no host makes the machine it asks for) gives a new disk no pool.
		await tom.createStickyDisk({ name: "untouched", sizeGb: 10 });
		const huge = await failure(
			tom.createSandbox({
				type: "microvm",
				pool: "ci",
				resources: { vcpus: 64, memoryMb: 262_144 },
				stickyDisks: [{ disk: "untouched", path: "/untouched" }],
			}),
		);
		expect(huge.code).not.toBe("internal");
		expect((await tom.getStickyDisk("untouched")).poolId).toBeUndefined();
		// A commit from a sandbox from before pools gives a disk with none its host's pool, and one in another pool is
		// refused, naming both.
		await store.sandboxes.update(runner.id, ({ poolId: _pool, ...rest }) => rest);
		await store.stickyDisks.update(named.id, ({ poolId: _pool, ...rest }) => rest);
		await tom.commitStickyDisk(runner.id, "cache");
		expect((await tom.getStickyDisk("cache")).poolId).toBe(ci.id);
		await store.stickyDisks.update(named.id, (current) => ({ ...current, poolId: firstPoolId(OPERATOR_POOLS) }));
		const commit = await failure(tom.commitStickyDisk(runner.id, "cache"));
		expect(commit.message).toContain("The sticky disk cache is in pool default, not pool ci");
		await store.stickyDisks.update(named.id, (current) => ({ ...current, poolId: ci.id }));
		// Two disks of different pools can't be attached together.
		await tom.createStickyDisk({ name: "elsewhere", sizeGb: 10, pool: "default" });
		const split = await failure(
			tom.createSandbox({
				type: "microvm",
				stickyDisks: [
					{ disk: "cache", path: "/cache" },
					{ disk: "elsewhere", path: "/elsewhere" },
				],
			}),
		);
		expect(split.code).toBe("invalid");
		expect(split.message).toContain("in different pools (ci and default)");
	});

	it("deletes a pool only once no snapshot or sticky disk is left in it, and takes data whose pool went to have none", async () => {
		const store = await make();
		const { backend } = hostsBackend();
		const { root, tom } = setup(store, backend, true, true);
		const ci = await root.createPool({ name: "ci" });
		await root.listHosts();
		const move = async (to: string) => {
			await root.updateHost(STUB_HOST_ID, { draining: true });
			await root.updateHost(STUB_HOST_ID, { pool: to });
			await root.updateHost(STUB_HOST_ID, { draining: false });
		};
		// A snapshot saved in ci, its sandbox gone and its host moved back to the default pool: ci has no hosts, but holds it.
		await move(ci.id);
		const source = await tom.createSandbox({ type: "microvm", pool: "ci", autoStopMinutes: null, wait: true });
		const saved = await tom.saveSnapshot({ name: "golden", sandboxId: source.id });
		await tom.deleteSandbox(source.id);
		await move("default");
		const held = await failure(root.deletePool(ci.id));
		expect(held.code).toBe("conflict");
		expect(held.message).toBe("ci still has a snapshot in it, which are used only in their pool: delete them first");
		await tom.deleteSnapshot(saved.id);
		// A sticky disk named in it holds it too, until it is deleted.
		await tom.createStickyDisk({ name: "cache", sizeGb: 10, pool: ci.id });
		expect((await failure(root.deletePool(ci.id))).message).toContain("ci still has a sticky disk in it");
		await tom.deleteStickyDisk("cache");
		await root.deletePool(ci.id);
		expect((await root.listPools()).items.map((pool) => pool.name)).toEqual(["default"]);

		// One whose pool was deleted under it (a delete racing its create) has none: its next sandbox gives it its own.
		const late = await root.createPool({ name: "late" });
		const disk = await tom.createStickyDisk({ name: "orphan", sizeGb: 10, pool: late.id });
		await store.pools.delete(late.id);
		const attached = await tom.createSandbox({
			type: "microvm",
			stickyDisks: [{ disk: "orphan", path: "/orphan" }],
			autoStopMinutes: null,
			wait: true,
		});
		expect(attached.poolId).toBe(firstPoolId(OPERATOR_POOLS));
		expect((await tom.getStickyDisk(disk.id)).poolId).toBe(firstPoolId(OPERATOR_POOLS));
	});

	it("gives a sticky disk with no pool the pool of one of two sandboxes attaching it at once, refusing the other", async () => {
		const store = await make();
		const other = await hostLike("host_other");
		const { backend } = hostsBackend(() => [other]);
		const { root, tom } = setup(store, backend, true, true);
		const ci = await root.createPool({ name: "ci" });
		await root.listHosts();
		await root.updateHost(STUB_HOST_ID, { draining: true });
		await root.updateHost(STUB_HOST_ID, { pool: ci.id });
		await root.updateHost(STUB_HOST_ID, { draining: false });
		await tom.createStickyDisk({ name: "cache", sizeGb: 10 });
		const attach = (pool: string) =>
			tom.createSandbox({ type: "microvm", pool, stickyDisks: [{ disk: "cache", path: "/cache" }] });
		const [one, two] = await Promise.allSettled([attach("ci"), attach("default")]);
		const made = [one, two].filter((result) => result.status === "fulfilled");
		const refused = [one, two].filter((result) => result.status === "rejected");
		expect(made).toHaveLength(1);
		expect(refused).toHaveLength(1);
		const [winner] = made;
		const disk = (await tom.getStickyDisk("cache")).poolId;
		expect(winner?.status === "fulfilled" ? winner.value.poolId : undefined).toBe(disk);
		expect(String(refused[0]?.status === "rejected" ? refused[0].reason : "")).toContain(
			"The sticky disk cache is in pool",
		);
		// The one refused leaves no sandbox behind.
		expect(await store.sandboxes.list()).toHaveLength(1);
	});

	it("gives a sticky disk no pool when the create attaching it is refused as its account decides its deletion", async () => {
		const store = await make();
		const other = await hostLike("host_other");
		const { backend } = hostsBackend(() => [other]);
		// The deletion begins to decide just as the sandbox is stored.
		let deciding = false;
		const { root, tom } = setup(
			{
				...store,
				insertSandboxesWithinLimit: async (sandboxes, accountId, ...rest) => {
					if (deciding) await store.accounts.update(accountId, (each) => ({ ...each, closingAt: 1 }));
					return store.insertSandboxesWithinLimit(sandboxes, accountId, ...rest);
				},
			},
			backend,
			true,
			true,
		);
		const ci = await root.createPool({ name: "ci" });
		await root.listHosts();
		await root.updateHost("host_other", { draining: true });
		await root.updateHost("host_other", { pool: ci.id });
		await root.updateHost("host_other", { draining: false });
		const { id: account } = await tom.createOrganisation({ name: "Acme" });
		const disk = await tom.createStickyDisk({ account, name: "cache", sizeGb: 10 });
		const attach = (pool: string) =>
			tom.createSandbox({ account, type: "microvm", pool, stickyDisks: [{ disk: "cache", path: "/cache" }] });
		deciding = true;
		expect((await failure(attach("ci"))).code).toBe("conflict");
		deciding = false;
		expect(await store.sandboxes.list()).toEqual([]);
		// The deletion was refused after all: the disk is still free to go in any pool.
		await store.accounts.update(account, ({ closingAt: _closing, ...each }) => each);
		expect((await store.stickyDisks.get(disk.id))?.poolId).toBeUndefined();
		const made = await attach("default");
		expect((await store.stickyDisks.get(disk.id))?.poolId).toBe(made.poolId);
	});

	it("offers the shapes of the pool a create would go in", async () => {
		const store = await make();
		const big = {
			...(await hostLike("host_ci")),
			sizes: [{ name: "xlarge" as const, vcpus: 32, memoryMb: 65_536, diskGb: 100 }],
		};
		const { backend } = hostsBackend(() => [big]);
		const { root, tom } = setup(store, backend);
		await root.createPool({ name: "ci" });
		await root.listHosts();
		await root.updateHost("host_ci", { draining: true });
		await root.updateHost("host_ci", { pool: "ci" });
		await root.updateHost("host_ci", { draining: false });
		const names = (shapes: Awaited<ReturnType<typeof tom.getSandboxShapes>>) =>
			(shapes.microvm?.presets ?? []).map((preset) => preset.name);
		expect((await tom.getSandboxShapes()).microvm?.presets).not.toContainEqual(expect.objectContaining({ vcpus: 32 }));
		expect(names(await tom.getSandboxShapes({ pool: "ci" }))).toEqual(["xlarge"]);
		// And of its hosts, those with the labels a create would ask for.
		await root.updateHost("host_ci", { labels: { site: "home", tier: "big" } });
		expect(names(await tom.getSandboxShapes({ pool: "ci", hostLabel: { site: "home" } }))).toEqual(["xlarge"]);
		const away = await tom.getSandboxShapes({ pool: "ci", hostLabel: { site: "home", tier: "small" } });
		expect(away.microvm).toBeUndefined();
	});

	it("makes a create of type auto what its pool's hosts run, as the shapes there say", async () => {
		const store = await make();
		const isolates = { ...(await hostLike("host_ci")), tiers: ["isolate" as const] };
		const { backend } = hostsBackend(() => [isolates]);
		const { root, tom } = setup(store, backend);
		await root.createPool({ name: "ci" });
		await root.listHosts();
		await root.updateHost("host_ci", { draining: true });
		await root.updateHost("host_ci", { pool: "ci" });
		await root.updateHost("host_ci", { draining: false });
		for (const [asked, type] of [
			[{}, "microvm"],
			[{ pool: "ci" }, "isolate"],
		] as const) {
			expect((await tom.getSandboxShapes(asked)).microvm === undefined).toBe(type === "isolate");
			const made = await tom.createSandbox({ ...asked, type: "auto" }, { idempotencyKey: `auto-${type}` });
			expect(made.type).toBe(type);
			// Kept as what it is, never as `auto`, and a retry with its key is told the same.
			expect((await store.sandboxes.get(made.id))?.type).toBe(type);
			const again = await tom.createSandbox({ ...asked, type: "auto" }, { idempotencyKey: `auto-${type}` });
			expect(again).toEqual(made);
		}
		// One that says nothing is an isolate, as ever.
		expect((await tom.createSandbox({})).type).toBe("isolate");
	});

	it("deletes an account's pools with the account", async () => {
		const store = await make();
		const { backend } = hostsBackend();
		const { api, tom } = setup(store, backend);
		const org = await tom.createOrganisation({ name: "Acme" });
		await tom.createAccountPool({ account: org.id, name: "ci" });
		expect(await store.pools.list({ owner: org.id })).toHaveLength(2);
		await tom.deleteOrganisation(org.id);
		await api.service.idle();
		expect(await store.pools.list({ owner: org.id })).toEqual([]);
	});
});
