import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import type { SandboxBackend, SandboxSpec } from "../src/backend.ts";
import { NEVER_MADE } from "../src/boot-sources.ts";
import { PLACEHOLDER_RATES } from "../src/service.ts";
import { type ComputeStore, createMemoryStore, type StoredSandbox } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { hourlyRate } from "../src/usage/usage.ts";
import { failure, setup } from "./service-fixture.ts";

describe("starts, resumes and recoveries", () => {
	it("starts a paused sandbox afresh unless the start says to keep its memory, which leaves it paused to resume", async () => {
		const backend = createStubBackend();
		const start = vi.spyOn(backend, "start");
		const { tom } = setup(backend);
		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const refused = await failure(tom.startSandbox(vm.id, { dropMemory: false, wait: true }));
		expect(refused.code).toBe("conflict");
		expect(refused.details).toMatchObject({ code: "sandbox_paused", sandboxId: vm.id, state: "paused" });
		expect(start).not.toHaveBeenCalled();
		expect((await tom.getSandbox(vm.id)).state).toBe("paused");
		expect((await tom.resumeSandbox(vm.id, { wait: true })).state).toBe("running");

		// A stopped one has no memory to lose, so what a script starts still starts.
		await tom.stopSandbox(vm.id, { wait: true });
		expect((await tom.startSandbox(vm.id, { dropMemory: false, wait: true })).state).toBe("running");

		// A client from before the field starts a paused one as it always did, and one that says so does too.
		for (const body of [{}, { dropMemory: true }]) {
			await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
			expect((await tom.startSandbox(vm.id, { ...body, wait: true })).state).toBe("running");
		}
	});

	it("keeps a sandbox's exposed ports through a stop, and boots it again with them, as they were", async () => {
		const backend = createStubBackend();
		const resume = vi.spyOn(backend, "resume");
		const start = vi.spyOn(backend, "start");
		const { tom } = setup(backend);
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.exposePort(sandbox.id, { port: 8080, public: true });
		await tom.exposePort(sandbox.id, { port: 3000 });
		const before = (await tom.listPorts(sandbox.id)).items;

		await tom.stopSandbox(sandbox.id, { wait: true });
		expect((await tom.listPorts(sandbox.id)).items).toEqual(before);
		await tom.resumeSandbox(sandbox.id, { wait: true });
		expect((await tom.listPorts(sandbox.id)).items).toEqual(before);
		expect(resume).toHaveBeenLastCalledWith(sandbox.id, expect.objectContaining({ ports: [8080, 3000] }));

		// A pause and a start from its disk keep them too.
		await tom.stopSandbox(sandbox.id, { keepMemory: true, wait: true });
		expect((await tom.getSandbox(sandbox.id)).state).toBe("paused");
		await tom.startSandbox(sandbox.id, { wait: true });
		expect((await tom.listPorts(sandbox.id)).items).toEqual(before);
		expect(start).toHaveBeenLastCalledWith(sandbox.id, expect.objectContaining({ ports: [8080, 3000] }));

		// A port hidden while it is stopped isn't booted again.
		await tom.stopSandbox(sandbox.id, { wait: true });
		await tom.hidePort(sandbox.id, "3000");
		await tom.resumeSandbox(sandbox.id, { wait: true });
		expect((await tom.listPorts(sandbox.id)).items.map((entry) => entry.port)).toEqual([8080]);
		expect(resume).toHaveBeenLastCalledWith(sandbox.id, expect.objectContaining({ ports: [8080] }));
	});

	it("starts one whose stop ends as the start reads it", async () => {
		const stub = createStubBackend();
		let stop = () => {};
		const stopped = new Promise<void>((resolve) => {
			stop = resolve;
		});
		const backend: SandboxBackend = {
			...stub,
			stop: async (...asked) => {
				await stopped;
				return stub.stop(...asked);
			},
		};
		const store = createMemoryStore();
		const { api, tom } = setup(backend, { store });
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		expect((await tom.stopSandbox(id, {})).state).toBe("stopping");
		const { get } = store.sandboxes;
		const reading = vi.spyOn(store.sandboxes, "get").mockImplementationOnce(async (asked) => {
			const read = await get(asked);
			stop();
			await api.service.idle();
			return read;
		});
		expect((await tom.startSandbox(id, { wait: true })).state).toBe("running");
		expect(reading).toHaveBeenCalled();
	});

	it("makes a sandbox whose create or fork failed from its source again, never as an empty one", async () => {
		const stub = createStubBackend();
		let failing = false;
		const refuse = () => Promise.reject(new KantelError("unavailable", "The host is away"));
		const backend: SandboxBackend = {
			...stub,
			create: (spec) => (failing ? refuse() : stub.create(spec)),
			fork: (source, targets) => (failing ? refuse() : stub.fork(source, targets)),
		};
		const { tom } = setup(backend);
		const source = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.writeFile(source.id, { path: "/home/user/kept.txt", content: "kept" });
		const stopped = await tom.stopSandbox(source.id, { wait: true });
		const snapshotId = stopped.latestSnapshotId ?? "";
		await tom.startSandbox(source.id, { wait: true });

		// Its create from the snapshot fails, and so does a fork of the running sandbox (it has no snapshot of its own).
		failing = true;
		const fromSnapshot = await tom.createSandbox({ type: "microvm", from: snapshotId, wait: true });
		expect(fromSnapshot.state).toBe("error");
		const [fork] = (await tom.forkSandbox(source.id, { wait: true })).items;
		expect(fork?.state).toBe("error");
		failing = false;

		// Started again, the first is made from the snapshot, its file there; the fork can't be, so it is refused.
		expect((await tom.startSandbox(fromSnapshot.id, { wait: true })).state).toBe("running");
		expect((await tom.readFile(fromSnapshot.id, { path: "/home/user/kept.txt" })).content).toBe("kept");
		for (const call of [tom.startSandbox(fork?.id ?? "", { wait: true }), tom.recoverSandbox(fork?.id ?? "")]) {
			expect(await failure(call)).toMatchObject({ code: "conflict", message: NEVER_MADE });
		}
		expect((await tom.getSandbox(fork?.id ?? "")).state).toBe("error");

		// One of a shape of its own is made again as that shape; a size named on its start replaces it.
		failing = true;
		const shaped = await tom.createSandbox({
			type: "microvm",
			from: snapshotId,
			resources: { vcpus: 3, memoryMb: 6144 },
			wait: true,
		});
		const sized = await tom.createSandbox({
			type: "microvm",
			from: snapshotId,
			resources: { vcpus: 3, memoryMb: 6144 },
			wait: true,
		});
		failing = false;
		const again = await tom.startSandbox(shaped.id, { wait: true });
		expect(again.resources).toMatchObject({ vcpus: 3, memoryMb: 6144 });
		const large = await tom.startSandbox(sized.id, { size: "large", wait: true });
		expect(large).toMatchObject({ size: "large", resources: { vcpus: 4, memoryMb: 8192 } });
	});

	it("runs a restart that names a size as that size, even the name it had, and one that names none as it was", async () => {
		const { tom } = setup();
		const custom = { vcpus: 3, memoryMb: 6144 };
		const made = await tom.createSandbox({ type: "microvm", resources: custom, wait: true });
		const name = made.size ?? "default";
		await tom.stopSandbox(made.id, { wait: true });
		const kept = await tom.startSandbox(made.id, { wait: true });
		expect(kept.resources).toMatchObject(custom);
		// Its own size's name, given: that size, not the custom shape it had.
		await tom.stopSandbox(made.id, { keepMemory: true, wait: true });
		const named = await tom.resumeSandbox(made.id, { size: name, wait: true });
		const size = (await tom.getSandboxShapes()).microvm?.presets.find((preset) => preset.name === name);
		expect(named.resources).toMatchObject({ vcpus: size?.vcpus, memoryMb: size?.memoryMb });
		expect(named.cost.ratePerHour).toBe(
			hourlyRate(PLACEHOLDER_RATES, "microvm", { vcpus: size?.vcpus ?? 0, memoryMb: size?.memoryMb ?? 0 }),
		);
		// Another size, then a fork and a plain restart: each the size it now runs as.
		await tom.stopSandbox(made.id, { wait: true });
		const large = await tom.startSandbox(made.id, { size: "large", wait: true });
		expect(large).toMatchObject({ size: "large", resources: { vcpus: 4, memoryMb: 8192 } });
		const [fork] = (await tom.forkSandbox(made.id, { wait: true })).items;
		expect(fork?.resources).toMatchObject({ vcpus: 4, memoryMb: 8192 });
		await tom.stopSandbox(made.id, { wait: true });
		expect((await tom.startSandbox(made.id, { wait: true })).resources).toMatchObject({ vcpus: 4, memoryMb: 8192 });
	});

	it("makes a plain sandbox whose create failed again as its create would, on recover, start or resume", async () => {
		const stub = createStubBackend();
		let failing = true;
		const creates: string[] = [];
		const backend: SandboxBackend = {
			...stub,
			create: (spec) => {
				creates.push(spec.sandboxId);
				return failing
					? Promise.reject(new KantelError("unavailable", "The disk couldn't be made"))
					: stub.create(spec);
			},
		};
		const { api, tom } = setup(backend);
		// Made from no snapshot, each create fails: no backend has them, and they have no snapshot of their own.
		const made = [];
		for (let i = 0; i < 3; i++) made.push(await tom.createSandbox({ type: "microvm", wait: true }));
		expect(made.map((sandbox) => sandbox.state)).toEqual(["error", "error", "error"]);
		failing = false;

		// Each is made again with the backend's create, as its create made it, rather than asked of a backend without it.
		const [recovered, started, resumed] = made.map((sandbox) => sandbox.id);
		await tom.recoverSandbox(recovered ?? "");
		await api.service.idle();
		expect((await tom.startSandbox(started ?? "", { wait: true })).state).toBe("running");
		expect((await tom.resumeSandbox(resumed ?? "", { wait: true })).state).toBe("running");
		for (const sandbox of made) {
			expect((await tom.getSandbox(sandbox.id)).state).toBe("running");
			expect((await tom.runCommand(sandbox.id, { command: "echo hi" })).stdout).toBe("hi\n");
		}
		expect(creates.filter((id) => id === recovered)).toHaveLength(2);
	});

	it("makes a sandbox from a memory snapshot whose create or fork failed again as the snapshot's machine", async () => {
		const stub = createStubBackend();
		let failing = false;
		const creates: SandboxSpec[] = [];
		const backend: SandboxBackend = {
			...stub,
			create: (spec) => {
				creates.push(spec);
				return failing ? Promise.reject(new KantelError("unavailable", "The host is full")) : stub.create(spec);
			},
			fork: (source, targets) => {
				creates.push(...targets);
				return failing
					? Promise.reject(new KantelError("unavailable", "The host is full"))
					: stub.fork(source, targets);
			},
		};
		const { api, tom } = setup(backend);
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const [pause] = (await tom.listSnapshots({ sandboxId: vm.id })).items;
		// Its vCPUs and memory, and the disk it copies.
		const own = pause?.resources && {
			vcpus: pause.resources.vcpus,
			memoryMb: pause.resources.memoryMb,
			diskGb: pause.resources.diskGb,
		};
		expect(own).toBeDefined();
		failing = true;
		const made = await tom.createSandbox({ from: pause?.id ?? "", wait: true });
		const [fork] = (await tom.forkSandbox(vm.id, { wait: true })).items;
		expect([made.state, fork?.state]).toEqual(["error", "error"]);
		failing = false;

		for (const id of [made.id, fork?.id ?? ""]) {
			await tom.recoverSandbox(id);
			await api.service.idle();
			expect((await tom.getSandbox(id)).state).toBe("running");
			const remade = creates.filter((spec) => spec.sandboxId === id);
			expect(remade).toHaveLength(2);
			// The snapshot's own machine each time, which its host makes as the snapshot's size.
			for (const spec of remade) expect(spec.shape).toEqual(own);
		}
	});

	it("makes a plain microVM of its own shape whose create failed again as that shape, on recover, start or resume", async () => {
		const stub = createStubBackend();
		let failing = true;
		const creates: { readonly sandboxId: string; readonly size?: string; readonly shape?: unknown }[] = [];
		const backend: SandboxBackend = {
			...stub,
			create: (spec) => {
				creates.push({ sandboxId: spec.sandboxId, size: spec.size, shape: spec.shape });
				return failing
					? Promise.reject(new KantelError("unavailable", "The disk couldn't be made"))
					: stub.create(spec);
			},
		};
		const { api, tom } = setup(backend);
		const custom = { vcpus: 3, memoryMb: 6144 };
		const made = [];
		for (let i = 0; i < 3; i++) made.push(await tom.createSandbox({ type: "microvm", resources: custom, wait: true }));
		expect(made.map((sandbox) => sandbox.state)).toEqual(["error", "error", "error"]);
		failing = false;

		// Each is made again at the shape it asked for: no preset's size in its place.
		const [recovered, started, resumed] = made.map((sandbox) => sandbox.id);
		await tom.recoverSandbox(recovered ?? "");
		await api.service.idle();
		await tom.startSandbox(started ?? "", { wait: true });
		await tom.resumeSandbox(resumed ?? "", { wait: true });
		for (const sandbox of made) {
			const again = await tom.getSandbox(sandbox.id);
			expect(again.state).toBe("running");
			expect(again.resources).toMatchObject(custom);
			const remade = creates.filter((create) => create.sandboxId === sandbox.id);
			expect(remade).toHaveLength(2);
			expect(remade[1]).toMatchObject({ shape: custom });
			expect(remade[1]?.size).toBeUndefined();
		}
	});
});

