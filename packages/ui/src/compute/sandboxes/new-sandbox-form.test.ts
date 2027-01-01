import { describe, expect, it } from "vitest";
import { DEFAULT_SANDBOX_SHAPES, type Sandbox, type SandboxShapes } from "../compute-model.ts";
import { formAfterCreate, formFrom, type NewSandboxForm, sizeOf, withStart, withTemplate } from "./new-sandbox-form.ts";

const CLEAN: NewSandboxForm = {
	name: "",
	kind: undefined,
	size: undefined,
	sizeChosen: false,
	isolateMb: undefined,
	from: "",
	template: "",
	environments: [],
	autoStop: "60",
	idleStop: "never",
	host: "",
	pool: "",
};

const RUNNING: Sandbox = {
	id: "sbx_a",
	name: "api",
	hostname: "",
	accountId: "org_test",
	kind: "microvm",
	resources: { vcpus: 6, memoryGb: 12, diskGb: 90 },
	state: "running",
	createdAt: 0,
	createdBy: "",
	stopsAt: 1,
	usage: [],
};

const like = (change: Partial<Sandbox>) => formFrom({ like: { ...RUNNING, ...change } });

describe("New sandbox's form", () => {
	it("starts clean from nothing, and from a template, a snapshot or a pool changes only that", () => {
		expect(formFrom({})).toEqual(CLEAN);
		expect(formFrom({ template: "tpl_a" })).toEqual({ ...CLEAN, template: "tpl_a" });
		// Its type is the snapshot's, once that is read.
		expect(formFrom({ snapshot: "ssn_a" })).toEqual({ ...CLEAN, from: "ssn_a" });
		expect(formFrom({ pool: "pool_a" })).toEqual({ ...CLEAN, pool: "pool_a" });
	});

	it("copies every setting of the sandbox it is to be like, and not its name, files or host", () => {
		expect(
			like({
				autoStopMinutes: 480,
				idleStopMinutes: 45,
				poolId: "pool_ci",
				hostId: "hst_a",
				template: { id: "tpl_a", name: "a", version: 1, start: "snapshot" },
				environments: [
					{ id: "env_b", name: "b" },
					{ id: "env_a", name: "a" },
				],
			}),
		).toEqual({
			...CLEAN,
			kind: "microvm",
			size: { vcpus: 6, memoryMb: 12_288, diskGb: 90 },
			template: "tpl_a",
			environments: ["env_b", "env_a"],
			autoStop: "480",
			idleStop: "45",
			pool: "pool_ci",
		});
		const isolate = like({ kind: "isolate", resources: { vcpus: 0, memoryGb: 0.375, diskGb: 0 } });
		expect(isolate).toMatchObject({ kind: "isolate", size: undefined, isolateMb: 384 });
	});

	it("copies the auto-stop whatever it is and whatever state it's in", () => {
		const autoStop = (change: Partial<Sandbox>) => like(change).autoStop;
		for (const state of ["running", "stopped", "error"] as const) {
			expect(autoStop({ state, autoStopMinutes: 480 })).toBe("480");
			expect(autoStop({ state, autoStopMinutes: 1440 })).toBe("1440");
			expect(autoStop({ state, autoStopMinutes: 90 })).toBe("90");
			expect(autoStop({ state, autoStopMinutes: null })).toBe("never");
		}
		// An older gateway doesn't say: a running one with no stop ahead is always on, and nothing tells of another.
		const { stopsAt: _, ...unstopped } = RUNNING;
		expect(formFrom({ like: unstopped }).autoStop).toBe("never");
		expect(formFrom({ like: { ...unstopped, state: "stopped" } }).autoStop).toBe("60");
		expect(autoStop({})).toBe("60");
	});

	it("starts over after a create but for the size and the stops, so another like it is one press", () => {
		const made = { ...like({ autoStopMinutes: 480 }), name: "x", from: "ssn_a", environments: ["env_a"] };
		expect(formAfterCreate(made, "microvm")).toEqual({ ...made, name: "", from: "", environments: [] });
	});

	it("keeps the type its snapshot gave it when that goes, and leaves a type nobody gave to be picked", () => {
		const fromIsolate = formFrom({ snapshot: "ssn_isolate" });
		expect(withStart(fromIsolate, "", "isolate")).toEqual({ ...fromIsolate, from: "", kind: "isolate" });
		expect(formAfterCreate(fromIsolate, "isolate")).toMatchObject({ from: "", kind: "isolate" });
		expect(withStart(CLEAN, "ssn_isolate", "microvm")).toEqual({ ...CLEAN, from: "ssn_isolate" });
		expect(formAfterCreate(CLEAN, "microvm").kind).toBeUndefined();
	});
});

describe("New sandbox's size", () => {
	const size = (
		form: Partial<NewSandboxForm>,
		shapes = DEFAULT_SANDBOX_SHAPES,
		spec?: { vcpus: number; memoryMb: number },
	) =>
		sizeOf(
			{ ...CLEAN, ...form },
			form.kind ?? "microvm",
			shapes,
			spec === undefined ? undefined : { spec: spec as never },
		);
	const { diskGb: _, ...noDisk } = DEFAULT_SANDBOX_SHAPES.microvm;
	const presetsOnly: SandboxShapes = { ...DEFAULT_SANDBOX_SHAPES, microvm: { ...noDisk, custom: false } };
	const copied = { vcpus: 6, memoryMb: 12_288, diskGb: 90 };
	const spec = { vcpus: 2, memoryMb: 4096 };

	it("is the one set where these hosts can make it, else their default", () => {
		expect(size({})).toEqual({ shape: { vcpus: 4, memoryMb: 8192, diskGb: 60 }, own: false });
		expect(size({ size: copied }).shape).toEqual(copied);
		// These make only their presets: not 6 vCPUs, so their default, and no disk.
		expect(size({ size: copied }, presetsOnly).shape).toEqual({ vcpus: 4, memoryMb: 8192 });
		expect(size({ size: { vcpus: 8, memoryMb: 16_384, diskGb: 90 } }, presetsOnly).shape).toEqual({
			vcpus: 8,
			memoryMb: 16_384,
		});
		expect(size({ kind: "isolate" }).shape).toEqual({ vcpus: 0, memoryMb: 256 });
		expect(size({ kind: "isolate", isolateMb: 384 }).shape).toEqual({ vcpus: 0, memoryMb: 384 });
	});

	it("is its template's own until one is chosen, or where the sandbox copied had a size of its own", () => {
		expect(size({}, DEFAULT_SANDBOX_SHAPES, spec)).toEqual({ shape: spec, own: true });
		// Copied from one that has the template's own machine, disk and all.
		expect(size({ size: { ...spec, diskGb: 40 } }, DEFAULT_SANDBOX_SHAPES, spec).own).toBe(true);
		expect(size({ size: copied }, DEFAULT_SANDBOX_SHAPES, spec)).toEqual({ shape: copied, own: false });
		// Chosen by hand, the same figures are asked for by name.
		expect(size({ size: { ...spec, diskGb: 40 }, sizeChosen: true }, DEFAULT_SANDBOX_SHAPES, spec).own).toBe(false);
	});

	it("goes with a change of template, and comes back with the one it opened with, or none", () => {
		const opened = like({ template: { id: "tpl_a", name: "a", version: 1, start: "snapshot" } });
		const other = withTemplate({ ...opened, sizeChosen: true }, opened, "tpl_b");
		expect(other).toEqual({ ...opened, template: "tpl_b", size: undefined });
		expect(withTemplate(other, opened, "tpl_a")).toEqual(opened);
		expect(withTemplate(other, opened, "").size).toEqual(copied);
	});
});
