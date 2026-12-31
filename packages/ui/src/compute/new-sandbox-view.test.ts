import { describe, expect, it } from "vitest";
import {
	DEFAULT_SANDBOX_SHAPES,
	type HostChoice,
	type Pool,
	type SandboxShapes,
	type SavedSnapshot,
	type Template,
} from "./compute-model.ts";
import { FIXTURE_NOW } from "./fixtures.ts";
import { formFrom, type NewSandboxForm } from "./new-sandbox-form.ts";
import { type NewSandboxKnown, newSandboxView, placeOf, withSize } from "./new-sandbox-view.ts";
import { sampleTemplates } from "./template-fixtures.ts";

const python = sampleTemplates(FIXTURE_NOW).find((template) => template.id === "tpl_python") as Template;

const snapshot = (id: string, change: Partial<SavedSnapshot> = {}): SavedSnapshot => ({
	id,
	name: id.slice(4),
	kind: "microvm",
	createdAt: 0,
	accountId: "org_test",
	sandboxName: "api",
	sizeBytes: 0,
	uses: 0,
	...change,
});
const SAVED = [
	snapshot("ssn_disk"),
	snapshot("ssn_warm", { memory: true, machine: { vcpus: 2, memoryMb: 4096 } }),
	snapshot("ssn_isolate", { kind: "isolate" }),
];

const pool = (id: string, hosts = 1, isDefault = false): Pool => ({
	id: `pool_${id}`,
	name: id,
	default: isDefault,
	hosts,
	createdAt: 0,
});
const POOLS = [pool("default", 1, true), pool("ci"), pool("empty", 0)];
const host = (id: string, change: Partial<HostChoice> = {}): HostChoice => ({
	id: `hst_${id}`,
	name: id,
	state: "online",
	kinds: ["microvm", "isolate"],
	shared: false,
	poolId: "pool_default",
	...change,
});
const HOSTS = [host("a"), host("ci", { poolId: "pool_ci" }), host("isolates", { kinds: ["isolate"] })];

const { microvm } = DEFAULT_SANDBOX_SHAPES;
const NO_MICROVMS: SandboxShapes = { ...DEFAULT_SANDBOX_SHAPES, microvm: { ...microvm, available: false } };
const { diskGb: _, ...noDisk } = microvm;
const PRESETS_ONLY: SandboxShapes = { ...DEFAULT_SANDBOX_SHAPES, microvm: { ...noDisk, custom: false } };

const ALL: NewSandboxKnown = {
	accountId: "org_test",
	shapes: DEFAULT_SANDBOX_SHAPES,
	saved: SAVED,
	environments: [
		{ id: "env_a", name: "backend" },
		{ id: "env_b", name: "evals" },
	] as unknown as NewSandboxKnown["environments"],
	templates: { status: "ready", value: [python] },
	hosts: HOSTS,
	pools: POOLS,
	templateFirst: false,
	now: FIXTURE_NOW,
};
const set = (form: Partial<NewSandboxForm>): NewSandboxForm => ({ ...formFrom({}), ...form });
const view = (form: Partial<NewSandboxForm> = {}, known: Partial<NewSandboxKnown> = {}) =>
	newSandboxView(set(form), { ...ALL, ...known });

