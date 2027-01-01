/** Forks: their machine, their ports and their boots. */
import { SANDBOX_NAME_MAX_LENGTH, sandboxNameProblem } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";

describe("sandboxes", () => {
	it("refuses forks of a pause at another size before storing any", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const before = (await tom.listSandboxes({ all: true })).items.length;
		expect((await failure(tom.forkSandbox(vm.id, { size: "small", count: 2 }))).code).toBe("invalid");
		expect((await tom.listSandboxes({ all: true })).items).toHaveLength(before);
		const [fork] = (await tom.forkSandbox(vm.id, { size: "large", wait: true })).items;
		expect(fork?.size).toBe("large");
	});

	it("names forks within what a name may be, whatever their source or the name given is", async () => {
		const { tom } = setup();
		const longest = "é".repeat(SANDBOX_NAME_MAX_LENGTH);
		const { id } = await tom.createSandbox({ type: "microvm", name: longest, wait: true });
		const [fork] = (await tom.forkSandbox(id, { wait: true })).items;
		expect(fork?.name).toMatch(/^é{53}-fork-[0-9a-z]{4}$/);
		expect(sandboxNameProblem(fork?.name ?? "")).toBeUndefined();
		const named = (await tom.forkSandbox(id, { name: longest, count: 2, wait: true })).items.map(({ name }) => name);
		expect(named).toEqual([`${"é".repeat(61)}-1`, `${"é".repeat(61)}-2`]);
	});

	it("starts, forks and saves one whose record names an image a create no longer takes", async () => {
		const memory = createMemoryStore();
		const { tom } = setup(createStubBackend(), { store: memory });
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		await memory.sandboxes.update(id, (current) => ({ ...current, image: "registry.example/none:1" }));
		const saved = await tom.saveSnapshot({ name: "kept", sandboxId: id });
		await tom.stopSandbox(id, { wait: true });
		expect((await tom.forkSandbox(id, { wait: true })).items[0]?.state).toBe("running");
		expect((await tom.startSandbox(id, { wait: true })).state).toBe("running");
		expect(await tom.createSandbox({ from: saved.id, wait: true })).toMatchObject({
			state: "running",
			image: "ubuntu-26.04",
		});
		expect((await failure(tom.createSandbox({ type: "microvm", image: "registry.example/none:1" }))).code).toBe(
			"invalid",
		);
	});

	it("forks a source being stopped, here or by another gateway, from what its stop leaves", async () => {
		const stub = createStubBackend();
		const memory = createMemoryStore();
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { tom } = setup({ ...stub, stop: (...stopped) => held.then(() => stub.stop(...stopped)) }, { store: memory });
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		expect((await tom.stopSandbox(id, {})).state).toBe("stopping");
		const forking = tom.forkSandbox(id, { wait: true });
		release();
		const [fork] = (await forking).items;
		const source = await memory.sandboxes.get(id);
		expect(source).toMatchObject({ state: "stopped", latestSnapshotId: expect.any(String) });
		expect(fork?.source).toMatchObject({ sandboxId: id, snapshotId: source?.latestSnapshotId });

		// Another gateway's stop, which nothing here waits for, ends as the source is read: read again, as it was `stopping`.
		const read = memory.sandboxes.get.bind(memory.sandboxes);
		vi.spyOn(memory.sandboxes, "get").mockImplementationOnce(async (sandboxId) => {
			const stopped = await read(sandboxId);
			return stopped && { ...stopped, state: "stopping", latestSnapshotId: undefined };
		});
		expect((await tom.forkSandbox(id, { wait: true })).items[0]?.source).toMatchObject({
			snapshotId: source?.latestSnapshotId,
		});
	});

	it("takes an environment deleted as they were stored off every fork", async () => {
		const memory = createMemoryStore();
		let stored = async () => {};
		const checked: (readonly string[])[] = [];
		const store: ComputeStore = {
			...memory,
			insertSandboxesWithinLimit: async (...args) => {
				const inserted = await memory.insertSandboxesWithinLimit(...args);
				await stored();
				return inserted;
			},
			existingEnvironmentIds: (ids) => {
				checked.push([...ids]);
				return memory.existingEnvironmentIds(ids);
			},
		};
		const { tom } = setup(createStubBackend(), { store });
		const [kept, gone] = [await tom.createEnvironment({ name: "kept" }), await tom.createEnvironment({ name: "gone" })];
		const { id } = await tom.createSandbox({ type: "microvm", environments: [kept.id, gone.id], wait: true });
		const looks = vi.spyOn(memory.environments, "get");
		stored = async () => {
			await memory.environments.delete(gone.id);
			looks.mockClear();
			checked.length = 0;
		};
		const { items } = await tom.forkSandbox(id, { count: 3 });
		expect(items).toHaveLength(3);
		expect(checked).toEqual([[kept.id, gone.id]]);
		expect(looks).not.toHaveBeenCalled();
		for (const fork of items) expect((await memory.sandboxes.get(fork.id))?.environmentIds).toEqual([kept.id]);
	});

	it("gives a fork its source's machine from the moment it is made, a custom shape too, not only once it runs", async () => {
		const stub = createStubBackend();
		// Forks are held as a host copying a big machine holds them, so they can be read while they start.
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const backend: SandboxBackend = {
			...stub,
			fork: async (source, targets) => {
				await held;
				return stub.fork(source, targets);
			},
		};
		const { tom } = setup(backend);
		const custom = await tom.createSandbox({ type: "microvm", resources: { vcpus: 4, memoryMb: 16_384 }, wait: true });
		const preset = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		// Stopped before any fork is held: a source's stop waits for its live forks.
		const cold = await tom.createSandbox({ type: "microvm", resources: { vcpus: 4, memoryMb: 16_384 }, wait: true });
		await tom.stopSandbox(cold.id, { wait: true });
		const other = await tom.createSandbox({ type: "microvm", resources: { vcpus: 4, memoryMb: 16_384 }, wait: true });
		await tom.stopSandbox(other.id, { wait: true });
		expect(custom.size).toBeUndefined();
		expect(custom.resources).toMatchObject({ vcpus: 4, memoryMb: 16_384 });

		const forks: { readonly id: string }[] = [];
		const starting = async (sourceId: string) => {
			const [fork] = (await tom.forkSandbox(sourceId, {})).items;
			if (fork === undefined) throw new Error("no fork");
			return fork;
		};
		// Forked live, and from a snapshot of the disk alone that asks for no other size: the source's machine, disk and all,
		// in the fork's answer, its read and the list while it starts.
		try {
			const live = await starting(custom.id);
			const named = await starting(preset.id);
			const stopped = await starting(cold.id);
			const listed = (await tom.listSandboxes({})).items;
			for (const [fork, source] of [
				[live, custom],
				[named, preset],
				[stopped, cold],
			] as const) {
				expect(fork).toMatchObject({ state: "starting", resources: source.resources });
				expect(fork.size).toBe(source.size);
				expect(await tom.getSandbox(fork.id)).toMatchObject({ state: "starting", resources: source.resources });
				expect(listed.find((item) => item.id === fork.id)?.resources).toEqual(source.resources);
			}
			// Another size asked for is that size's, which its host says: no resources are guessed for it.
			const [resized] = (await tom.forkSandbox(other.id, { size: "small" })).items;
			expect(resized).toMatchObject({ state: "starting", size: "small" });
			expect(resized?.resources).toBeUndefined();
			forks.push(live, named, stopped);
		} finally {
			release();
		}
		const [live, named, stopped] = forks;
		if (live === undefined || named === undefined || stopped === undefined) throw new Error("no forks");
		for (const fork of [live, named, stopped]) {
			await vi.waitFor(async () => expect((await tom.getSandbox(fork.id)).state).toBe("running"));
		}
		expect((await tom.getSandbox(live.id)).resources).toEqual(custom.resources);
		expect((await tom.getSandbox(named.id)).resources).toEqual(preset.resources);
		expect((await tom.getSandbox(stopped.id)).resources).toEqual(cold.resources);
	});

	it("answers forks waited for as they are once the last has booted, not as each one's own boot left it", async () => {
		const stub = createStubBackend();
		const store = createMemoryStore();
		let first: string | undefined;
		const backend: SandboxBackend = {
			...stub,
			fork: async (source, targets) => {
				const id = targets[0]?.sandboxId ?? "";
				if (first === undefined) {
					first = id;
					return stub.fork(source, targets);
				}
				// Another gateway stops the first, once it runs, while this one is still being made.
				await vi.waitFor(async () => expect((await store.sandboxes.get(first ?? ""))?.state).toBe("running"));
				await store.sandboxes.update(first, (current) => ({ ...current, state: "stopped" }));
				return stub.fork(source, targets);
			},
		};
		const { tom } = setup(backend, { store });
		const source = await tom.createSandbox({ wait: true });
		const { items } = await tom.forkSandbox(source.id, { count: 2, wait: true });
		expect(items.map(({ id, state }) => [id === first, state])).toEqual([
			[true, "stopped"],
			[false, "running"],
		]);
	});

	it("gives a fork its source's exposed ports, each public or gated as it was, under the fork's own name", async () => {
		const backend = createStubBackend();
		const expose = vi.spyOn(backend, "exposePort");
		const harness = setup(backend);
		const { tom } = harness;
		const source = await tom.createSandbox({ type: "microvm", resources: { vcpus: 4, memoryMb: 16_384 }, wait: true });
		await tom.exposePort(source.id, { port: 8080, public: true });
		await tom.exposePort(source.id, { port: 3000 });
		const before = (await tom.listPorts(source.id)).items;

		const forks = (await tom.forkSandbox(source.id, { count: 2, wait: true })).items;
		for (const fork of forks) {
			const ports = [...(await tom.listPorts(fork.id)).items].sort((a, b) => a.port - b.port);
			expect(ports).toMatchObject([
				{ port: 3000, public: false, url: `http://3000-${fork.subdomain}.sandbox.localhost` },
				{ port: 8080, public: true, url: `http://8080-${fork.subdomain}.sandbox.localhost` },
			]);
			// Exposed on the fork's own machine, by whoever forked it, each as it was on the source.
			for (const { port, public: isPublic } of ports) {
				expect(expose).toHaveBeenCalledWith(
					fork.id,
					port,
					expect.objectContaining({
						public: isPublic,
						subdomain: fork.subdomain,
						grantee: expect.any(String),
						ifAbsent: true,
					}),
				);
			}
		}
		// The source keeps its own.
		expect((await tom.listPorts(source.id)).items).toEqual(before);

		// A key that may fork but not open ports (no `access`) still forks, and its forks get no ports: copied under it,
		// they would refuse everyone. One with `access` gets them.
		const { client } = harness;
		const lifecycle = client(
			(await tom.createApiKey({ name: "lifecycle", scopes: ["sandboxes:read", "sandboxes:write"] })).secret,
		);
		const [bare] = (await lifecycle.forkSandbox(source.id, { wait: true })).items;
		expect(bare?.state).toBe("running");
		expect((await tom.listPorts(bare?.id ?? "")).items).toEqual([]);
		const opener = client(
			(await tom.createApiKey({ name: "opener", scopes: ["sandboxes:read", "sandboxes:write", "access"] })).secret,
		);
		const [opened] = (await opener.forkSandbox(source.id, { wait: true })).items;
		expect((await tom.listPorts(opened?.id ?? "")).items.map((port) => port.port).sort()).toEqual([3000, 8080]);

		// A stopped sandbox keeps its exposed ports, so a fork of one gets them too.
		await tom.stopSandbox(source.id, { wait: true });
		const [fromStopped] = (await tom.forkSandbox(source.id, { wait: true })).items;
		expect((await tom.listPorts(fromStopped?.id ?? "")).items.map((port) => port.port).sort()).toEqual([3000, 8080]);
	});

	it("keeps a port exposed on a fork by hand while its source's ports are copied, whichever lands first", async () => {
		const stub = createStubBackend();
		const store = createMemoryStore();
		// Two control planes over the same records and machines, as replicas are: a call on one doesn't wait for work queued
		// on the other. On the second, someone exposes the fork's 3000 gated by hand around the first's copy of it (public):
		// before its exposure (the copy is then refused) or after it (theirs replaces the copy, and its record stands).
		let order: "before" | "after" = "before";
		let byHand: ((sandboxId: string) => Promise<void>) | undefined;
		const backend: SandboxBackend = {
			...stub,
			exposePort: async (sandboxId, port, how) => {
				const race = how.ifAbsent === true && port === 3000 ? byHand : undefined;
				if (race !== undefined && order === "before") await race(sandboxId);
				const made = await stub.exposePort(sandboxId, port, how);
				if (race !== undefined && order === "after") await race(sandboxId);
				return made;
			},
		};
		const { tom } = setup(backend, { store });
		const other = setup(stub, { store }).tom;
		const source = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.exposePort(source.id, { port: 3000, public: true });
		for (const each of ["before", "after"] as const) {
			order = each;
			let manual: { readonly port: number; readonly public: boolean; readonly createdAt: number } | undefined;
			byHand = async (sandboxId) => {
				manual = await other.exposePort(sandboxId, { port: 3000 });
			};
			const [fork] = (await tom.forkSandbox(source.id, { wait: true })).items;
			byHand = undefined;
			expect(manual).toMatchObject({ port: 3000, public: false });
			// The fork's record keeps the port as exposed by hand, gated (the relay's own store keeps its gate and token alike:
			// @kantel/hosts' ports tests).
			const ports = (await tom.listPorts(fork?.id ?? "")).items;
			expect(ports).toEqual([expect.objectContaining({ port: 3000, public: false, createdAt: manual?.createdAt })]);
		}
	});

	it("boots every fork in a batch when recording one's copied port fails", async () => {
		const memory = createMemoryStore();
		let failNext = false;
		const store: typeof memory = {
			...memory,
			sandboxes: {
				...memory.sandboxes,
				// The store fails the first write that adds a port once armed: the first fork's copied port.
				update: (id, change) =>
					memory.sandboxes.update(id, (current) => {
						const next = change(current);
						if (failNext && next !== undefined && next.ports.length > current.ports.length) {
							failNext = false;
							throw new Error("database down");
						}
						return next;
					}),
			},
		};
		const { tom } = setup(createStubBackend(), { store });
		const source = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.exposePort(source.id, { port: 3000, public: true });
		failNext = true;
		const forks = (await tom.forkSandbox(source.id, { count: 2, wait: true })).items;
		expect(failNext).toBe(false);
		expect(forks.map((fork) => fork.state)).toEqual(["running", "running"]);
		const ports = await Promise.all(forks.map(async (fork) => (await tom.listPorts(fork.id)).items.length));
		expect(ports).toEqual([0, 1]);
	});
});
