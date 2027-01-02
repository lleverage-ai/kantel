import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { doublings, onStep, sliderKey, sliderPercent, sliderStops, sliderValue } from "../../primitives/slider.tsx";
import {
	customShapes,
	DEFAULT_SANDBOX_SHAPES,
	diskGiven,
	diskRangeFor,
	fitDisk,
	fitMemory,
	memoryRangeFor,
	memoryText,
	microvmsAvailable,
	onGrid,
	presetOf,
	type SandboxShapes,
	sandboxSpec,
	shapeAllowed,
	shapeCentsPerHour,
	shapeCreatable,
	shapeOffered,
	sizeText,
	unlikeTemplate,
	vcpuRangeFor,
} from "../compute-model.ts";
import { DiskField, NewSandboxDialog, ShapeFields } from "./new-sandbox.tsx";
import { type NewSandboxAsk, newSandboxInput, optionsText } from "./new-sandbox-form.ts";

describe("sandbox shapes", () => {
	it("isolates take 128 to 512 MB in 64 MB steps, 256 by default", () => {
		expect(DEFAULT_SANDBOX_SHAPES.isolate.memoryMb).toEqual({ min: 128, max: 512, step: 64, default: 256 });
	});

	it("ties a microVM's memory to its vCPUs", () => {
		// 512 MB to 8 GB a vCPU, within 512 MB and 32 GB.
		expect(memoryRangeFor(DEFAULT_SANDBOX_SHAPES, 1)).toMatchObject({ min: 512, max: 8192 });
		expect(memoryRangeFor(DEFAULT_SANDBOX_SHAPES, 4)).toMatchObject({ min: 2048, max: 32768 });
		expect(memoryRangeFor(DEFAULT_SANDBOX_SHAPES, 16)).toMatchObject({ min: 8192, max: 32768 });
		// Memory moves into range when the vCPUs change.
		expect(fitMemory(DEFAULT_SANDBOX_SHAPES, 1, 16384)).toBe(8192);
		expect(fitMemory(DEFAULT_SANDBOX_SHAPES, 16, 1024)).toBe(8192);
		expect(fitMemory(DEFAULT_SANDBOX_SHAPES, 4, 8192)).toBe(8192);
	});

	it("prices a shape from its vCPUs and memory, and only where there are rates", () => {
		expect(shapeCentsPerHour(DEFAULT_SANDBOX_SHAPES, "microvm", { vcpus: 4, memoryMb: 8192 })).toBe(4);
		expect(shapeCentsPerHour(DEFAULT_SANDBOX_SHAPES, "microvm", { vcpus: 5, memoryMb: 8192 })).toBe(4.75);
		expect(shapeCentsPerHour(DEFAULT_SANDBOX_SHAPES, "isolate", { vcpus: 0, memoryMb: 256 })).toBe(0.5);
		const { rates: _, ...free } = DEFAULT_SANDBOX_SHAPES;
		expect(shapeCentsPerHour(free, "microvm", { vcpus: 4, memoryMb: 8192 })).toBeUndefined();
	});

	it("names a shape that is a preset, and no other", () => {
		const large = { vcpus: 4, memoryMb: 8192 };
		const custom = { vcpus: 5, memoryMb: 8192 };
		expect(presetOf(DEFAULT_SANDBOX_SHAPES, large)?.name).toBe("large");
		expect(presetOf(DEFAULT_SANDBOX_SHAPES, custom)).toBeUndefined();
	});

	it("writes memory and an isolate's shared CPU", () => {
		expect(memoryText(256)).toBe("256 MB");
		expect(memoryText(2048)).toBe("2 GB");
		expect(memoryText(1536)).toBe("1.5 GB");
		expect(sizeText({ vcpus: 0, memoryGb: 0.25 })).toBe("Shared CPU, 256 MB");
		expect(sizeText({ vcpus: 4, memoryGb: 8 })).toBe("4 vCPU, 8 GB");
	});

	it("counts an isolate with no resources as the default isolate, never a microVM size", () => {
		const unshaped = sandboxSpec({ kind: "isolate" });
		expect(unshaped).toEqual({ vcpus: 0, memoryGb: 0.25, diskGb: 0 });
		expect(sizeText(unshaped)).toBe("Shared CPU, 256 MB");
		const given = { vcpus: 0, memoryGb: 0.375, diskGb: 0 };
		expect(sandboxSpec({ kind: "isolate", resources: given })).toBe(given);
		// One that asked for 512 MB reads as that while it starts.
		expect(sandboxSpec({ kind: "isolate", shape: { vcpus: 0, memoryGb: 0.5 } })).toEqual({
			vcpus: 0,
			memoryGb: 0.5,
			diskGb: 0,
		});
	});

	it("shows a microVM's asked shape until its host says, and never a sample size's figures", () => {
		// A custom 4 vCPU, 16 GB microVM while it starts: its shape, no disk yet.
		const starting = sandboxSpec({ kind: "microvm", shape: { vcpus: 4, memoryGb: 16 } });
		expect(starting).toEqual({ vcpus: 4, memoryGb: 16 });
		expect(sizeText(starting)).toBe("4 vCPU, 16 GB");
		// Once its host says, what it got.
		const placed = { vcpus: 4, memoryGb: 16, diskGb: 50 };
		expect(sandboxSpec({ kind: "microvm", shape: { vcpus: 4, memoryGb: 16 }, resources: placed })).toBe(placed);
		// Neither (a named size not placed yet, or made before shapes): unknown, not the sample small's 2 vCPU, 4 GB.
		expect(sandboxSpec({ kind: "microvm" })).toBeUndefined();
		expect(sizeText(undefined)).toBe("–");
	});
});

