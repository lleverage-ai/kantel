/** The machines sandboxes are made as: sizes, custom shapes and disks, and what a snapshot asks of one. */
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { memoryOf, restoreAsked } from "../src/machine.ts";
import { PLACEHOLDER_RATES } from "../src/service.ts";
import { checkShape, microvmShapes, shapeFor } from "../src/shapes.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { hourlyRate } from "../src/usage/usage.ts";
import { failure, setup, unanswered } from "./service-fixture.ts";

describe("sandboxes", () => {
	it("makes a microVM of any shape, matching a preset by its numbers, and an isolate of the memory it asks", async () => {
		const { tom } = setup();
		const custom = await tom.createSandbox({ type: "microvm", resources: { vcpus: 3, memoryMb: 6144 }, wait: true });
		expect(custom.size).toBeUndefined();
		expect(custom.resources).toMatchObject({ vcpus: 3, memoryMb: 6144 });
		expect(custom.cost.ratePerHour).toBe(hourlyRate(PLACEHOLDER_RATES, "microvm", { vcpus: 3, memoryMb: 6144 }));
		// A fork is its source's shape.
		const [fork] = (await tom.forkSandbox(custom.id, { wait: true })).items;
		expect(fork?.resources).toMatchObject({ vcpus: 3, memoryMb: 6144 });

		const preset = await tom.createSandbox({ type: "microvm", resources: { vcpus: 4, memoryMb: 8192 }, wait: true });
		expect(preset.size).toBe("large");

		const isolate = await tom.createSandbox({ resources: { memoryMb: 384 }, wait: true });
		expect(isolate.resources).toMatchObject({ vcpus: 0, memoryMb: 384 });
		expect(isolate.cost.ratePerHour).toBe(hourlyRate(PLACEHOLDER_RATES, "isolate", { vcpus: 0, memoryMb: 384 }));
		const plain = await tom.createSandbox({ wait: true });
		expect(plain.resources).toMatchObject({ memoryMb: 256 });
	});

	it("makes a sandbox from a snapshot holding memory as the snapshot's machine, refusing another before storing it", async () => {
		const backend = createStubBackend();
		const create = vi.spyOn(backend, "create");
		const { tom } = setup(backend);
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const [paused] = (await tom.listSnapshots({ sandboxId: vm.id })).items;
		expect(paused).toMatchObject({ memory: true, size: "large" });
		const id = paused?.id ?? "";
		const before = (await tom.listSandboxes({ all: true })).items.length;

		for (const body of [
			{ resources: { vcpus: 4, memoryMb: 16_384 } },
			{ resources: { vcpus: 2, memoryMb: 8192 } },
			{ size: "small" as const },
		]) {
			const refused = await failure(tom.createSandbox({ type: "microvm", from: id, ...body }));
			expect(refused.code).toBe("invalid");
			expect(refused.message).toContain("holds its sandbox's memory");
		}
		// Nothing is stored for a refused create.
		expect((await tom.listSandboxes({ all: true })).items).toHaveLength(before);

		// Its own machine, asked by its numbers or not at all, is the snapshot's size.
		const same = await tom.createSandbox({ from: id, resources: { vcpus: 4, memoryMb: 8192 }, wait: true });
		expect(same).toMatchObject({ size: "large", state: "running" });
		const plain = await tom.createSandbox({ from: id, wait: true });
		expect(plain).toMatchObject({ size: "large", state: "running" });
		// Its backend is asked for the snapshot's own vCPUs and memory, and the disk it copies, which its host makes as the
		// snapshot's size.
		const restore = create.mock.calls.find(([spec]) => spec.sandboxId === plain.id)?.[0];
		expect(restore?.shape).toEqual(
			paused?.resources && {
				vcpus: paused.resources.vcpus,
				memoryMb: paused.resources.memoryMb,
				diskGb: paused.resources.diskGb,
			},
		);
	});

	it("checks an ask against a memory snapshot's own record, never another host's sizes", () => {
		const pause = {
			id: "snap_p",
			memory: true,
			size: "large" as const,
			resources: { vcpus: 4, memoryMb: 8192, diskGb: 50 },
		};
		expect(restoreAsked(pause, {})).toEqual({});
		expect(restoreAsked(pause, { size: "large" })).toEqual({});
		expect(restoreAsked(pause, { shape: { vcpus: 4, memoryMb: 8192 } })).toEqual({});
		expect(restoreAsked(pause, { size: "large", shape: { vcpus: 4, memoryMb: 8192 } })).toEqual({});
		// Another name is another machine, whatever its numbers somewhere.
		expect(() => restoreAsked(pause, { size: "default" })).toThrow(/holds its sandbox's memory/);
		expect(() => restoreAsked(pause, { shape: { vcpus: 4, memoryMb: 16_384 } })).toThrow(/size large, 4 vCPU/);
		// One recording a size alone can't be checked against numbers: only its name or nothing.
		const named = { id: "snap_n", memory: true, size: "large" as const };
		expect(restoreAsked(named, { size: "large" })).toEqual({});
		expect(() => restoreAsked(named, { shape: { vcpus: 4, memoryMb: 8192 } })).toThrow(/size large\)/);
		// The disk alone, or no machine recorded: any ask, as before.
		expect(restoreAsked({ ...pause, memory: false }, { size: "small" })).toEqual({ size: "small" });
		expect(restoreAsked({ id: "snap_o", memory: true }, { size: "small" })).toEqual({ size: "small" });
	});

	it("resizes a sandbox made from a snapshot of the disk alone", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { wait: true });
		const [stopped] = (await tom.listSnapshots({ sandboxId: vm.id })).items;
		expect(stopped?.memory).toBe(false);
		const bigger = await tom.createSandbox({
			from: stopped?.id ?? "",
			resources: { vcpus: 4, memoryMb: 16_384 },
			wait: true,
		});
		expect(bigger.resources).toMatchObject({ vcpus: 4, memoryMb: 16_384 });
	});

	it("refuses a sandbox with less memory than its saved snapshot's least, and keeps the least through a replace", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		const saved = await tom.saveSnapshot({ name: "monorepo-checks", sandboxId: vm.id, minMemoryMb: 16_384 });
		expect(saved.minMemoryMb).toBe(16_384);
		expect((await tom.getSnapshot(saved.id)).minMemoryMb).toBe(16_384);

		const before = (await tom.listSandboxes({ all: true })).items.length;
		// Its own machine (large, 8 GB), another size and a smaller shape: each refused before anything is made.
		for (const body of [{}, { size: "small" as const }, { resources: { vcpus: 8, memoryMb: 8192 } }]) {
			const refused = await failure(tom.createSandbox({ from: saved.id, ...body }));
			expect(refused.code).toBe("invalid");
			expect(refused.message).toContain("needs at least 16 GB of memory (16384 MB)");
		}
		expect((await tom.listSandboxes({ all: true })).items.length).toBe(before);

		const enough = await tom.createSandbox({ from: saved.id, resources: { vcpus: 8, memoryMb: 16_384 }, wait: true });
		expect(enough.resources).toMatchObject({ vcpus: 8, memoryMb: 16_384 });

		// A replace keeps it unless it says otherwise; 0 is none.
		const replaced = await tom.saveSnapshot({ name: "monorepo-checks", sandboxId: vm.id, replace: true });
		expect(replaced.minMemoryMb).toBe(16_384);
		const cleared = await tom.saveSnapshot({
			name: "monorepo-checks",
			sandboxId: vm.id,
			replace: true,
			minMemoryMb: 0,
		});
		expect(cleared.minMemoryMb).toBeUndefined();
		const any = await tom.createSandbox({ from: cleared.id, wait: true });
		expect(any.state).toBe("running");

		const isolate = await tom.createSandbox({ type: "isolate", wait: true });
		const wrongType = await failure(tom.saveSnapshot({ name: "iso", sandboxId: isolate.id, minMemoryMb: 1024 }));
		expect(wrongType.code).toBe("invalid");

		// Its source sandbox deleted: still checked, on the host that holds it.
		const kept = await tom.saveSnapshot({ name: "kept", sandboxId: vm.id, minMemoryMb: 16_384 });
		await tom.deleteSandbox(vm.id);
		for (const body of [{}, { size: "large" as const }]) {
			expect((await failure(tom.createSandbox({ from: kept.id, ...body }))).message).toContain("needs at least 16 GB");
		}
	});

	it("knows a size's memory only where the hosts it may go to agree on it", () => {
		const large = (memoryMb: number) => ({ name: "large" as const, vcpus: 4, memoryMb, diskGb: 40 });
		expect(memoryOf({ size: "large" }, [large(8192)])).toBe(8192);
		expect(memoryOf({ size: "large" }, [large(8192), large(8192)])).toBe(8192);
		expect(memoryOf({ size: "large" }, [large(16_384), large(8192)])).toBeUndefined();
		expect(memoryOf({ size: "large", shape: { vcpus: 8, memoryMb: 16_384 } }, [large(8192)])).toBe(16_384);
		// Its copied machine's, where it is that one.
		const copies = { size: "large" as const, resources: { vcpus: 4, memoryMb: 12_288, diskGb: 40 } };
		expect(memoryOf({ size: "large" }, [large(8192)], copies)).toBe(12_288);
		expect(memoryOf(undefined, [large(8192)])).toBeUndefined();
	});

	it("refuses a shape it can't make", async () => {
		const { tom } = setup();
		const refusals = [
			{ resources: { memoryMb: 600 } },
			{ resources: { memoryMb: 1024 } },
			{ resources: { vcpus: 2, memoryMb: 256 } },
			{ type: "microvm", resources: { memoryMb: 2048 } },
			{ type: "microvm", resources: { vcpus: 1, memoryMb: 16_384 } },
			{ type: "microvm", resources: { vcpus: 2, memoryMb: 3000 } },
			{ type: "microvm", resources: { vcpus: 2, memoryMb: 2048 }, size: "small" },
		] as const;
		for (const body of refusals) expect((await failure(tom.createSandbox(body))).code).toBe("invalid");
	});

	it("prices by vCPU and GB an hour", () => {
		const rates = { currency: "USD", microvmPerVcpuHour: 0.01, microvmPerGbHour: 0.002, isolatePerGbHour: 0.02 };
		expect(hourlyRate(rates, "microvm", { vcpus: 2, memoryMb: 4096 })).toBe(0.028);
		expect(hourlyRate(rates, "isolate", { vcpus: 0, memoryMb: 512 })).toBe(0.01);
		expect(checkShape("microvm", { vcpus: 2, memoryMb: 768 }, [{ vcpus: 2, memoryMb: 768 }])).toEqual({
			vcpus: 2,
			memoryMb: 768,
		});
	});

	it("makes a microVM with the disk it asks for, apart from its vCPUs and memory, and keeps it through fork and start", async () => {
		const { tom } = setup();
		const shapes = await tom.getSandboxShapes();
		// From the least the hosts give (the smallest preset's) to the most, the default preset's by default.
		expect(shapes.microvm?.diskGb).toEqual({ min: 10, max: 1024, step: 1, default: 20 });

		const custom = await tom.createSandbox({
			type: "microvm",
			resources: { vcpus: 4, memoryMb: 2048, diskGb: 64 },
			wait: true,
		});
		// Named by the preset its vCPUs and memory are, whatever its disk.
		expect(custom.size).toBe("default");
		expect(custom.resources).toEqual({ vcpus: 4, memoryMb: 2048, diskGb: 64 });
		// Disk isn't priced.
		expect(custom.cost.ratePerHour).toBe(hourlyRate(PLACEHOLDER_RATES, "microvm", { vcpus: 4, memoryMb: 2048 }));

		// A disk alone goes to the default size's vCPUs and memory, or a named size's.
		const alone = await tom.createSandbox({ type: "microvm", resources: { diskGb: 100 }, wait: true });
		expect(alone.resources).toEqual({ vcpus: 4, memoryMb: 2048, diskGb: 100 });
		const sized = await tom.createSandbox({ type: "microvm", size: "large", resources: { diskGb: 120 }, wait: true });
		expect(sized.resources).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 120 });

		// A fork, from a snapshot or live, has its source's disk; so does a start fresh from its snapshot.
		const [fork] = (await tom.forkSandbox(custom.id, { wait: true })).items;
		expect(fork?.resources).toEqual({ vcpus: 4, memoryMb: 2048, diskGb: 64 });
		await tom.stopSandbox(custom.id, { wait: true });
		const started = await tom.startSandbox(custom.id, { wait: true });
		expect(started.resources).toEqual({ vcpus: 4, memoryMb: 2048, diskGb: 64 });
		const saved = await tom.saveSnapshot({ name: "disk", sandboxId: custom.id });
		const fromSaved = await tom.createSandbox({ type: "microvm", from: saved.id, wait: true });
		expect(fromSaved.resources).toMatchObject({ diskGb: 64 });
		// Another vCPU count and memory, as the console sends them, or another size: still the snapshot's disk, where it
		// is bigger than theirs.
		const reshaped = await tom.createSandbox({
			type: "microvm",
			from: saved.id,
			resources: { vcpus: 4, memoryMb: 2048 },
			wait: true,
		});
		expect(reshaped.resources).toEqual({ vcpus: 4, memoryMb: 2048, diskGb: 64 });
		const larger = await tom.createSandbox({
			type: "microvm",
			from: saved.id,
			resources: { vcpus: 4, memoryMb: 8192 },
			wait: true,
		});
		expect(larger.resources).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 64 });
		const [sizedFork] = (await tom.forkSandbox(custom.id, { snapshotId: saved.id, size: "large", wait: true })).items;
		expect(sizedFork?.resources).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 64 });
		// A size whose own disk is bigger: that size, whole.
		const [xlarge] = (await tom.forkSandbox(custom.id, { snapshotId: saved.id, size: "xlarge", wait: true })).items;
		expect(xlarge?.resources).toEqual({ vcpus: 8, memoryMb: 16384, diskGb: 80 });
		expect(xlarge?.size).toBe("xlarge");
		// A disk another preset has too (large's 50 GB), or smaller than its own size's: still the snapshot's, with its own
		// vCPUs and memory as the console sends them, or with others.
		for (const [size, diskGb, vcpus, memoryMb] of [
			["small", 50, 1, 1024],
			["default", 15, 4, 2048],
		] as const) {
			const made = await tom.createSandbox({ type: "microvm", size, resources: { diskGb }, wait: true });
			const kept = await tom.saveSnapshot({ name: `${size}-${diskGb}`, sandboxId: made.id });
			const same = await tom.createSandbox({
				type: "microvm",
				from: kept.id,
				resources: { vcpus, memoryMb },
				wait: true,
			});
			expect(same.resources).toEqual({ vcpus, memoryMb, diskGb });
		}
		const small = await tom.createSandbox({ type: "microvm", size: "small", resources: { diskGb: 40 }, wait: true });
		const smallKept = await tom.saveSnapshot({ name: "small-kept", sandboxId: small.id });
		const wider = await tom.createSandbox({
			type: "microvm",
			from: smallKept.id,
			resources: { vcpus: 4, memoryMb: 2048 },
			wait: true,
		});
		expect(wider.resources).toEqual({ vcpus: 4, memoryMb: 2048, diskGb: 40 });
		const [defaultFork] = (await tom.forkSandbox(small.id, { snapshotId: smallKept.id, size: "default", wait: true }))
			.items;
		expect(defaultFork?.resources).toEqual({ vcpus: 4, memoryMb: 2048, diskGb: 40 });
	});

	it("grows a snapshot's disk to the disk a create from it asks for, never shrinking it", async () => {
		const backend = createStubBackend();
		const create = vi.spyOn(backend, "create");
		const { tom } = setup(backend);
		const custom = await tom.createSandbox({
			type: "microvm",
			resources: { vcpus: 2, memoryMb: 4096, diskGb: 64 },
			wait: true,
		});
		const saved = await tom.saveSnapshot({ name: "disk", sandboxId: custom.id });
		expect(saved.resources).toMatchObject({ diskGb: 64 });
		const sentShape = () => create.mock.calls.at(-1)?.[0].shape;

		// A disk alone: the snapshot's machine, its disk grown; the host is asked for that disk.
		const alone = await tom.createSandbox({ type: "microvm", from: saved.id, resources: { diskGb: 200 }, wait: true });
		expect(alone.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 200 });
		expect(sentShape()).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 200 });
		// Beside its own vCPUs and memory, as rebuild scripts send them, or others.
		const own = await tom.createSandbox({
			from: saved.id,
			resources: { vcpus: 2, memoryMb: 4096, diskGb: 100 },
			wait: true,
		});
		expect(own.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 100 });
		const wider = await tom.createSandbox({
			from: saved.id,
			resources: { vcpus: 4, memoryMb: 8192, diskGb: 100 },
			wait: true,
		});
		expect(wider.resources).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 100 });
		expect(sentShape()).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 100 });
		// Beside a size: that size's vCPUs and memory, the disk asked for.
		const sized = await tom.createSandbox({
			from: saved.id,
			size: "xlarge",
			resources: { diskGb: 120 },
			wait: true,
		});
		expect(sized.resources).toEqual({ vcpus: 8, memoryMb: 16_384, diskGb: 120 });
		// Its own disk changes nothing.
		const same = await tom.createSandbox({ from: saved.id, resources: { diskGb: 64 }, wait: true });
		expect(same.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 64 });
		// A fork of the grown one, and a snapshot of it, keep the grown disk.
		const regrown = await tom.saveSnapshot({ name: "grown", sandboxId: alone.id });
		expect(regrown.resources).toMatchObject({ diskGb: 200 });
		const fromGrown = await tom.createSandbox({ from: regrown.id, wait: true });
		expect(fromGrown.resources).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 200 });

		const before = (await tom.listSandboxes({ all: true })).items.length;
		// Smaller than the snapshot's, or out of range: refused, nothing stored.
		const smaller = await failure(tom.createSandbox({ from: saved.id, resources: { diskGb: 32 } }));
		expect(smaller.code).toBe("invalid");
		expect(smaller.message).toBe(
			"Snapshot disk has a 64 GB disk, and a sandbox made from it can't have less: ask for diskGb of at least 64, or leave it out",
		);
		for (const diskGb of [0, 70.5, 5000]) {
			expect((await failure(tom.createSandbox({ from: saved.id, resources: { diskGb } }))).code).toBe("invalid");
		}
		// More than any host gives a fresh custom disk (getSandboxShapes' microvm.diskGb.max): not_supported, as for one.
		const shapes = await tom.getSandboxShapes();
		const max = shapes.microvm?.diskGb?.max ?? 0;
		const big = await failure(tom.createSandbox({ from: saved.id, resources: { diskGb: max + 1 } }));
		expect(big.code).toBe("not_supported");
		expect(big.message).toContain(`a ${max + 1} GB disk`);
		expect((await tom.listSandboxes({ all: true })).items).toHaveLength(before);
	});

	it("refuses a grown disk from a snapshot that holds memory, which restores into its own machine", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const [paused] = (await tom.listSnapshots({ sandboxId: vm.id })).items;
		expect(paused).toMatchObject({ memory: true, size: "large" });
		const own = paused?.resources?.diskGb ?? 0;
		const refused = await failure(
			tom.createSandbox({ type: "microvm", from: paused?.id ?? "", resources: { diskGb: own + 10 } }),
		);
		expect(refused.code).toBe("invalid");
		expect(refused.message).toContain("holds its sandbox's memory, so a sandbox made from it keeps its");
		// Its own disk is that machine's: allowed.
		const same = await tom.createSandbox({ from: paused?.id ?? "", resources: { diskGb: own }, wait: true });
		expect(same.resources).toMatchObject({ vcpus: 4, memoryMb: 8192, diskGb: own });
	});

	it("refuses a disk out of range, on an isolate, or beside a size's vCPUs and memory", async () => {
		const { tom } = setup();
		const invalid = [
			{ type: "microvm", resources: { vcpus: 2, memoryMb: 4096, diskGb: 0 } },
			{ type: "microvm", resources: { vcpus: 2, memoryMb: 4096, diskGb: 2.5 } },
			{ type: "microvm", resources: { diskGb: 5000 } },
			{ resources: { memoryMb: 256, diskGb: 20 } },
			{ resources: { diskGb: 20 } },
			{ type: "microvm", size: "large", resources: { memoryMb: 8192, diskGb: 60 } },
		] as const;
		for (const body of invalid) expect((await failure(tom.createSandbox(body))).code).toBe("invalid");
		// Within what the API takes but more than any host gives: not_supported, before anything is stored.
		const big = await failure(
			tom.createSandbox({ type: "microvm", resources: { vcpus: 2, memoryMb: 4096, diskGb: 2000 } }),
		);
		expect(big.code).toBe("not_supported");
		expect(big.message).toMatch(/2000 GB disk/);
		const tiny = await failure(tom.createSandbox({ type: "microvm", resources: { diskGb: 4 } }));
		expect(tiny.code).toBe("not_supported");
	});

	it("offers a disk apart from the vCPUs and memory only where a host makes custom shapes", () => {
		const host = {
			id: "h",
			name: "h",
			version: "1",
			os: "linux",
			arch: "x86_64",
			tiers: ["microvm"],
			kvm: true,
			nestedVirtualisation: false,
			capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 300 },
			labels: {},
		} as const;
		const sizes = [
			{ name: "small", vcpus: 1, memoryMb: 1024, diskGb: 10 },
			{ name: "default", vcpus: 2, memoryMb: 2048, diskGb: 20 },
		] as const;
		expect(microvmShapes([host], sizes)).not.toHaveProperty("diskGb");
		const custom = { ...host, features: ["custom-shapes"] };
		// A host from before it said its limits: its smallest preset's disk, at most its free disk.
		expect(microvmShapes([custom], sizes)?.diskGb).toEqual({ min: 10, max: 300, step: 1, default: 20 });
		// One that says: its limits, the most no more than its free disk; across hosts, the least and the most.
		const said = { ...custom, disk: { minGb: 15, maxGb: 200 } };
		expect(microvmShapes([said], sizes)?.diskGb).toEqual({ min: 15, max: 200, step: 1, default: 20 });
		// One without room for its least offers none, and with no other host, no disk may be chosen.
		const full = { ...said, id: "full", capacity: { ...host.capacity, diskGb: 5 } };
		expect(microvmShapes([full], sizes)).not.toHaveProperty("diskGb");
		// The free disk it last reported, not what it had when it started: more or less, and none free as none.
		expect(microvmShapes([{ ...said, freeDiskGb: 120 }], sizes)?.diskGb).toMatchObject({ max: 120 });
		expect(microvmShapes([{ ...full, freeDiskGb: 180 }], sizes)?.diskGb).toMatchObject({ max: 180 });
		expect(microvmShapes([{ ...said, freeDiskGb: 0 }], sizes)).not.toHaveProperty("diskGb");
		expect(microvmShapes([{ ...said, freeDiskGb: 0 }], sizes)?.custom).toBe(true);
		// A full host with a big least adds nothing to another's range.
		const bigFull = { ...said, id: "big", disk: { minGb: 1000, maxGb: 2000 }, freeDiskGb: 0 };
		const small = { ...said, id: "small", disk: { minGb: 10, maxGb: 100 }, freeDiskGb: 100 };
		expect(microvmShapes([bigFull, small], sizes)?.diskGb).toEqual({ min: 10, max: 100, step: 1, default: 20 });
		const roomy = {
			...said,
			id: "roomy",
			disk: { minGb: 30, maxGb: 2000 },
			capacity: { ...host.capacity, diskGb: 900 },
		};
		expect(microvmShapes([said, roomy], sizes)?.diskGb).toEqual({ min: 15, max: 900, step: 1, default: 20 });

		// A whole shape with a disk, checked against the hosts' limits.
		expect(shapeFor("microvm", { vcpus: 3, memoryMb: 4096, diskGb: 150 }, [said], sizes)).toEqual({
			vcpus: 3,
			memoryMb: 4096,
			diskGb: 150,
		});
		expect(() => shapeFor("microvm", { vcpus: 3, memoryMb: 4096, diskGb: 250 }, [said], sizes)).toThrow(/250 GB disk/);
		// A preset's own numbers and disk need no custom shapes; another disk does.
		expect(shapeFor("microvm", { vcpus: 2, memoryMb: 2048, diskGb: 20 }, [host], sizes)).toMatchObject({ diskGb: 20 });
		expect(() => shapeFor("microvm", { vcpus: 2, memoryMb: 2048, diskGb: 40 }, [host], sizes)).toThrow(
			/No host this sandbox may use/,
		);
		// A disk alone is the default size's (`sandboxMachine`).
		expect(shapeFor("microvm", { diskGb: 40 }, [said], sizes)).toBeUndefined();
		// A host from before it said its limits is admitted as placement admits it, 1 to 4096 GB, whatever the slider
		// offers.
		for (const diskGb of [5, 1500, 4096]) {
			expect(shapeFor("microvm", { vcpus: 3, memoryMb: 4096, diskGb }, [custom], sizes)).toMatchObject({ diskGb });
		}
		// A preset's disk outside the limits, as a custom shape given it by default records it: admitted, as placement does.
		const high = { ...custom, disk: { minGb: 60, maxGb: 200 } };
		expect(shapeFor("microvm", { vcpus: 3, memoryMb: 4096, diskGb: 20 }, [high], sizes)).toMatchObject({ diskGb: 20 });
		expect(() => shapeFor("microvm", { vcpus: 3, memoryMb: 4096, diskGb: 30 }, [high], sizes)).toThrow(/30 GB disk/);
	});

	it("offers a host's presets, and any shape where it makes them", () => {
		const host = {
			id: "h",
			name: "h",
			version: "1",
			os: "linux",
			arch: "x86_64",
			tiers: ["microvm"],
			kvm: true,
			nestedVirtualisation: false,
			capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 200 },
			labels: {},
		} as const;
		const sizes = [{ name: "default", vcpus: 2, memoryMb: 2048, diskGb: 20 }] as const;
		const named = microvmShapes([host], sizes);
		expect(named).toMatchObject({ vcpus: { max: 2 }, memoryMb: { max: 2048 }, custom: false });
		const custom = microvmShapes([{ ...host, features: ["custom-shapes"] }], sizes);
		expect(custom).toMatchObject({ vcpus: { max: 8 }, memoryMb: { max: 16_384 }, custom: true });
		expect(custom?.presets).toEqual([{ name: "default", vcpus: 2, memoryMb: 2048, diskGb: 20 }]);
		expect(microvmShapes([], sizes)).toBeUndefined();
	});

	it("keeps hosts' different shapes under one name apart", () => {
		const host = {
			id: "a",
			name: "a",
			version: "1",
			os: "linux",
			arch: "x86_64",
			tiers: ["microvm"],
			kvm: true,
			nestedVirtualisation: false,
			capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 200 },
			labels: {},
			features: ["custom-shapes"],
		} as const;
		const four = { ...host, sizes: [{ name: "default" as const, vcpus: 4, memoryMb: 2048, diskGb: 20 }] };
		const two = { ...host, id: "b", sizes: [{ name: "default" as const, vcpus: 2, memoryMb: 4096, diskGb: 40 }] };
		const shapes = microvmShapes([four, two], []);
		expect(shapes?.presets).toEqual([
			{ name: "default", vcpus: 2, memoryMb: 4096, diskGb: 40 },
			{ name: "default", vcpus: 4, memoryMb: 2048, diskGb: 20 },
		]);
		// The same shape on both: one entry.
		const same = microvmShapes([four, { ...four, id: "c" }], []);
		expect(same?.presets).toEqual([{ name: "default", vcpus: 4, memoryMb: 2048, diskGb: 20 }]);
	});

	it("checks a shape against the hosts this create may use only, however full they are", () => {
		const host = {
			id: "named",
			name: "named",
			version: "1",
			os: "linux",
			arch: "x86_64",
			tiers: ["microvm"],
			kvm: true,
			nestedVirtualisation: false,
			capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 200 },
			labels: {},
		} as const;
		const sizes = [{ name: "default", vcpus: 2, memoryMb: 2048, diskGb: 20 }] as const;
		const custom = { vcpus: 3, memoryMb: 6144 };
		// Only named sizes where it may go: another account's upgraded host doesn't count.
		expect(() => shapeFor("microvm", custom, [host], sizes)).toThrow(/No host this sandbox may use/);
		expect(shapeFor("microvm", { vcpus: 2, memoryMb: 2048 }, [host], sizes)).toEqual({ vcpus: 2, memoryMb: 2048 });
		expect(shapeFor("microvm", custom, [{ ...host, features: ["custom-shapes"] }], sizes)).toEqual(custom);
		// From a snapshot it boots on the snapshot's host as it was.
		expect(shapeFor("microvm", custom, [host], sizes, false)).toEqual(custom);
		expect(shapeFor("isolate", undefined, [], sizes)).toEqual({ vcpus: 0, memoryMb: 256 });
		expect(shapeFor("microvm", undefined, [], sizes)).toBeUndefined();
	});

	it.each([
		{ how: "stopped", keepMemory: false, state: "stopped", reason: "A stop was asked for" },
		{ how: "paused", keepMemory: true, state: "paused", reason: "A stop was asked for" },
		{ how: "stopped for idling", idle: true, keepMemory: false, state: "stopped", reason: "idle-stop" },
	])("makes a stop again whose gateway went before its host was asked: $how", async (each) => {
		let clock = Date.UTC(2026, 0, 1);
		const store = createMemoryStore();
		const stub = createStubBackend({ now: () => clock });
		const wakes: number[] = [];
		// The gateway goes as it asks: what it hears of it, long after, is nobody's.
		const asked = unanswered();
		const gone = setup(
			{ ...stub, stop: () => asked.promise },
			{
				now: () => clock,
				store,
				duties: { mode: "alarm", wakeAt: (at) => void wakes.push(at) },
			},
		);
		const box = await gone.tom.createSandbox({
			type: "microvm",
			autoStopMinutes: null,
			wait: true,
			...(each.idle === true ? { idleStopMinutes: 1 } : {}),
		});
		if (each.idle === true) {
			clock += 10 * 60_000;
			await gone.api.service.sweep();
		} else await gone.tom.stopSandbox(box.id, { keepMemory: each.keepMemory });
		expect((await store.sandboxes.get(box.id))?.state).toBe("stopping");
		const lapses = clock + 5 * 60_000;
		expect(wakes).toContain(lapses);

		const next = setup(stub, { now: () => clock, store });
		// Its gateway may still be at it until its claim lapses.
		expect(await next.api.service.runDuties()).toBe(lapses);
		expect((await store.sandboxes.get(box.id))?.state).toBe("stopping");
		clock = lapses;
		await next.api.service.runDuties();
		await next.api.service.idle();
		expect(await store.sandboxes.get(box.id)).toMatchObject({ state: each.state, reason: each.reason });
		expect(await next.api.service.runDuties()).toBeUndefined();
		asked.reject(new KantelError("not_found", "No such sandbox"));
		await gone.api.service.idle();
		expect((await store.sandboxes.get(box.id))?.state).toBe(each.state);
	});
});