describe("what New sandbox shows and sends", () => {
	it("makes the hosts' default microVM, stopped after an hour, with nothing chosen", () => {
		const { kind, input, optionsStop, optionsText, typeHint } = view();
		expect(kind).toBe("microvm");
		expect(typeHint).toMatch(/^A whole machine/);
		expect(input).toEqual({
			accountId: "org_test",
			kind: "microvm",
			shape: { vcpus: 4, memoryMb: 8192, diskGb: 60 },
			autoStopMinutes: 60,
		});
		expect(optionsStop).toBe(false);
		expect(optionsText).toBe("Stops after 1 hour, 60 GB disk");
	});

	it("waits for what the hosts offer, and says nothing of microVMs or a disk until it's read", () => {
		const unread = view({}, { shapes: undefined });
		expect(unread.input).toBeUndefined();
		expect(unread.noMicrovms).toBe(false);
		expect(unread.optionsText).toBe("Stops after 1 hour");
		// What only fills a picker holds nothing up.
		const rest = view({}, { environments: undefined, hosts: undefined, pools: undefined, saved: undefined });
		expect(rest.input).toBeDefined();
		expect(rest).toMatchObject({ pool: undefined, host: undefined });
	});

	it("takes a name Kantel takes, or none", () => {
		for (const name of ["", "a", "my-box-2", "a".repeat(40)]) {
			expect(view({ name })).toMatchObject({ nameProblem: undefined, input: { accountId: "org_test" } });
		}
		for (const name of ["-a", "a-", "my_box", "a".repeat(41)]) {
			const refused = view({ name });
			expect(refused.nameProblem).toBe("Use lowercase letters, digits and dashes, up to 40.");
			expect(refused.input).toBeUndefined();
		}
		expect(view({ name: "my-box" }).input?.name).toBe("my-box");
	});

	it("makes only isolates where no host runs microVMs, and says whose hosts those are", () => {
		const none = view({}, { shapes: NO_MICROVMS });
		expect(none).toMatchObject({ kind: "isolate", noMicrovms: true, input: { kind: "isolate" } });
		expect(none.typeHint).toMatch(/^None of this organisation's hosts run microVMs/);
		expect(view({ pool: "pool_ci" }, { shapes: NO_MICROVMS }).typeHint).toMatch(
			/^None of the hosts in ci run microVMs/,
		);
		expect(view({ pool: "pool_empty" }, { shapes: NO_MICROVMS }).typeHint).toMatch(/^No host is in empty yet/);
	});

	it("sends an isolate its memory alone, and shows it no disk", () => {
		const isolate = view({ kind: "isolate", isolateMb: 384 });
		expect(isolate.input?.shape).toEqual({ vcpus: 0, memoryMb: 384 });
		expect(isolate.optionsText).toBe("Stops after 1 hour");
		expect(isolate.typeHint).toMatch(/^Node and Python only/);
	});

	it("asks for no disk where the hosts take none", () => {
		const presets = view({}, { shapes: PRESETS_ONLY });
		expect(presets.input?.shape).toEqual({ vcpus: 4, memoryMb: 8192 });
		expect(presets.optionsText).toBe("Stops after 1 hour");
	});

	it("sends the environments that are still there, and names one like the sandbox's until they're read", () => {
		const environments = ["env_b", "env_gone", "env_a"];
		expect(view({ environments })).toMatchObject({
			environments: ["env_b", "env_a"],
			input: { environmentIds: ["env_b", "env_a"] },
		});
		const like = { environments: [{ id: "env_b", name: "evals" }] };
		const unread = view({ environments }, { environments: undefined, like });
		expect(unread.input?.environmentIds).toEqual(environments);
		expect(unread.optionsText).toMatch(/^With evals and env_gone and env_a, /);
	});
});

describe("New sandbox from a snapshot", () => {
	it("is of the snapshot's type and keeps its disk, and offers those of that type", () => {
		const disk = view({ from: "ssn_disk" });
		expect(disk.start).toMatchObject({ value: "ssn_disk", problem: undefined });
		expect(disk.start?.options.map((option) => option.label)).toEqual([
			"A clean Ubuntu",
			"Saved snapshot disk",
			"Saved snapshot warm",
		]);
		expect(disk.diskKept).toBe(true);
		expect(disk.input).toMatchObject({ fromSnapshot: "ssn_disk", shape: { vcpus: 4, memoryMb: 8192 } });
		expect(disk.input?.shape).not.toHaveProperty("diskGb");
		const isolate = view({ from: "ssn_isolate" });
		expect(isolate).toMatchObject({ kind: "isolate", input: { kind: "isolate", fromSnapshot: "ssn_isolate" } });
		expect(isolate.start?.options.map((option) => option.label)).toEqual(["A clean isolate", "Saved snapshot isolate"]);
	});

	it("is the machine it was saved from where it holds memory, whatever the size is set to", () => {
		const warm = view({ from: "ssn_warm", size: { vcpus: 8, memoryMb: 16_384 }, sizeChosen: true });
		expect(warm.machineOf?.id).toBe("ssn_warm");
		expect(warm.input).toMatchObject({ fromSnapshot: "ssn_warm" });
		expect(warm.input).not.toHaveProperty("shape");
	});

	it("waits while the snapshot asked for is unread, and keeps it picked", () => {
		const unread = view({ from: "ssn_disk" }, { saved: undefined });
		expect(unread).toMatchObject({ startUnread: true, diskKept: true, input: undefined });
		expect(unread.start).toMatchObject({ value: "ssn_disk" });
		expect(unread.start?.options.at(-1)?.label).toBe("Saved snapshot ssn_disk");
	});

	it("is a clean start once the snapshot has gone, or another type is chosen", () => {
		for (const form of [{ from: "ssn_gone" }, { from: "ssn_disk", kind: "isolate" as const }]) {
			const clean = view(form);
			expect(clean.start).toMatchObject({ value: "", problem: undefined });
			expect(clean.input).toBeDefined();
			expect(clean.input).not.toHaveProperty("fromSnapshot");
		}
	});

	it("refuses a microVM's where no host runs them, rather than make a clean isolate nobody asked for", () => {
		const refused = view({ from: "ssn_disk" }, { shapes: NO_MICROVMS });
		expect(refused.start).toMatchObject({ value: "ssn_disk", problem: expect.stringMatching(/^It's a microVM's/) });
		expect(refused).toMatchObject({ input: undefined, optionsStop: true });
	});
});

describe("New sandbox from a template", () => {
	it("is the template's own size until another is chosen, and starts from no saved snapshot", () => {
		const own = view({ template: "tpl_python", from: "ssn_disk" });
		expect(own).toMatchObject({ ownShape: true, diskKept: false, start: undefined });
		expect(own.input).toEqual({
			accountId: "org_test",
			kind: "microvm",
			templateId: "tpl_python",
			autoStopMinutes: 60,
		});
		const sized = view({ template: "tpl_python", size: { vcpus: 8, memoryMb: 16_384, diskGb: 90 }, sizeChosen: true });
		expect(sized.input).toMatchObject({
			templateId: "tpl_python",
			shape: { vcpus: 8, memoryMb: 16_384, diskGb: 90 },
		});
		expect(sized.template?.hint).toMatch(/^At 8 vCPU/);
	});

	it("waits for the templates, then refuses one that can't be had, with the options open unless it's in front", () => {
		const reading = view({ template: "tpl_python" }, { templates: { status: "loading" } });
		expect(reading).toMatchObject({ templatePending: true, optionsStop: true, input: undefined });
		expect(reading.template).toMatchObject({ hint: "Reading the templates.", problem: undefined });
		// It stays picked while it isn't in the list.
		expect(reading.template?.options.at(-1)).toEqual({ value: "tpl_python", label: "tpl_python" });
		const gone = view({ template: "tpl_gone" });
		expect(gone).toMatchObject({ optionsStop: true, input: undefined });
		expect(gone.template?.problem).toMatch(/isn't in this account/);
		expect(view({ template: "tpl_gone" }, { templateFirst: true }).optionsStop).toBe(false);
	});

	it("offers templates for a microVM where there are any, and keeps one asked for in view when it can't be", () => {
		expect(view().template?.options).toHaveLength(2);
		expect(view({}, { templates: { status: "ready", value: [] } }).template).toBeUndefined();
		expect(view({ kind: "isolate", template: "tpl_python" }).template).toBeUndefined();
		const refused = view({ template: "tpl_python" }, { shapes: NO_MICROVMS });
		expect(refused.template?.problem).toMatch(/^A template makes a microVM/);
		expect(refused.input).toBeUndefined();
	});
});

describe("where New sandbox puts it", () => {
	it("names no pool for the default, and offers a pool's own hosts, letting go of one in another", () => {
		expect(placeOf({ pool: "", host: "hst_a" }, ALL)).toMatchObject({ pool: "", host: "hst_a", hostsOffered: HOSTS });
		expect(placeOf({ pool: "pool_default", host: "" }, ALL).pool).toBe("");
		const ci = placeOf({ pool: "pool_ci", host: "hst_a" }, ALL);
		expect(ci).toMatchObject({ pool: "pool_ci", host: "" });
		expect(ci.hostsOffered.map((each) => each.id)).toEqual(["hst_ci"]);
		expect(view().pool?.value).toBe("pool_default");
		expect(view({ pool: "pool_ci", host: "hst_ci" })).toMatchObject({
			input: { poolId: "pool_ci", hostId: "hst_ci" },
			optionsText: "Stops after 1 hour, 60 GB disk, in ci, on ci",
		});
	});

	it("refuses a pool with no hosts and a host that doesn't run the type, with the options open", () => {
		const empty = view({ pool: "pool_empty" });
		expect(empty.pool?.problem).toMatch(/^No host is in empty yet/);
		expect(empty).toMatchObject({ host: undefined, optionsStop: true, input: undefined });
		const isolates = view({ host: "hst_isolates" });
		expect(isolates.host?.problem).toBe("isolates doesn't run microvms.");
		expect(isolates).toMatchObject({ optionsStop: true, input: undefined });
		expect(view({ host: "hst_isolates", kind: "isolate" }).input?.hostId).toBe("hst_isolates");
	});
});

describe("changing New sandbox's size", () => {
	const resized = (form: Partial<NewSandboxForm>, change: Parameters<typeof withSize>[2]) =>
		withSize(set(form), view(form), change);

	it("moves memory with the vCPUs, and changes nothing else for memory or a disk", () => {
		expect(resized({}, { vcpus: 1 })).toMatchObject({
			size: { vcpus: 1, memoryMb: 8192, diskGb: 60 },
			sizeChosen: true,
		});
		expect(resized({}, { vcpus: 16 }).size).toEqual({ vcpus: 16, memoryMb: 8192, diskGb: 60 });
		expect(resized({ size: { vcpus: 4, memoryMb: 32_768 } }, { vcpus: 2 }).size).toMatchObject({ memoryMb: 16_384 });
		expect(resized({}, { memoryMb: 4096 }).size).toEqual({ vcpus: 4, memoryMb: 4096, diskGb: 60 });
		expect(resized({}, { diskGb: 100 }).size).toEqual({ vcpus: 4, memoryMb: 8192, diskGb: 100 });
	});

	it("takes a preset whole, and starts from a template's own size", () => {
		expect(resized({}, { vcpus: 2, memoryMb: 4096 }).size).toMatchObject({ vcpus: 2, memoryMb: 4096 });
		const { vcpus, memoryMb } = python.spec;
		expect(resized({ template: "tpl_python" }, { diskGb: 100 }).size).toEqual({ vcpus, memoryMb, diskGb: 100 });
	});

	it("keeps an isolate's memory apart from a microVM's size", () => {
		const form = { kind: "isolate" as const, size: { vcpus: 8, memoryMb: 16_384 } };
		expect(resized(form, { memoryMb: 384 })).toEqual(set({ ...form, isolateMb: 384 }));
	});
});
