// A sandbox's env, changed by an environment attached or detached, reaches its host however often that fails first: sent
// with its egress, by the same sweep, until the host has both.
import { createKantelClient, type KantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { policyUpdates } from "./whole.ts";

const LATER_MS = 60_000;
const AWAY = new KantelError("unavailable", "The host is away");

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** An answer that comes once it is said to. */
function pending() {
	const answer: { done: () => void; promise: Promise<void> } = { done: () => undefined, promise: Promise.resolve() };
	answer.promise = new Promise((resolve) => {
		answer.done = resolve;
	});
	return answer;
}

/** What a host does with an env: throws, or says it has it and goes on, as its guest does. */
type OnEnv = (env: { readonly [name: string]: string }, taken: () => void) => Promise<void>;

async function setup() {
	const clock = { at: Date.UTC(2026, 0, 1) };
	const store = createMemoryStore();
	const stub = createStubBackend({ now: () => clock.at });
	const envs: { readonly [name: string]: string }[] = [];
	const egress: (number | undefined)[] = [];
	const host: { env: OnEnv; egress: (taken: () => void) => Promise<void> } = {
		env: async () => undefined,
		egress: async () => undefined,
	};
	const backend: SandboxBackend = {
		...stub,
		policyUpdates: policyUpdates({
			egress: async (_id, _egress, revision, taken = () => undefined) => {
				egress.push(revision);
				await host.egress(taken);
			},
		}),
		updateEnv: async (_id, env, taken = () => undefined) => {
			envs.push(env);
			await host.env(env, taken);
		},
	};
	const gateway = (on: ComputeStore = store): { readonly api: ComputeApi; readonly tom: KantelClient } => {
		const api = createComputeApi({
			store: on,
			backend,
			secretsKey: Buffer.alloc(32, 7).toString("base64"),
			now: () => clock.at,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: true }),
		});
		closers.push(async () => {
			await api.service.idle();
			await api.close();
		});
		const tom = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tom",
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
		return { api, tom };
	};
	const { api, tom } = gateway();
	const environment = await tom.createEnvironment({ name: "work" });
	await tom.setEnvironmentVariable(environment.id, "LEVEL", { value: "debug" });
	const sandbox = await tom.createSandbox({ type: "microvm", wait: true, autoStopMinutes: null });
	const sweep = async (by = api) => {
		clock.at += LATER_MS;
		await by.service.sweep();
		await by.service.idle();
	};
	const settled = async () => {
		const stored = await store.sandboxes.get(sandbox.id);
		return stored?.egressRevision !== undefined && stored.egressApplied === stored.egressRevision;
	};
	const attach = () => tom.attachSandboxEnvironment(sandbox.id, { environment: environment.id });
	return { api, tom, store, gateway, environment, sandbox, host, envs, egress, sweep, settled, attach };
}