describe("slider steps", () => {
	it("puts a value on a step within the range", () => {
		expect(onStep(300, 128, 512, 64)).toBe(320);
		expect(onStep(9000, 128, 512, 64)).toBe(512);
		expect(onStep(0, 128, 512, 64)).toBe(128);
		expect(onStep(5, 1, 1, 1)).toBe(1);
	});

	it("spaces a slider's marks evenly, with every step between them reached by pointer and by key", () => {
		expect(doublings(2048, 32768)).toEqual([4096, 8192, 16384]);
		expect(doublings(1536, 8192)).toEqual([3072, 6144]);
		expect(doublings(0, 8192)).toEqual([]);
		const stops = sliderStops(1, 16, [8, 2, 4, 4, 16, 32]);
		expect(stops).toEqual([1, 2, 4, 8, 16]);
		expect(stops.map((stop) => sliderPercent(stop, stops))).toEqual([0, 25, 50, 75, 100]);
		for (let vcpus = 1; vcpus <= 16; vcpus += 1) {
			expect(sliderValue(sliderPercent(vcpus, stops), stops)).toBeCloseTo(vcpus);
			expect(sliderKey("ArrowRight", vcpus, 1, 16, 1)).toBe(Math.min(16, vcpus + 1));
		}
		expect(sliderKey("Home", 5, 1, 16, 1)).toBe(1);
		expect(sliderKey("PageUp", 128, 128, 512, 64)).toBe(192);
		expect(sliderKey("Tab", 5, 1, 16, 1)).toBeUndefined();
		// One value alone, and values past the ends.
		expect(sliderPercent(1, sliderStops(1, 1))).toBe(0);
		expect([sliderPercent(0, stops), sliderPercent(99, stops)]).toEqual([0, 100]);
	});
});

