import { describe, expect, it } from "vitest";
import { MINUTE } from "../primitives/format.ts";
import { jobState, oldestWait, type RunnerJob, type RunnerKind, shownJobs } from "./runners.ts";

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
	name: id,
	repository: "octo-org/app",
	labels: ["small"],
	kind: "small",
	state: "queued",
	queuedAt: NOW,
	...rest,
});

describe("the queue in words", () => {
	it("measures the longest wait over every kind, and says when it is too long", () => {
		expect(oldestWait([kind()], NOW)).toBeUndefined();
		const waiting = [kind({ waitingSince: NOW - 90_000 }), kind({ waitingSince: NOW - 40_000 })];
		expect(oldestWait(waiting, NOW)).toEqual({ text: "1m", stuck: false });
		expect(oldestWait([kind({ waitingSince: NOW - 12 * MINUTE })], NOW)).toEqual({ text: "12m", stuck: true });
	});

	it("gives a waiting job its kind's reason, and one whose kind was removed that", () => {
		const full = kind({ waitingFor: "The hosts are full" });
		expect(jobState(job("a"), [full], NOW).why).toBe("The hosts are full");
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