describe("a sandbox's env that changed", () => {
	it("is sent again by the sweep until its host has it, and then no more", async () => {
		const { api, tom, sandbox, host, envs, sweep, settled, attach } = await setup();
		host.env = async () => Promise.reject(AWAY);
		expect(await attach()).toMatchObject({ rulesPending: true });
		await api.service.idle();
		await sweep();
		expect(envs).toHaveLength(2);
		expect(await settled()).toBe(false);
		host.env = async () => undefined;
		await sweep();
		expect(await settled()).toBe(true);
		expect(envs.at(-1)).toMatchObject({ LEVEL: "debug" });
		expect(await tom.listSandboxEnvironments(sandbox.id)).not.toHaveProperty("rulesPending");
		await sweep();
		expect(envs).toHaveLength(3);
	});

	it("is sent as its host comes back", async () => {
		const { api, store, sandbox, host, envs, settled, attach } = await setup();
		host.env = async () => Promise.reject(AWAY);
		await attach();
		await api.service.idle();
		host.env = async () => undefined;
		await api.service.sweepHost((await store.sandboxes.get(sandbox.id))?.hostId ?? "");
		await api.service.idle();
		expect(envs).toHaveLength(2);
		expect(await settled()).toBe(true);
	});

	it("is sent by another gateway where the one that changed it ends first", async () => {
		const { tom, gateway, environment, sandbox, host, envs, sweep, settled, attach } = await setup();
		await attach();
		await vi.waitFor(async () => expect(await settled()).toBe(true));
		// The first hears nothing more of what it sends.
		const ended = pending();
		host.env = () => ended.promise;
		host.egress = () => ended.promise;
		await tom.detachSandboxEnvironment(sandbox.id, environment.id);
		expect(await settled()).toBe(false);
		host.env = async () => undefined;
		host.egress = async () => undefined;
		envs.length = 0;
		await sweep(gateway().api);
		expect(envs).toHaveLength(1);
		expect(envs[0]).not.toHaveProperty("LEVEL");
		expect(await settled()).toBe(true);
		ended.done();
	});

	it("is its host's to see to once that has it, though its guest then fails", async () => {
		const { api, tom, host, envs, egress, sweep, settled, attach, sandbox } = await setup();
		host.env = async (_env, taken) => {
			taken();
			throw new KantelError("unavailable", "The guest's disk is full");
		};
		expect(await attach()).not.toHaveProperty("rulesPending");
		await api.service.idle();
		expect(await settled()).toBe(true);
		await sweep();
		expect([envs.length, egress.length]).toEqual([1, 1]);
		expect((await tom.listEvents({ sandboxId: sandbox.id })).items.map(({ type }) => type)).not.toContain(
			"sandbox.degraded",
		);
	});

	it("isn't taken as had by its host's word on its egress alone", async () => {
		const { api, host, egress, settled, attach } = await setup();
		const env = pending();
		host.env = () => env.promise;
		host.egress = async (taken) => taken();
		const attached = attach();
		await vi.waitFor(() => expect(egress).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(await settled()).toBe(false);
		env.done();
		await attached;
		await api.service.idle();
		expect(await settled()).toBe(true);
	});

	it("leaves the egress sent with it in force, and never stops the sandbox, where its host can't change an env", async () => {
		const { api, tom, host, egress, sandbox, sweep, settled, attach } = await setup();
		host.env = async () => Promise.reject(new KantelError("not_supported", "This host changes no env"));
		await attach();
		await api.service.idle();
		expect(await settled()).toBe(true);
		await sweep();
		expect(egress).toHaveLength(1);
		expect((await tom.getSandbox(sandbox.id)).state).toBe("running");
	});

	it("isn't sent with a rule that changes none, nor where a boot took it along", async () => {
		const { api, tom, sandbox, envs, egress, sweep, settled, attach } = await setup();
		const deny = (host: string) => tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host }] });
		await deny("evil.example");
		expect([envs.length, egress.length]).toEqual([0, 1]);
		await tom.stopSandbox(sandbox.id, { wait: true });
		await attach();
		await tom.startSandbox(sandbox.id, { wait: true });
		await deny("worse.example");
		await sweep();
		await api.service.idle();
		expect(await settled()).toBe(true);
		expect(envs).toEqual([]);
	});
});

it("records an egress its host said early that it has once, and again only where that failed", async () => {
	const { api, tom, store, sandbox, host, settled } = await setup();
	const update = store.sandboxes.update.bind(store.sandboxes);
	let writes = 0;
	let failing = 0;
	vi.spyOn(store.sandboxes, "update").mockImplementation(async (...args) => {
		writes++;
		if (failing-- > 0) throw new Error("The store is away");
		return update(...args);
	});
	for (const fails of [0, 1]) {
		host.egress = async (taken) => {
			writes = 0;
			failing = fails;
			taken();
		};
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host: `evil-${fails}.example` }] });
		await api.service.idle();
		expect(await settled()).toBe(true);
		expect(writes).toBe(1 + fails);
	}
});

it("reads a sandbox's environments in one query each time a change needs them as they are then", async () => {
	const { api, tom, store, sandbox, attach } = await setup();
	for (const name of ["one", "two", "three"]) {
		await tom.createEnvironment({ name });
		await tom.attachSandboxEnvironment(sandbox.id, { environment: name });
	}
	await api.service.idle();
	const get = vi.spyOn(store.environments, "get");
	const list = vi.spyOn(store.environments, "list");
	const lists = () => list.mock.calls.filter(([, anyOf]) => anyOf?.id !== undefined).length;
	expect((await attach()).environments.map(({ name }) => name)).toEqual(["one", "two", "three", "work"]);
	await api.service.idle();
	// As it begins, once it is written, and as its rules are sent; its one read by itself is the one asked for.
	expect([get.mock.calls.length, lists()]).toEqual([1, 3]);
	list.mockClear();
	expect((await tom.listSandboxEnvironments(sandbox.id)).environments).toHaveLength(4);
	expect(lists()).toBe(1);
});