describe("a boot another gateway overtook as it was prepared", () => {
	/**
	 * Two gateways over one store and one backend, with a sandbox left as `before` leaves it: `call` on the first, held
	 * reading the hosts it may use, until `meanwhile` is done on the second. Its boots are counted from `call` on.
	 */
	async function overtaken(
		before: (tom: Tom, id: string) => Promise<unknown>,
		call: (tom: Tom, id: string) => Promise<{ readonly state: string }>,
		meanwhile: (tom: Tom, id: string) => Promise<unknown>,
	) {
		const stub = createStubBackend();
		const boots: string[] = [];
		for (const via of ["start", "resume", "recover"] as const) {
			const { [via]: boot } = stub;
			stub[via] = (id, options) => {
				boots.push(via);
				return boot.call(stub, id, options);
			};
		}
		let hold: Promise<void> | undefined;
		let reached = () => {};
		const reading = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const store = createMemoryStore();
		const held: SandboxBackend = {
			...stub,
			capabilities: async () => {
				if (hold !== undefined) reached();
				await hold;
				return stub.capabilities();
			},
		};
		const [first, second] = [setup(held, { store }), setup(stub, { store })];
		const { id } = await first.tom.createSandbox({ type: "microvm", wait: true });
		await before(first.tom, id);
		boots.length = 0;
		let release = () => {};
		hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const answer = call(first.tom, id).then(
			({ state }) => state,
			(error: { readonly code?: string }) => error.code,
		);
		await reading;
		await meanwhile(second.tom, id);
		await second.api.service.idle();
		const left = await store.sandboxes.get(id);
		release();
		const answered = await answer;
		await first.api.service.idle();
		return { answered, boots, left, now: await store.sandboxes.get(id) };
	}
	type Tom = ReturnType<typeof setup>["tom"];
	const stop = (tom: Tom, id: string) => tom.stopSandbox(id, { wait: true });
	const pause = (tom: Tom, id: string) => tom.stopSandbox(id, { keepMemory: true, wait: true });

	it.each([
		["a recovery", async () => undefined, (tom, id) => tom.recoverSandbox(id), (tom, id) => tom.recoverSandbox(id)],
		[
			"a start",
			stop,
			(tom, id) => tom.startSandbox(id, {}),
			async (tom, id) => {
				await tom.startSandbox(id, { wait: true });
				await stop(tom, id);
			},
		],
		[
			"a resume",
			pause,
			(tom, id) => tom.resumeSandbox(id, {}),
			async (tom, id) => {
				await tom.resumeSandbox(id, { wait: true });
				await pause(tom, id);
			},
		],
	] as [
		string,
		(tom: Tom, id: string) => Promise<unknown>,
		(tom: Tom, id: string) => Promise<{ state: string }>,
		(tom: Tom, id: string) => Promise<unknown>,
	][])(
		"is refused, and boots nothing over it: %s of one booted since, and back in the state it was read in",
		async (_name, before, call, meanwhile) => {
			const { answered, boots, left, now } = await overtaken(before, call, meanwhile);
			expect(answered).toBe("conflict");
			expect(boots).toHaveLength(1);
			expect(now).toEqual(left);
		},
	);

	it("is answered as the sandbox is where that one has just started it", async () => {
		const start = (tom: Tom, id: string) => tom.startSandbox(id, { wait: true });
		const { answered, boots } = await overtaken(stop, (tom, id) => tom.startSandbox(id, {}), start);
		expect(answered).toBe("running");
		expect(boots).toEqual(["start"]);
	});
});