describe("New sandbox's shapes, as the hosts make them", () => {
	// Older hosts: only their presets, and no disk off them.
	const { diskGb: _disk, ...noDisk } = DEFAULT_SANDBOX_SHAPES.microvm;
	const presetsOnly: SandboxShapes = { ...DEFAULT_SANDBOX_SHAPES, microvm: { ...noDisk, custom: false } };
	const fields = (shapes: SandboxShapes, shape: { vcpus: number; memoryMb: number }) =>
		renderToStaticMarkup(
			createElement(ShapeFields, {
				kind: "microvm",
				shapes,
				hosting: "self-hosted",
				shape,
				onVcpus: () => {},
				onMemory: () => {},
				onPreset: () => {},
			}),
		);
	const disk = (shapes: SandboxShapes, options: { diskGb?: number; kept?: boolean; inherited?: boolean } = {}) =>
		renderToStaticMarkup(
			createElement(DiskField, { shapes, diskGb: options.diskGb, ...options, onDisk: () => {} } as ComponentProps<
				typeof DiskField
			>),
		);

	it("offers a disk where the hosts take one off their presets, and not from a snapshot, which keeps its own", () => {
		const html = disk(DEFAULT_SANDBOX_SHAPES, { diskGb: 80 });
		expect(html).toContain(">Disk<");
		expect(html).toContain('aria-valuetext="80 GB"');
		expect(html).toMatch(/>10 GB<.*>500 GB</);
		// Untouched, it is the shapes' default: the default preset's 20 GB.
		expect(disk(DEFAULT_SANDBOX_SHAPES)).toContain('aria-valuetext="20 GB"');
		// From a snapshot: no disk to choose, and it says why.
		const kept = disk(DEFAULT_SANDBOX_SHAPES, { kept: true });
		expect(kept).not.toContain('type="range"');
		expect(kept).toContain("A sandbox made from a snapshot keeps its disk.");
		// A template's own machine: its host gives the disk, so none shows as chosen until one is.
		const inherited = disk(DEFAULT_SANDBOX_SHAPES, { inherited: true });
		expect(inherited).not.toContain('type="range"');
		expect(inherited).toContain("Choose a disk");
		// Hosts that take no disk off their presets: none is offered, whether they make other shapes or only presets.
		expect(disk({ ...DEFAULT_SANDBOX_SHAPES, microvm: noDisk })).toBe("");
		expect(disk(presetsOnly)).toBe("");
		// Only presets, even where a disk range is said: each preset's own disk.
		const listed = { ...DEFAULT_SANDBOX_SHAPES, microvm: { ...DEFAULT_SANDBOX_SHAPES.microvm, custom: false } };
		expect(diskRangeFor(listed)).toBeUndefined();
		expect(disk(listed)).toBe("");
	});

	it("copies a size without its disk where the hosts would give it one, rather than not at all", () => {
		const large = { vcpus: 8, memoryMb: 16384, diskGb: 120 };
		expect(shapeOffered(DEFAULT_SANDBOX_SHAPES, "microvm", large)).toEqual(large);
		expect(shapeOffered(presetsOnly, "microvm", large)).toEqual({ vcpus: 8, memoryMb: 16384 });
		// A disk past what they take now, too.
		expect(shapeOffered(DEFAULT_SANDBOX_SHAPES, "microvm", { ...large, diskGb: 900 })).toEqual({
			vcpus: 8,
			memoryMb: 16384,
		});
		// vCPUs and memory they can't make aren't copied.
		expect(shapeOffered(presetsOnly, "microvm", { vcpus: 3, memoryMb: 5120, diskGb: 60 })).toBeUndefined();
	});

	it("tells a size of its own from the one its template makes", () => {
		const spec = { vcpus: 2, memoryMb: 4096 };
		// The smallest preset's with its memory, as the host's.
		expect(diskGiven(DEFAULT_SANDBOX_SHAPES, spec)).toBe(50);
		expect(diskGiven(DEFAULT_SANDBOX_SHAPES, { vcpus: 3, memoryMb: 9216 })).toBe(80);
		expect(diskGiven(DEFAULT_SANDBOX_SHAPES, { vcpus: 32, memoryMb: 65536 })).toBe(80);
		expect(unlikeTemplate(DEFAULT_SANDBOX_SHAPES, { ...spec, diskGb: 50 }, spec)).toBe(false);
		expect(unlikeTemplate(DEFAULT_SANDBOX_SHAPES, spec, spec)).toBe(false);
		expect(unlikeTemplate(DEFAULT_SANDBOX_SHAPES, { ...spec, diskGb: 100 }, spec)).toBe(true);
		expect(unlikeTemplate(DEFAULT_SANDBOX_SHAPES, { vcpus: 4, memoryMb: 8192, diskGb: 50 }, spec)).toBe(true);
	});

	it("says what the folded options are set to, and names only what was picked", () => {
		const none = { from: undefined, environments: [], diskGb: undefined, pool: undefined, host: undefined };
		expect(optionsText({ ...none, autoStop: "60", idleStop: "never", diskGb: 60 })).toBe(
			"stops after 1 hour, 60 GB disk",
		);
		expect(optionsText({ ...none, autoStop: "never", idleStop: "never" })).toBe("never stops");
		expect(
			optionsText({
				from: "node-web",
				environments: ["backend-dev", "evals"],
				autoStop: "480",
				idleStop: "30",
				diskGb: undefined,
				pool: "ci",
				host: "host-1",
			}),
		).toBe(
			"from node-web, with backend-dev and evals, stops after 8 hours or after 30 minutes unused, in ci, on host-1",
		);
	});

	it("keeps a disk on its slider's grid, from the hosts' default, and allows none outside its range", () => {
		expect(diskRangeFor(DEFAULT_SANDBOX_SHAPES)).toEqual({ min: 10, max: 500, step: 1, default: 20 });
		expect(fitDisk(DEFAULT_SANDBOX_SHAPES)).toBe(20);
		const read: SandboxShapes = {
			...DEFAULT_SANDBOX_SHAPES,
			microvm: { ...DEFAULT_SANDBOX_SHAPES.microvm, diskGb: { min: 10, max: 200, step: 5, default: 42 } },
		};
		expect(fitDisk(read)).toBe(40);
		expect(fitDisk(read, 999)).toBe(200);
		expect(fitDisk({ ...DEFAULT_SANDBOX_SHAPES, microvm: noDisk })).toBeUndefined();
		const large = { vcpus: 4, memoryMb: 8192 };
		expect(shapeAllowed(DEFAULT_SANDBOX_SHAPES, { ...large, diskGb: 120 })).toBe(true);
		expect(shapeAllowed(DEFAULT_SANDBOX_SHAPES, { ...large, diskGb: 9 })).toBe(false);
		expect(shapeAllowed(DEFAULT_SANDBOX_SHAPES, { ...large, diskGb: 501 })).toBe(false);
		expect(shapeAllowed(DEFAULT_SANDBOX_SHAPES, { vcpus: 5, memoryMb: 8192, diskGb: 501 })).toBe(false);
		// No disk may be asked for where no host takes one.
		expect(shapeAllowed({ ...DEFAULT_SANDBOX_SHAPES, microvm: noDisk }, { ...large, diskGb: 60 })).toBe(false);
		expect(shapeCreatable(DEFAULT_SANDBOX_SHAPES, "microvm", { ...large, diskGb: 1000 })).toBe(false);
		// A preset is still the preset whatever disk it asks for, and the disk isn't priced.
		expect(presetOf(DEFAULT_SANDBOX_SHAPES, { ...large, diskGb: 200 })?.name).toBe("large");
		expect(shapeCentsPerHour(DEFAULT_SANDBOX_SHAPES, "microvm", { ...large, diskGb: 400 })).toBe(4);
	});

	it("sends the disk chosen for a microVM, and none from a snapshot or for an isolate", () => {
		const form = {
			accountId: "acct",
			name: "",
			kind: "microvm" as const,
			shape: { vcpus: 4, memoryMb: 8192, diskGb: 80 },
			shapeChosen: false,
			from: "",
			environments: [],
			autoStop: "never",
		};
		expect(newSandboxInput(form).shape).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 80 });
		const fromSnapshot = newSandboxInput({ ...form, from: "snap_1" });
		expect(fromSnapshot.fromSnapshot).toBe("snap_1");
		expect(fromSnapshot.shape).toEqual({ vcpus: 4, memoryMb: 8192 });
		expect(fromSnapshot.shape).not.toHaveProperty("diskGb");
		const isolate = newSandboxInput({ ...form, kind: "isolate", shape: { vcpus: 0, memoryMb: 256, diskGb: 80 } });
		expect(isolate.shape).toEqual({ vcpus: 0, memoryMb: 256 });
		expect(newSandboxInput({ ...form, shape: { vcpus: 4, memoryMb: 8192 } }).shape).not.toHaveProperty("diskGb");
		// A template's own machine sends no shape, so no disk; one chosen goes with the shape.
		const template = { id: "tpl_1", spec: { vcpus: 2, memoryMb: 4096 } } as NonNullable<NewSandboxAsk["template"]>;
		const own = newSandboxInput({ ...form, shape: { vcpus: 2, memoryMb: 4096 }, template });
		expect(own).not.toHaveProperty("shape");
		expect(own.templateId).toBe("tpl_1");
		const chosen = newSandboxInput({
			...form,
			shape: { vcpus: 2, memoryMb: 4096, diskGb: 90 },
			template,
			shapeChosen: true,
		});
		expect(chosen.shape).toEqual({ vcpus: 2, memoryMb: 4096, diskGb: 90 });
	});

	it("keeps memory on the slider's grid, so what is sent is what is shown", () => {
		// A host's default preset off the 512 MB grid (2 vCPU, 1280 MB): the dialog starts on the grid, not at 1280.
		const offGrid: SandboxShapes = {
			...DEFAULT_SANDBOX_SHAPES,
			microvm: {
				...DEFAULT_SANDBOX_SHAPES.microvm,
				vcpus: { min: 1, max: 8, step: 1, default: 2 },
				memoryMb: { min: 768, max: 16_000, step: 512, default: 1280 },
				presets: [{ name: "default", vcpus: 2, memoryMb: 1280, diskGb: 20 }],
			},
		};
		const range = memoryRangeFor(offGrid, 2);
		// Both ends on the grid, the top under the hosts' 16,000 MB.
		expect(range).toMatchObject({ min: 1024, max: 15_872 });
		const start = fitMemory(offGrid, 2, offGrid.microvm.memoryMb.default);
		expect(start % 512).toBe(0);
		// The slider shows the very value kept.
		expect(onStep(start, range.min, range.max, range.step)).toBe(start);
		for (const memory of [700, 1280, 5000, 99_999]) {
			const kept = fitMemory(offGrid, 3, memory);
			const shown = memoryRangeFor(offGrid, 3);
			expect(onStep(kept, shown.min, shown.max, shown.step)).toBe(kept);
		}
		expect(onGrid({ min: 128, max: 512, step: 64 }, 300)).toBe(320);
	});

	it("keeps vCPUs to what the memory's top can hold, and memory under it", () => {
		// 32 vCPUs need 16 GB at 512 MB each; hosts with 8 GB stop at 16.
		const small: SandboxShapes = {
			...DEFAULT_SANDBOX_SHAPES,
			microvm: {
				...DEFAULT_SANDBOX_SHAPES.microvm,
				vcpus: { min: 1, max: 32, step: 1, default: 32 },
				memoryMb: { min: 512, max: 8192, step: 512, default: 2048 },
			},
		};
		const cpus = vcpuRangeFor(small);
		expect(cpus.max).toBe(16);
		expect(cpus.default).toBe(16);
		expect(memoryRangeFor(small, 32).max).toBe(8192);
		expect(memoryRangeFor(small, 32).min).toBeGreaterThan(memoryRangeFor(small, 32).max);
		expect(fitMemory(small, 16, 4096)).toBe(8192);
		// Where a count of vCPUs can't be had, memory still never goes past the hosts' top, and the shape isn't allowed.
		expect(fitMemory(small, 32, 4096)).toBe(8192);
		expect(shapeAllowed(small, { vcpus: 32, memoryMb: fitMemory(small, 32, 4096) })).toBe(false);
		expect(shapeAllowed(small, { vcpus: 16, memoryMb: 8192 })).toBe(true);
		expect(shapeAllowed(small, { vcpus: 32, memoryMb: 16_384 })).toBe(false);
		expect(shapeAllowed(small, { vcpus: 2, memoryMb: 16_384 })).toBe(false);
		const html = fields(small, { vcpus: 16, memoryMb: 8192 });
		expect(html).toMatch(/>1 vCPU<.*>16 vCPU</);
		expect(html).not.toContain(">32 vCPU<");
	});

	it("keeps presets that share a name apart, each with its own shape", () => {
		const shared: SandboxShapes = {
			...DEFAULT_SANDBOX_SHAPES,
			microvm: {
				...DEFAULT_SANDBOX_SHAPES.microvm,
				custom: false,
				presets: [
					{ name: "default", vcpus: 2, memoryMb: 4096, diskGb: 20 },
					{ name: "default", vcpus: 4, memoryMb: 2048, diskGb: 20 },
				],
			},
		};
		const html = fields(shared, { vcpus: 4, memoryMb: 2048 });
		expect(html.match(/<option/g)).toHaveLength(2);
		expect(html).toContain('value="2/4096"');
		expect(html).toContain('value="4/2048"');
		expect(shapeAllowed(shared, { vcpus: 3, memoryMb: 4096 })).toBe(false);
	});

	it("offers only the presets, from a list, where no host makes other shapes", () => {
		expect(customShapes(DEFAULT_SANDBOX_SHAPES)).toBe(true);
		expect(customShapes(presetsOnly)).toBe(false);
		const html = fields(presetsOnly, { vcpus: 4, memoryMb: 8192 });
		expect(html).not.toContain('type="range"');
		expect(html.match(/<option/g)).toHaveLength(DEFAULT_SANDBOX_SHAPES.microvm.presets.length);
		expect(fields(DEFAULT_SANDBOX_SHAPES, { vcpus: 4, memoryMb: 8192 })).toContain('type="range"');
	});

	it("makes no microVM where no host runs them, whatever the sliders say", () => {
		const none: SandboxShapes = {
			...DEFAULT_SANDBOX_SHAPES,
			microvm: { ...DEFAULT_SANDBOX_SHAPES.microvm, available: false },
		};
		const preset = DEFAULT_SANDBOX_SHAPES.microvm.presets[0];
		if (preset === undefined) throw new Error("No preset");
		expect(microvmsAvailable(none)).toBe(false);
		expect(shapeCreatable(none, "microvm", preset)).toBe(false);
		expect(shapeCreatable(none, "isolate", { vcpus: 0, memoryMb: 256 })).toBe(true);
		// Hosts that run them: a preset may be made, and isolates still.
		expect(microvmsAvailable(DEFAULT_SANDBOX_SHAPES)).toBe(true);
		expect(shapeCreatable(DEFAULT_SANDBOX_SHAPES, "microvm", preset)).toBe(true);
	});

	it("never says a shape boots cold or comes from a warm pool: hosts keep none", () => {
		const html = fields(DEFAULT_SANDBOX_SHAPES, { vcpus: 5, memoryMb: 8192 });
		expect(html).not.toMatch(/warm|cold start/i);
	});

	it("can't create until a source that says what its hosts offer has said", () => {
		const dialog = (shapes?: () => Promise<SandboxShapes>) =>
			renderToStaticMarkup(
				createElement(NewSandboxDialog, {
					open: true,
					account: { id: "acct", kind: "personal", name: "Ada", role: "owner", members: 1 },
					hosting: "self-hosted",
					now: 0,
					...(shapes === undefined ? {} : { shapes }),
					onClose: () => {},
					onCreate: () => {},
				}),
			);
		const create = (html: string) =>
			[...html.matchAll(/(<button[^>]*>)(.*?)<\/button>/g)].find(
				(match) => match[2]?.replace(/<[^>]*>/g, "") === "Create",
			)?.[1] ?? "missing";
		const reading = dialog(() => new Promise(() => {}));
		expect(reading).toContain("Reading what the hosts offer");
		expect(reading).not.toContain('type="range"');
		expect(create(reading)).toMatch(/\sdisabled=""/);
		// A source that can't say keeps the defaults, ready at once.
		const defaults = dialog();
		expect(defaults).toContain('type="range"');
		expect(create(defaults)).not.toMatch(/\sdisabled=""/);
		// The rest is folded, with what it is set to: nothing has to be chosen.
		expect(defaults).toContain('aria-expanded="false"');
		expect(defaults).toContain("Stops after 1 hour, 20 GB disk");
		// While closed, the dialog stays mounted without computing its view or emitting dialog markup.
		const closed = renderToStaticMarkup(
			createElement(NewSandboxDialog, {
				open: false,
				account: { id: "acct", kind: "personal", name: "Ada", role: "owner", members: 1 },
				hosting: "self-hosted",
				now: 0,
				onClose: () => {},
				onCreate: () => {},
			}),
		);
		expect(closed).toBe("");
	});
});
