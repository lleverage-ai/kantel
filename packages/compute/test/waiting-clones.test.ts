// The clones of an environment attached to a running sandbox, which wait for its host to have the rules it was given
// with: made once by whichever gateway finds them in force, whatever becomes of the one the attach came to.
import { createKantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { nodeSqliteDatabase, pgliteDatabase, type TestDatabaseKind } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecResult, SandboxBackend } from "../src/backend.ts";
import { CLONE_CLAIM_MS, CLONE_TIMEOUT_MS, WAITING_SWEPT_MS } from "../src/environments/waiting-clones.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { policyUpdates } from "./whole.ts";

const AWAY = new KantelError("unavailable", "The host is away");
const CLONED: ExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
const REFUSED: ExecResult = { ...CLONED, exitCode: 128, stderr: "fatal: Authentication failed" };

const closers: (() => Promise<unknown>)[] = [];
/** The answers no gateway heard (`unheard`), which one that closes waits for. */
const answers: (() => void)[] = [];
afterEach(async () => {
	for (const answer of answers.splice(0)) answer();
	for (const close of closers.splice(0).reverse()) await close();
});

const sql = async (kind: TestDatabaseKind): Promise<ComputeStore> => {
	const database = await kind.open();
	closers.push(() => database.close());
	await migrateComputeStore(database.driver);
	return createSqlComputeStore(database.driver);
};
const STORES: readonly (readonly [string, () => Promise<ComputeStore>])[] = [
	["in memory", async () => createMemoryStore()],
	["in SQLite", () => sql(nodeSqliteDatabase)],
	["in Postgres", () => sql(pgliteDatabase)],
];
const timeout = pgliteDatabase.testTimeoutMs === undefined ? {} : { timeout: pgliteDatabase.testTimeoutMs };

/** What a gateway waits for and never hears, until the test ends: it has gone. */
const unheard = <T>(answer: T): Promise<T> =>
	new Promise((resolve) => {
		answers.push(() => resolve(answer));
	});

/** How a gateway's calls to the one host they share are answered. */
interface Host {
	egress: (taken: () => void) => Promise<void>;
	clone: (repo: string) => Promise<ExecResult>;
}

/** A running sandbox with no environment, one to attach, and gateways on one store. */
async function setup(open: () => Promise<ComputeStore>, repos = ["app"]) {
	const clock = { at: Date.UTC(2026, 0, 1) };
	const store = await open();
	const stub = createStubBackend({ now: () => clock.at });
	const clones: string[] = [];
	const wakes: number[] = [];
	const gateway = (given: Partial<Host> = {}) => {
		const host: Host = { egress: async () => undefined, clone: async () => CLONED, ...given };
		const backend: SandboxBackend = {
			...stub,
			policyUpdates: policyUpdates({
				egress: (_id, _egress, _revision, taken = () => undefined) => host.egress(taken),
			}),
			exec: async (id, request) => {
				const repo = / clone .*acme\/(\w+)'/.exec(request.command)?.[1];
				if (repo === undefined) return stub.exec(id, request);
				clones.push(repo);
				return host.clone(repo);
			},
		};
		const api: ComputeApi = createComputeApi({
			store,
			backend,
			secretsKey: Buffer.alloc(32, 7).toString("base64"),
			now: () => clock.at,
			duties: { mode: "alarm", wakeAt: (at) => void wakes.push(at) },
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: true }),
		});
		closers.push(() => api.close());
		const tom = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tom",
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
		const sweep = async () => {
			const next = await api.service.sweep();
			await api.service.idle();
			return next;
		};
		return { api, tom, host, sweep };
	};
	const first = gateway();
	const environment = await first.tom.createEnvironment({ name: "code" });
	await first.tom.putEnvironmentRepos(environment.id, {
		repos: repos.map((name) => ({ url: `https://github.com/acme/${name}` })),
	});
	const { id } = await first.tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
	await first.api.service.idle();
	clock.at += 1_000;
	const record = async () => store.sandboxes.get(id);
	return {
		...{ store, clock, clones, wakes, gateway, first, id, record },
		attach: () => first.tom.attachSandboxEnvironment(id, { environment: "code" }),
		/** What the sandbox's page is told of the environment's set-up. */
		said: async () => {
			const env = (await first.tom.listSandboxEnvironments(id)).environments.find(({ name }) => name === "code");
			return env?.pending !== true ? "done" : env.pendingUntilStart === true ? "on next start" : "under way";
		},
		pending: async () => (await record())?.pendingProvision?.map(({ kind }) => kind) ?? [],
		inForce: async () => {
			const sandbox = await record();
			return sandbox?.egressRevision !== undefined && sandbox.egressApplied === sandbox.egressRevision;
		},
	};
}