describe("a start whose preparation fails", () => {
	/** A store whose reads of `what` for a boot, once its sandbox is starting, run `reading` first. */
	function preparing(what: "accounts" | "environments" = "environments") {
		const memory = createMemoryStore();
		const hook: { reading?: (starting: StoredSandbox) => Promise<void> } = {};
		const first =
			<A extends unknown[], T>(read: (...asked: A) => Promise<T>) =>
			async (...asked: A) => {
				const [starting] = await memory.sandboxes.list({ state: "starting" });
				if (starting !== undefined) await hook.reading?.(starting);
				return read(...asked);
			};
		// An account is read by itself, and a sandbox's environments in one list.
		const { accounts, environments } = memory;
		const store: ComputeStore =
			what === "accounts"
				? { ...memory, accounts: { ...accounts, get: first(accounts.get) } }
				: { ...memory, environments: { ...environments, list: first(environments.list) } };
		return { store, hook };
	}
	const make = async (tom: Tom) => {
		const { id: environment } = await tom.createEnvironment({ name: "work" });
		return tom.createSandbox({ type: "microvm", environment, wait: true });
	};
	const refused = async () => {
		throw new KantelError("unavailable", "The store is away");
	};
	type Tom = ReturnType<typeof setup>["tom"];
	const none = async () => undefined;
	const CALLS: readonly (readonly [
		string,
		{ before(tom: Tom, id: string): Promise<unknown>; call(tom: Tom, id: string): Promise<unknown> },
	])[] = [
		[
			"a start of a stopped one",
			{ before: (tom, id) => tom.stopSandbox(id, { wait: true }), call: (tom, id) => tom.startSandbox(id, {}) },
		],
		[
			"a start of a paused one",
			{
				before: (tom, id) => tom.stopSandbox(id, { keepMemory: true, wait: true }),
				call: (tom, id) => tom.startSandbox(id, { size: "large" }),
			},
		],
		[
			"a resume",
			{
				before: (tom, id) => tom.stopSandbox(id, { keepMemory: true, wait: true }),
				call: (tom, id) => tom.resumeSandbox(id, {}),
			},
		],
		["a recovery of a running one", { before: none, call: (tom, id) => tom.recoverSandbox(id) }],
	];

	it.each(CALLS)("leaves the sandbox as it was, saying why: %s", async (_what, { before, call }) => {
		const { store, hook } = preparing();
		const { api, tom } = setup(createStubBackend(), { store });
		const { id } = await make(tom);
		await before(tom, id);
		await api.service.idle();
		const was = await store.sandboxes.get(id);
		hook.reading = refused;
		expect(await failure(call(tom, id))).toMatchObject({
			code: "unavailable",
			message: "The store is away",
		});
		// All but what says it was written since: its lifecycle moved on, and its egress is one no earlier update equals.
		const { lifecycle, egressRevision, ...now } = (await store.sandboxes.get(id)) as StoredSandbox;
		expect(now).toEqual({ ...was, lifecycle: undefined, egressRevision: undefined });
		expect(lifecycle).toBeGreaterThan(was?.lifecycle ?? 0);
		expect(egressRevision).toBeGreaterThan(was?.egressRevision ?? 0);
		// Nothing is owed to it: the same call works at once.
		hook.reading = undefined;
		await call(tom, id);
		await api.service.idle();
		expect((await tom.getSandbox(id)).state).toBe("running");
	});

	it("leaves it as it was where whether its account still takes it can't be read", async () => {
		const { store, hook } = preparing("accounts");
		const { tom } = setup(createStubBackend(), { store });
		const { id } = await make(tom);
		await tom.stopSandbox(id, { wait: true });
		hook.reading = refused;
		expect((await failure(tom.startSandbox(id, {}))).code).toBe("unavailable");
		expect((await store.sandboxes.get(id))?.state).toBe("stopped");
	});

	it.each([
		["exposed", [3000, 8080], (tom: Tom, id: string) => tom.exposePort(id, { port: 8080 })],
		["hidden", [], (tom: Tom, id: string) => tom.hidePort(id, "3000")],
	] as const)("keeps a port %s as a recovery is prepared so", async (_what, left, change) => {
		const { store, hook } = preparing();
		const backend = createStubBackend();
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let asked = () => {};
		const reached = new Promise<void>((resolve) => {
			asked = resolve;
		});
		let holding = false;
		const hold = async () => {
			if (!holding) return;
			asked();
			await held;
		};
		const { tom } = setup(
			{
				...backend,
				exposePort: async (...args: Parameters<SandboxBackend["exposePort"]>) => {
					await hold();
					return backend.exposePort(...args);
				},
				hidePort: async (...args: Parameters<SandboxBackend["hidePort"]>) => {
					await hold();
					return backend.hidePort(...args);
				},
			},
			{ store },
		);
		const { id } = await make(tom);
		await tom.exposePort(id, { port: 3000 });
		// Asked for while it runs, and done once the recovery has moved it.
		holding = true;
		const changing = change(tom, id);
		await reached;
		hook.reading = async () => {
			hook.reading = undefined;
			release();
			await changing;
			await refused();
		};
		expect((await failure(tom.recoverSandbox(id))).code).toBe("unavailable");
		const now = await store.sandboxes.get(id);
		expect(now?.state).toBe("running");
		expect(now?.ports.map(({ port }) => port)).toEqual(left);
	});

	it("answers a recovery that waits once it runs or has failed, and one that doesn't at once", async () => {
		const stub = createStubBackend();
		let failing = false;
		const backend: SandboxBackend = {
			...stub,
			recover: (id, how) =>
				failing ? Promise.reject(new KantelError("unavailable", "the host is full")) : stub.recover(id, how),
		};
		const { api, tom } = setup(backend);
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		expect((await tom.recoverSandbox(id, { wait: true })).state).toBe("running");
		expect((await tom.recoverSandbox(id)).state).toBe("starting");
		await api.service.idle();
		failing = true;
		expect(await tom.recoverSandbox(id, { wait: true })).toMatchObject({ state: "error", reason: "the host is full" });
	});

	it("keeps a recovered sandbox's ports", async () => {
		const { store } = preparing();
		const { api, tom } = setup(createStubBackend(), { store });
		const { id } = await make(tom);
		await tom.exposePort(id, { port: 3000 });
		await tom.recoverSandbox(id);
		await api.service.idle();
		const now = await store.sandboxes.get(id);
		expect(now?.state).toBe("running");
		expect(now?.ports.map(({ port }) => port)).toEqual([3000]);
	});

	it("boots one with a port that lands as its recovery is prepared", async () => {
		const { store, hook } = preparing();
		const backend = createStubBackend();
		const recover = vi.spyOn(backend, "recover");
		const { api, tom } = setup(backend, { store });
		const { id } = await make(tom);
		await tom.exposePort(id, { port: 3000 });
		const ports = (await store.sandboxes.get(id))?.ports ?? [];
		expect(ports).toHaveLength(1);
		await store.sandboxes.update(id, (current) => ({ ...current, ports: [] }));
		hook.reading = async () => {
			hook.reading = undefined;
			await store.sandboxes.update(id, (current) => ({ ...current, ports }));
		};
		await tom.recoverSandbox(id);
		await api.service.idle();
		expect(await store.sandboxes.get(id)).toMatchObject({ state: "running", ports });
		expect(recover).toHaveBeenCalledWith(id, expect.objectContaining({ ports: [3000] }));
	});

	it("leaves one deleted meanwhile deleted", async () => {
		const { store, hook } = preparing();
		const { tom } = setup(createStubBackend(), { store });
		const { id } = await make(tom);
		await tom.stopSandbox(id, { wait: true });
		hook.reading = async (starting) => {
			hook.reading = undefined;
			await store.sandboxes.update(starting.id, (current) => ({
				...current,
				state: "deleted",
				booting: undefined,
				lifecycle: (current.lifecycle ?? 0) + 1,
			}));
			await refused();
		};
		expect((await failure(tom.startSandbox(id, {}))).code).toBe("unavailable");
		expect((await store.sandboxes.get(id))?.state).toBe("deleted");
	});

	it.each([
		["deleted", { state: "deleted", booting: undefined }, 1],
		["stopped", { state: "stopping", booting: undefined, stopClaimedAt: 1 }, 1],
		["started again", { state: "starting" }, 1],
		["deleted, with no ports,", { state: "deleted", booting: undefined }, 0],
	] as const)("boots nothing where one is %s as its recovery is prepared", async (_what, moved, ports) => {
		const { store, hook } = preparing();
		const backend = createStubBackend();
		const recover = vi.spyOn(backend, "recover");
		const { api, tom } = setup(backend, { store });
		const { id } = await make(tom);
		if (ports > 0) await tom.exposePort(id, { port: 3000 });
		let left: StoredSandbox | undefined;
		hook.reading = async () => {
			hook.reading = undefined;
			left = await store.sandboxes.update(id, (current) => ({
				...current,
				...moved,
				lifecycle: (current.lifecycle ?? 0) + 1,
			}));
		};
		expect(await failure(tom.recoverSandbox(id))).toMatchObject({
			code: "conflict",
			message: `The sandbox is ${moved.state}`,
		});
		await api.service.idle();
		expect(recover).not.toHaveBeenCalled();
		// As whoever moved it left it.
		expect(left?.ports).toHaveLength(ports);
		expect(await store.sandboxes.get(id)).toEqual(left);
	});

	it("puts one back once where its account no longer takes it", async () => {
		const { store, hook } = preparing("accounts");
		const { tom } = setup(createStubBackend(), { store });
		const { id, accountId } = await make(tom);
		await tom.stopSandbox(id, { wait: true });
		const update = vi.spyOn(store.sandboxes, "update");
		hook.reading = async () => {
			hook.reading = undefined;
			await store.accounts.update(accountId, (account) => ({ ...account, closingAt: 1 }));
			update.mockClear();
		};
		expect((await failure(tom.startSandbox(id, {}))).code).toBe("conflict");
		expect(update).toHaveBeenCalledTimes(1);
		expect((await store.sandboxes.get(id))?.state).toBe("stopped");
	});
});
