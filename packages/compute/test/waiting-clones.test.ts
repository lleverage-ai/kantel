// The clones of an environment attached to a running sandbox, which wait for its host to have the rules it was given
// with: made once by whichever gateway finds them in force, whatever becomes of the one the attach came to. And the files
// and clones a sandbox is given or starts with, whose gateway goes at each step of them.
import { createKantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { nodeSqliteDatabase, pgliteDatabase, type TestDatabaseKind } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecResult, SandboxBackend } from "../src/backend.ts";
import { CLONE_LEASE_MS, CLONE_TIMEOUT_MS, SET_UP_LEASE_MS } from "../src/environments/pending-set-up.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { policyUpdates } from "./whole.ts";

const HOUR = 60 * 60_000;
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
	write: () => Promise<void>;
	/** After a file is written, before the gateway hears of it. */
	wrote: () => Promise<void>;
}

/** A running sandbox with no environment, one to attach, and gateways on one store. */
async function setup(open: () => Promise<ComputeStore>, repos = ["app"]) {
	const clock = { at: Date.UTC(2026, 0, 1) };
	const store = await open();
	const stub = createStubBackend({ now: () => clock.at });
	const clones: string[] = [];
	const wakes: number[] = [];
	/** The piece of set-up that last wrote each path, which the host keeps with the sandbox (`fencedWrite` in env.go). */
	const pieces = new Map<string, string | undefined>();
	const gateway = (given: Partial<Host> = {}, key = 7) => {
		const host: Host = {
			egress: async () => undefined,
			clone: async () => CLONED,
			write: async () => undefined,
			wrote: async () => undefined,
			...given,
		};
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
			writeFile: async (id, path, content, mode, options) => {
				if (options?.fence === undefined) return stub.writeFile(id, path, content, mode, options);
				await host.write();
				const key = `${id} ${path}`;
				const entry = { name: path, path, kind: "file" as const, size: content.length, modifiedAt: clock.at };
				if (options.piece !== undefined && pieces.get(key) === options.piece) return entry;
				await stub.writeFile(id, path, content, mode, options);
				pieces.set(key, options.piece);
				await host.wrote();
				return entry;
			},
		};
		const api: ComputeApi = createComputeApi({
			store,
			backend,
			secretsKey: Buffer.alloc(32, key).toString("base64"),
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
		said: async (of = id) => {
			const env = (await first.tom.listSandboxEnvironments(of)).environments.find(({ name }) => name === "code");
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
		const lapses = clock.at + CLONE_LEASE_MS;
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
		clock.at += CLONE_LEASE_MS;
		await other.sweep();
		// It can't say that the guest trusted the rules, so what failed is the next start's, and no sweep's.
		expect(clones).toHaveLength(2);
		expect(await pending()).toEqual(["repos"]);
		clock.at += CLONE_LEASE_MS;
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
		clock.at += 5 * HOUR;
		const gone = unheard(undefined);
		const second = gateway({
			egress: (taken) => {
				taken();
				return gone;
			},
		});
		await second.api.service.sweepHost(STUB_HOST_ID);
		await vi.waitFor(async () => expect(await inForce()).toBe(true));
		clock.at += CLONE_LEASE_MS;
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
		["is detached as the first of several is made", "detach", CLONE_TIMEOUT_MS],
		["is detached as the first of several is made, in no time", "detach", 0],
		["is another gateway's by then, this one's claim having run out", "take", CLONE_TIMEOUT_MS],
	] as const)("is made no further once it %s", async (_what, lose, took) => {
		const { clock, store, first, attach, clones, id } = await setup(open, ["one", "two", "three"]);
		const environmentId = (await first.tom.listEnvironments()).items[0]?.id ?? "";
		const detach = () => first.tom.detachSandboxEnvironment(id, environmentId);
		const take = () =>
			store.sandboxes.update(id, (current) => ({
				...current,
				pendingProvision: current.pendingProvision?.map((work) =>
					work.kind !== "repos" || work.waits === undefined
						? work
						: { ...work, waits: { ...work.waits, claim: { by: "psu_other", until: clock.at + CLONE_LEASE_MS } } },
				),
			}));
		first.host.clone = async () => {
			clock.at += took;
			await { detach, take }[lose]();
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
		clock.at += CLONE_LEASE_MS;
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
		clock.at += CLONE_LEASE_MS;
		await other.sweep();
		expect(clones).toEqual(["app"]);
	});

	it("is found however long no gateway was there to look", async () => {
		const { clock, first, attach, gateway, clones, inForce } = await setup(open);
		const gone = unheard(undefined);
		first.host.egress = (taken) => {
			taken();
			return gone;
		};
		await attach();
		await vi.waitFor(async () => expect(await inForce()).toBe(true));
		clock.at += 30 * HOUR;
		await gateway().sweep();
		expect(clones).toEqual(["app"]);
	});

	it("is looked for once in a run with none, until its rules change, and at each sweep while there is one", async () => {
		const { store, first, attach, gateway, id } = await setup(open);
		const box = { type: "microvm", environment: "code", autoStopMinutes: null, wait: true } as const;
		const { id: made } = await first.tom.createSandbox(box);
		const looks = vi.spyOn(store, "sandboxesSetUp");
		const other = gateway({ egress: async () => Promise.reject(AWAY) });
		const read = async () => {
			looks.mockClear();
			await other.sweep();
			return looks.mock.calls.flatMap(([ids]) => ids);
		};
		expect([await read(), await read()]).toEqual([[made], []]);
		await attach();
		await first.api.service.idle();
		expect([await read(), await read()]).toEqual([[id], []]);
		first.host.egress = async () => Promise.reject(AWAY);
		await first.tom.detachSandboxEnvironment(id, (await first.tom.listEnvironments()).items[0]?.id ?? "");
		await attach();
		await first.api.service.idle();
		expect([await read(), await read()]).toEqual([[id], [id]]);
	});
});

describe.each(STORES)("files given to a running sandbox, %s", timeout, (_name, open) => {
	/** Attached by a gateway that goes before it has written them. */
	async function abandoned() {
		const given = await setup(open, []);
		const environmentId = (await given.first.tom.listEnvironments()).items[0]?.id ?? "";
		await given.first.tom.setEnvironmentFile(environmentId, { path: ".npmrc", content: "registry=code\n" });
		given.first.host.write = () => unheard(undefined);
		await given.attach();
		return given;
	}

	it("are written by another gateway once the one that gave them has had its time", async () => {
		const { clock, gateway, said, wakes, first, id } = await abandoned();
		const late = clock.at + SET_UP_LEASE_MS;
		expect(wakes).toContain(late);
		const other = gateway();
		expect(await other.sweep()).toBe(late);
		expect(await said()).toBe("under way");
		clock.at = late;
		await other.sweep();
		expect(await said()).toBe("done");
		expect((await other.tom.readFile(id, { path: ".npmrc" })).content).toBe("registry=code\n");
		first.host.write = async () => undefined;
	});

	it.each(["detached", "deleted"] as const)(
		"are written no further once their environment is %s by another gateway",
		async (how) => {
			const { first, attach, gateway, id, pending } = await setup(open, []);
			const environmentId = (await first.tom.listEnvironments()).items[0]?.id ?? "";
			for (const path of [".one", ".two"]) await first.tom.setEnvironmentFile(environmentId, { path, content: path });
			const other = gateway();
			const writes: string[] = [];
			first.host.wrote = async () => {
				writes.push("written");
				if (how === "detached") await other.tom.detachSandboxEnvironment(id, environmentId);
				else await other.tom.deleteEnvironment(environmentId);
				await other.api.service.idle();
			};
			await attach();
			await first.api.service.idle();
			expect(writes).toHaveLength(1);
			expect(await pending()).toEqual([]);
			await other.sweep();
			await expect(other.tom.readFile(id, { path: ".two" })).rejects.toMatchObject({ code: "not_found" });
		},
	);

	it("that a move gave it are another environment's again once the one moved is detached part way", async () => {
		const { clock, first, attach, gateway, id, pending } = await setup(open, []);
		const code = (await first.tom.listEnvironments()).items[0]?.id ?? "";
		const over = (await first.tom.createEnvironment({ name: "over" })).id;
		for (const path of [".one", ".two"]) {
			await first.tom.setEnvironmentFile(code, { path, content: "code's" });
			await first.tom.setEnvironmentFile(over, { path, content: "over's" });
		}
		await attach();
		await first.tom.attachSandboxEnvironment(id, { environment: "over" });
		await first.api.service.idle();
		const other = gateway();
		let detached = false;
		first.host.wrote = async () => {
			if (detached) return;
			detached = true;
			await other.tom.detachSandboxEnvironment(id, code);
		};
		// Now the last, so its files win.
		await attach();
		await first.api.service.idle();
		const read = async (path: string) => (await other.tom.readFile(id, { path })).content;
		expect([detached, await read(".one"), await read(".two")]).toEqual([true, "code's", "over's"]);
		expect(await pending()).toEqual(["paths"]);
		await other.tom.writeFile(id, { path: ".two", content: "changed since" });
		clock.at += SET_UP_LEASE_MS;
		await other.sweep();
		// Written once more, as whoever wins it now, and the one the detach found written is left.
		expect([await read(".one"), await read(".two")]).toEqual(["code's", "over's"]);
		expect(await pending()).toEqual([]);
	});

	it("are still found where a sweep read their sandbox as a stop that was undone was under way", async () => {
		const { clock, store, gateway, said, id } = await abandoned();
		const look = store.sandboxesSetUp.bind(store);
		const state = (to: "running" | "stopping") =>
			store.sandboxes.update(id, (current) => ({ ...current, state: to, stopClaimedAt: clock.at }));
		const between = vi.spyOn(store, "sandboxesSetUp").mockImplementation(async (ids) => {
			await state("stopping");
			const read = await look(ids);
			await state("running");
			return read;
		});
		const other = gateway();
		await other.sweep();
		expect(between).toHaveBeenCalled();
		between.mockImplementation(look);
		clock.at += SET_UP_LEASE_MS;
		await other.sweep();
		expect(await said()).toBe("done");
	});

	it("are said to wait for the next start once another couldn't write them either, which no sweep tries again", async () => {
		const { clock, gateway, said } = await abandoned();
		const writes: string[] = [];
		const other = gateway({
			write: async () => {
				writes.push("tried");
				throw AWAY;
			},
		});
		clock.at += SET_UP_LEASE_MS;
		await other.sweep();
		expect(await said()).toBe("on next start");
		clock.at += HOUR;
		await other.sweep();
		expect(writes).toEqual(["tried"]);
	});
});

describe.each(STORES)("what a sandbox starts with, %s", timeout, (_name, open) => {
	const box = { type: "microvm", environment: "code", autoStopMinutes: null } as const;

	/** An environment with `files`, and the calls of a gateway that goes as a sandbox's start is published, before its set-up. */
	async function given(files: readonly string[], repos: string[] = []) {
		const made = await setup(open, repos);
		const environmentId = (await made.first.tom.listEnvironments()).items[0]?.id ?? "";
		for (const path of files) {
			await made.first.tom.setEnvironmentFile(environmentId, { path, content: `first ${path}` });
		}
		const { sandboxes } = made.store;
		const startedAt = async (id: string) => (await sandboxes.get(id))?.startedAt ?? 0;
		return {
			...made,
			startedAt,
			async goneOnceRunning(start: () => Promise<{ id: string }>) {
				const update = sandboxes.update.bind(sandboxes);
				const spy = vi
					.spyOn(sandboxes, "update")
					.mockImplementation(async (id, ...rest) =>
						(await sandboxes.get(id))?.state === "running" ? unheard(undefined) : update(id, ...rest),
					);
				const { id } = await start();
				await vi.waitFor(async () => expect((await sandboxes.get(id))?.state).toBe("running"));
				await vi.waitFor(() => expect(spy.mock.results.length).toBeGreaterThan(1));
				await new Promise((resolve) => setTimeout(resolve, 20));
				spy.mockRestore();
				return id;
			},
			pieces: async (id: string) => (await sandboxes.get(id))?.pendingProvision ?? [],
		};
	}

	it("are written by another gateway where its own went as soon as it ran, made or started again", async () => {
		const { clock, first, gateway, goneOnceRunning, startedAt, wakes, pieces } = await given([".npmrc"]);
		const made = await goneOnceRunning(() => first.tom.createSandbox(box));
		const second = gateway();
		const late = (await startedAt(made)) + SET_UP_LEASE_MS;
		expect(wakes).toContain(late);
		expect(await second.sweep()).toBe(late);
		clock.at = late;
		await second.sweep();
		expect((await second.tom.readFile(made, { path: ".npmrc" })).content).toBe("first .npmrc");
		expect(await pieces(made)).toEqual([]);

		// A run later, which the same gateway had found owed nothing before.
		const { id } = await second.tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		await second.sweep();
		await second.tom.stopSandbox(id, { wait: true });
		await second.tom.attachSandboxEnvironment(id, { environment: "code" });
		await goneOnceRunning(() => gateway().tom.startSandbox(id));
		await second.sweep();
		clock.at = (await startedAt(id)) + SET_UP_LEASE_MS;
		await second.sweep();
		expect((await second.tom.readFile(id, { path: ".npmrc" })).content).toBe("first .npmrc");
	});

	it("are left to a set-up that is at its repositories, for as long as those may take", async () => {
		const { clock, first, gateway } = await given([".npmrc"], ["one", "two"]);
		const writes: string[] = [];
		const other = gateway({ write: async () => void writes.push("again") });
		first.host.clone = async () => {
			clock.at += CLONE_TIMEOUT_MS - 1;
			await other.sweep();
			return CLONED;
		};
		await first.tom.createSandbox({ ...box, wait: true });
		await first.api.service.idle();
		expect(writes).toEqual([]);
	});

	it("aren't written over what was made of them since, where their gateway goes as it clones", async () => {
		const { clock, first, gateway, clones } = await given([".npmrc"], ["app"]);
		first.host.clone = () => unheard(CLONED);
		const { id } = await first.tom.createSandbox(box);
		await vi.waitFor(() => expect(clones).toEqual(["app"]));
		const other = gateway();
		await other.tom.writeFile(id, { path: ".npmrc", content: "changed since" });
		clock.at += HOUR;
		await other.sweep();
		expect((await other.tom.readFile(id, { path: ".npmrc" })).content).toBe("changed since");
	});

	it("aren't written over what was made of them since, where their gateway went before it could record them", async () => {
		const { clock, first, gateway, pieces } = await given([".npmrc", ".second"]);
		let wrote = 0;
		first.host.wrote = () => (++wrote === 2 ? unheard(undefined) : Promise.resolve());
		const { id } = await first.tom.createSandbox(box);
		await vi.waitFor(() => expect(wrote).toBe(2));
		const other = gateway();
		for (const path of [".npmrc", ".second"]) await other.tom.writeFile(id, { path, content: "changed since" });
		clock.at += SET_UP_LEASE_MS;
		await other.sweep();
		for (const path of [".npmrc", ".second"]) {
			expect((await other.tom.readFile(id, { path })).content).toBe("changed since");
		}
		expect(await pieces(id)).toEqual([]);
	});

	it("are written soon by another where their gateway went as it began, however many repositories were to follow", async () => {
		const { clock, first, gateway, pieces } = await given([".npmrc"], ["one", "two"]);
		let asked = 0;
		first.host.write = () => {
			asked++;
			return unheard(undefined);
		};
		const { id } = await first.tom.createSandbox(box);
		await vi.waitFor(() => expect(asked).toBe(1));
		const other = gateway();
		clock.at += SET_UP_LEASE_MS;
		await other.sweep();
		expect((await other.tom.readFile(id, { path: ".npmrc" })).content).toBe("first .npmrc");
		expect((await pieces(id)).map(({ kind }) => kind)).toEqual(["repos"]);
	});

	it("are written at the next start where they couldn't be decrypted, and the others left as they are", async () => {
		const { first, gateway, pieces } = await given([".npmrc"]);
		// Its deployment's key was changed, and one of the two files saved since.
		const changed = gateway({}, 8);
		const environmentId = (await first.tom.listEnvironments()).items[0]?.id ?? "";
		await changed.tom.setEnvironmentFile(environmentId, { path: ".later", content: "later" });
		const { id } = await changed.tom.createSandbox({ ...box, wait: true });
		await changed.api.service.idle();
		const read = async (path: string) => (await first.tom.readFile(id, { path })).content;
		expect(await read(".later")).toBe("later");
		await expect(read(".npmrc")).rejects.toMatchObject({ code: "not_found" });
		const { items } = await first.tom.listEvents({ sandboxId: id, type: "sandbox.degraded" });
		expect(items.map(({ data }) => data.reason)).toEqual([
			expect.stringMatching(/\.npmrc wasn't written: .*next time the sandbox starts$/),
		]);
		expect(await pieces(id)).toHaveLength(1);

		await first.tom.writeFile(id, { path: ".later", content: "changed since" });
		await first.tom.stopSandbox(id, { wait: true });
		await first.tom.startSandbox(id, { wait: true });
		await first.api.service.idle();
		expect([await read(".npmrc"), await read(".later")]).toEqual(["first .npmrc", "changed since"]);
		expect(await pieces(id)).toEqual([]);
	});

	it("has its repositories cloned by another where its gateway went as it cloned, as its caller authorised them", async () => {
		const { clock, first, gateway, clones, pieces, said, wakes } = await given([], ["one", "two"]);
		first.host.clone = async () => (clones.length === 2 ? unheard(CLONED) : CLONED);
		const { id } = await first.tom.createSandbox(box);
		await vi.waitFor(() => expect(clones).toEqual(["one", "two"]));
		// Its environment's since are another start's.
		const environmentId = (await first.tom.listEnvironments()).items[0]?.id ?? "";
		await first.tom.putEnvironmentRepos(environmentId, { repos: [{ url: "https://github.com/acme/later" }] });
		const other = gateway();
		const lapses = clock.at + CLONE_LEASE_MS;
		expect(wakes).toContain(lapses);
		expect(await other.sweep()).toBe(lapses);
		expect([await said(id), clones.length]).toEqual(["under way", 2]);
		clock.at = lapses;
		await Promise.all([other.sweep(), gateway().sweep()]);
		expect(clones).toEqual(["one", "two", "one", "two"]);
		expect([await said(id), await pieces(id)]).toEqual(["done", []]);
	});

	it("says its repositories wait for its next start once another gateway couldn't clone them either", async () => {
		const { clock, first, gateway, clones, said } = await given([], ["app"]);
		first.host.clone = () => unheard(CLONED);
		const { id } = await first.tom.createSandbox(box);
		await vi.waitFor(() => expect(clones).toEqual(["app"]));
		const other = gateway({ clone: async () => REFUSED });
		clock.at += CLONE_LEASE_MS;
		await other.sweep();
		clock.at += HOUR;
		await other.sweep();
		expect([await said(id), clones]).toEqual(["on next start", ["app", "app"]]);
	});

	it("says its repositories wait for its next start where its gateway went before it could say which they were", async () => {
		const { clock, first, gateway, clones, goneOnceRunning, startedAt, said, pieces } = await given([], ["app"]);
		const id = await goneOnceRunning(() => first.tom.createSandbox(box));
		const other = gateway();
		await other.sweep();
		expect(await said(id)).toBe("under way");
		clock.at = (await startedAt(id)) + SET_UP_LEASE_MS;
		await other.sweep();
		expect([await said(id), clones]).toEqual(["on next start", []]);
		await other.tom.stopSandbox(id, { wait: true });
		await other.tom.startSandbox(id, { wait: true });
		await other.api.service.idle();
		expect([clones, await pieces(id)]).toEqual([["app"], []]);
	});

	it.each([
		["soon after its start", 0],
		["once it seemed to have gone", SET_UP_LEASE_MS],
	])("is looked at again where a sweep found its set-up before its gateway had taken it, %s", async (_, after) => {
		const { clock, first, store, gateway, clones } = await given([], ["app"]);
		const update = store.sandboxes.update.bind(store.sandboxes);
		let take = () => {};
		const held = new Promise<void>((resolve) => (take = resolve));
		let waiting = false;
		const spy = vi.spyOn(store.sandboxes, "update").mockImplementation(async (id, ...rest) => {
			if ((await store.sandboxes.get(id))?.state === "running") {
				waiting = true;
				await held;
			}
			return update(id, ...rest);
		});
		first.host.clone = () => unheard(CLONED);
		await first.tom.createSandbox(box);
		await vi.waitFor(() => expect(waiting).toBe(true));
		const other = gateway();
		clock.at += after;
		await other.sweep();
		take();
		spy.mockRestore();
		await vi.waitFor(() => expect(clones).toEqual(["app"]));
		clock.at += CLONE_LEASE_MS;
		await other.sweep();
		expect(clones).toEqual(["app", "app"]);
	});
});