describe.each(STORES)("a clone that waits for its sandbox's rules, %s", timeout, (_name, open) => {
	it("is made by the gateway that delivers them, where the one it was asked of went first", async () => {
		const { first, attach, gateway, clones, pending } = await setup(open);
		first.host.egress = () => unheard(undefined);
		await attach();
		expect(clones).toEqual([]);
		await gateway().sweep();
		expect(clones).toEqual(["app"]);
		expect(await pending()).toEqual([]);
	});

	it("is made by another once the claim of the one that went after delivering them has run out", async () => {
		const { clock, first, attach, gateway, clones, pending, inForce, wakes } = await setup(open);
		// Its host has them, and it hears no more: neither its guest's answer nor what it would have cloned.
		const gone = unheard(undefined);
		first.host.egress = (taken) => {
			taken();
			return gone;
		};
		await attach();
		await vi.waitFor(async () => expect(await inForce()).toBe(true));
		const lapses = clock.at + CLONE_CLAIM_MS;
		expect(wakes).toContain(lapses);
		const other = gateway();
		// Left to it until then, when the deployment is to wake.
		expect(await other.sweep()).toBe(lapses);
		expect(clones).toEqual([]);
		clock.at = lapses;
		await Promise.all([other.sweep(), gateway().sweep()]);
		expect(clones).toEqual(["app"]);
		expect(await pending()).toEqual([]);
	});

	it("is made again where its gateway went as it cloned, and once only", async () => {
		const { clock, first, attach, gateway, clones, pending } = await setup(open);
		let late = (_: ExecResult) => {};
		first.host.clone = () => new Promise((resolve) => (late = resolve));
		await attach();
		await vi.waitFor(() => expect(clones).toEqual(["app"]));
		const other = gateway({ clone: async () => REFUSED });
		clock.at += CLONE_TIMEOUT_MS;
		await other.sweep();
		expect(clones).toHaveLength(1);
		clock.at += CLONE_CLAIM_MS;
		await other.sweep();
		// It can't say that the guest trusted the rules, so what failed is the next start's, and no sweep's.
		expect(clones).toHaveLength(2);
		expect(await pending()).toEqual(["repos"]);
		clock.at += CLONE_CLAIM_MS;
		await other.sweep();
		expect(clones).toHaveLength(2);
		late(CLONED);
		await first.api.service.idle();
		expect(await pending()).toEqual([]);
	});

	it("is still found where its host had them only after hours away, and the gateway that sent them went", async () => {
		const { clock, first, attach, gateway, clones, inForce } = await setup(open);
		first.host.egress = async () => Promise.reject(AWAY);
		await attach();
		await first.api.service.idle();
		clock.at += 5 * WAITING_SWEPT_MS;
		const gone = unheard(undefined);
		const second = gateway({
			egress: (taken) => {
				taken();
				return gone;
			},
		});
		await second.api.service.sweepHost(STUB_HOST_ID);
		await vi.waitFor(async () => expect(await inForce()).toBe(true));
		clock.at += CLONE_CLAIM_MS;
		await gateway().sweep();
		expect(clones).toEqual(["app"]);
	});

	it("is said to wait for the next start once it failed for want of them, and is under way again then", async () => {
		const { first, attach, said, id } = await setup(open);
		first.host.egress = async (taken) => {
			taken();
			// Its guest fails only once what its host took is recorded.
			await new Promise((resolve) => setTimeout(resolve, 20));
			throw AWAY;
		};
		const asked: string[] = [];
		first.host.clone = async () => {
			asked.push(await said());
			return REFUSED;
		};
		await attach();
		await first.api.service.idle();
		expect([...asked, await said()]).toEqual(["under way", "on next start"]);
		await first.tom.stopSandbox(id, { wait: true });
		expect(await said()).toBe("under way");
		first.host.egress = async () => undefined;
		await first.tom.startSandbox(id, { wait: true });
		await first.api.service.idle();
		expect([asked.at(-1), await said()]).toEqual(["under way", "done"]);
	});

	it("numbers no rules anew for a sandbox whose stop has begun since they were read", async () => {
		const { clock, store, first, attach, gateway, id, record } = await setup(open);
		first.host.egress = async () => Promise.reject(AWAY);
		await attach();
		await first.api.service.idle();
		clock.at += 5 * WAITING_SWEPT_MS;
		const claimed = (await record())?.egressRevision;
		const read = store.sandboxes.get.bind(store.sandboxes);
		const between = vi.spyOn(store.sandboxes, "get").mockImplementationOnce(async (asked) => {
			const before = await read(asked);
			await store.sandboxes.update(id, (current) => ({ ...current, state: "stopping", stopClaimedAt: clock.at }));
			return before;
		});
		const second = gateway();
		await second.api.service.sweepHost(STUB_HOST_ID);
		await second.api.service.idle();
		expect(between).toHaveBeenCalledWith(id);
		expect(await record()).toMatchObject({ state: "stopping", egressRevision: claimed });
	});

	it("is numbered past its sandbox's start, which a gateway whose clock is ahead gave it", async () => {
		const { clock, store, attach, id, record } = await setup(open);
		await store.sandboxes.update(id, (current) => ({ ...current, startedAt: clock.at + 10_000 }));
		await attach();
		const { egressRevision = 0, startedAt = 0 } = (await record()) ?? {};
		expect(egressRevision).toBeGreaterThan(startedAt);
	});

	it("keeps its claim for as long as several take", async () => {
		const { clock, first, attach, gateway, clones, pending } = await setup(open, ["one", "two", "three"]);
		const other = gateway();
		first.host.clone = async () => {
			clock.at += CLONE_TIMEOUT_MS;
			await other.sweep();
			return CLONED;
		};
		await attach();
		await first.api.service.idle();
		expect(clones).toEqual(["one", "two", "three"]);
		expect(await pending()).toEqual([]);
	});

	it.each([
		["is detached as the first of several is made", async (at: { detach: () => Promise<unknown> }) => at.detach()],
		[
			"is another gateway's by then, this one's claim having run out",
			async (at: { take: () => Promise<unknown> }) => at.take(),
		],
	] as const)("is made no further once it %s", async (_what, lose) => {
		const { clock, store, first, attach, clones, id } = await setup(open, ["one", "two", "three"]);
		const environmentId = (await first.tom.listEnvironments()).items[0]?.id ?? "";
		const detach = () => first.tom.detachSandboxEnvironment(id, environmentId);
		const take = () =>
			store.sandboxes.update(id, (current) => ({
				...current,
				pendingProvision: current.pendingProvision?.map((work) =>
					work.waits === undefined
						? work
						: { ...work, waits: { ...work.waits, claim: { by: "psu_other", until: clock.at + CLONE_CLAIM_MS } } },
				),
			}));
		first.host.clone = async () => {
			clock.at += CLONE_TIMEOUT_MS;
			await lose({ detach, take });
			return CLONED;
		};
		await attach();
		await first.api.service.idle();
		expect(clones).toEqual(["one"]);
	});

	it("is the next start's where the sandbox stops meanwhile, and nobody's where it goes", async () => {
		const { clock, first, attach, gateway, clones, pending, id } = await setup(open);
		first.host.egress = async () => Promise.reject(AWAY);
		await attach();
		await first.api.service.idle();
		await first.tom.stopSandbox(id, { wait: true });
		const other = gateway();
		clock.at += CLONE_CLAIM_MS;
		await other.sweep();
		expect(clones).toEqual([]);
		expect(await pending()).toEqual(["repos"]);
		await other.tom.startSandbox(id, { wait: true });
		await other.sweep();
		expect(clones).toEqual(["app"]);
		expect(await pending()).toEqual([]);

		await first.tom.detachSandboxEnvironment(id, (await first.tom.listEnvironments()).items[0]?.id ?? "");
		await attach();
		await first.api.service.idle();
		await first.tom.deleteSandbox(id);
		clock.at += CLONE_CLAIM_MS;
		await other.sweep();
		expect(clones).toEqual(["app"]);
	});

	it("is looked for only on sandboxes whose rules changed lately, since they started", async () => {
		const { clock, store, first, attach, gateway, id } = await setup(open);
		await first.tom.createSandbox({ type: "microvm", environment: "code", autoStopMinutes: null, wait: true });
		await attach();
		await first.api.service.idle();
		const list = vi.spyOn(store.sandboxes, "list");
		const read = async () => {
			list.mockClear();
			await gateway().sweep();
			return (await Promise.all(list.mock.results.map(({ value }) => value))).flat().map((sandbox) => sandbox.id);
		};
		expect(await read()).toEqual([id]);
		clock.at += WAITING_SWEPT_MS;
		expect(await read()).toEqual([]);
	});
});
