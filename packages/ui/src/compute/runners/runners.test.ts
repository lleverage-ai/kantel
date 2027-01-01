import { describe, expect, it } from "vitest";
import { MINUTE } from "../../primitives/format.ts";
import { DEFAULT_SANDBOX_SHAPES } from "../compute-model.ts";
import {
	jobHref,
	jobState,
	kindChange,
	kindMemoryError,
	kindTemplate,
	oldestWait,
	type RunnerJob,
	type RunnerKind,
	type RunnerTemplate,
	shownJobs,
} from "./runners.ts";

const NOW = 1_800_000_000_000;
const kind = (rest: Partial<RunnerKind> = {}): RunnerKind => ({
	label: "small",
	template: "ci",
	vcpus: 2,
	memoryMb: 4096,
	maxRunners: 20,
	queued: 0,
	starting: 0,
	idle: 0,
	busy: 0,
	...rest,
});
const job = (id: string, rest: Partial<RunnerJob> = {}): RunnerJob => ({
	id,
	runId: 7,
	name: id,
	repository: "octo-org/app",
	labels: ["small"],
	kind: "small",
	state: "queued",
	queuedAt: NOW,
	...rest,
});

describe("a job's page on GitHub", () => {
	it("is the job's own, in its run", () => {
		expect(jobHref(job("42"))).toBe("https://github.com/octo-org/app/actions/runs/7/job/42");
	});
});

describe("the queue in words", () => {
	it("measures the longest wait over every kind, and says when it is too long", () => {
		expect(oldestWait([kind()], NOW)).toBeUndefined();
		const waiting = [kind({ waitingSince: NOW - 90_000 }), kind({ waitingSince: NOW - 40_000 })];
		expect(oldestWait(waiting, NOW)).toEqual({ text: "1m", stuck: false });
		expect(oldestWait([kind({ waitingSince: NOW - 12 * MINUTE })], NOW)).toEqual({ text: "12m", stuck: true });
	});

	it("leaves a waiting job's reason to its kind, and gives one whose kind was removed that", () => {
		const full = kind({ waitingFor: "The hosts are full" });
		expect(jobState(job("a"), [full], NOW).why).toBeUndefined();
		expect(jobState(job("a"), [], NOW).why).toBe("No runner is labelled small");
	});

	it("lists every waiting job, the longest first, before those running and the latest that ended", () => {
		const ended = Array.from({ length: 30 }, (_, at) => job(`ended-${at}`, { state: "completed" }));
		const jobs = [
			job("new"),
			...ended,
			job("running", { state: "in_progress" }),
			job("old", { queuedAt: NOW - MINUTE }),
		];
		const listed = shownJobs(jobs).map((each) => each.id);
		expect(listed.slice(0, 4)).toEqual(["old", "new", "running", "ended-0"]);
		expect(listed).toHaveLength(23);
	});
});

describe("a kind's form", () => {
	const template = (id: string, name: string): RunnerTemplate => ({ id, name });
	const only = [template("tpl_2", "base")];
	const read = [template("tpl_1", "ci"), ...only];

	it("picks the only template by itself for a new kind alone, and keeps a kind's own as it is written", () => {
		expect(kindTemplate(undefined, only, undefined)).toBe("base");
		expect(kindTemplate(undefined, read, undefined)).toBeUndefined();
		expect(kindTemplate({ template: "tpl_1" }, read, undefined)).toBe("tpl_1");
		// Picked away and back again, and while the templates can't be read.
		expect(kindTemplate({ template: "tpl_1" }, read, "ci")).toBe("tpl_1");
		expect(kindTemplate({ template: "tpl_1" }, undefined, undefined)).toBe("tpl_1");
		// Gone: one has to be picked, though there is only one.
		expect(kindTemplate({ template: "tpl_1" }, only, undefined)).toBeUndefined();
		expect(kindTemplate({ template: "tpl_1" }, only, "base")).toBe("base");
	});

	it("holds memory to what the API takes for the vCPUs, however small the hosts, and to a host's preset", () => {
		const error = (vcpus: number, memoryMb: number, shapes = DEFAULT_SANDBOX_SHAPES) =>
			kindMemoryError(shapes, { vcpus, memoryMb });
		for (const [vcpus, memoryMb] of [
			[1, 512],
			[1, 8192],
			[4, 2560],
			[32, 262_144],
		] as const) {
			expect(error(vcpus, memoryMb)).toBeUndefined();
		}
		expect(error(1, 256)).toBe("From 0.5 to 8, in steps of 0.5.");
		expect(error(4, 1536)).toBe("From 2 to 32, in steps of 0.5.");
		expect(error(4, 33_280)).toBeDefined();
		expect(error(4, 2304)).toBeDefined();
		const { microvm } = DEFAULT_SANDBOX_SHAPES;
		const presets = [{ name: "small", vcpus: 2, memoryMb: 768, diskGb: 10 }];
		expect(error(2, 768)).toBeDefined();
		expect(error(2, 768, { ...DEFAULT_SANDBOX_SHAPES, microvm: { ...microvm, presets } })).toBeUndefined();
	});

	it("says only what was changed, its size whole", () => {
		const was = kind({ template: "tpl_1", diskGb: 50, poolId: "pool_1" });
		const { template, vcpus, memoryMb, maxRunners } = was;
		const same = { template, vcpus, memoryMb, diskGb: 50, maxRunners };
		expect(kindChange(was, same)).toEqual({});
		expect(kindChange(was, { ...same, maxRunners: 5 })).toEqual({ maxRunners: 5 });
		expect(kindChange(was, { template: "ci", vcpus, memoryMb, poolId: "pool_2", maxRunners })).toEqual({
			template: "ci",
			size: { vcpus, memoryMb },
			poolId: "pool_2",
		});
	});

	it("sends again what a save that failed had sent, though it is put back to what it was", () => {
		const was = kind({ poolId: "pool_1" });
		const { template, vcpus, memoryMb, poolId, maxRunners } = was;
		const same = { template, vcpus, memoryMb, poolId, maxRunners };
		expect(kindChange(was, same, new Set(["maxRunners"]))).toEqual({ maxRunners: 20 });
		expect(kindChange(was, same, new Set(["template", "size", "poolId"]))).toEqual({
			template: "ci",
			size: { vcpus, memoryMb },
			poolId: "pool_1",
		});
		expect(kindChange(was, { ...same, template: "other" }, new Set(["maxRunners"]))).toEqual({
			template: "other",
			maxRunners: 20,
		});
	});
});
