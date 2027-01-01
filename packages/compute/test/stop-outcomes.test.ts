// Every way a stop or a pause can end, one row each: what was asked and what came of it, and what is recorded.
import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { failedStopOutcome, type StopAsked, type StopFailed, stopOutcome } from "../src/stop-outcomes.ts";

const full = new KantelError("exhausted", "the host's disk is full", { free: 0 });
const from = (state: StopAsked["was"]["state"]): StopAsked["was"] => ({ state, idleStopMinutes: 10 });
const unsaved = "Its disk is kept on its host, but the stop couldn't be finished: the host's disk is full";

describe("a stop whose machine is down", () => {
	const stop = { was: from("running"), keepMemory: false, reason: undefined };
	const pause = { ...stop, keepMemory: true };

	it.each([
		["a stop", stop, {}, "stopped", ""],
		["a stop of one in error", { ...stop, was: from("error") }, {}, "stopped", ""],
		["a stop of a paused one", { ...stop, was: from("paused") }, {}, "stopped", /was stopped, which let go/],
		["a pause", pause, { memory: true }, "paused", undefined],
		["a pause its host says nothing of", pause, {}, "paused", undefined],
		["a pause made cold", pause, { memory: false }, "stopped", /couldn't pause it/],
		["a pause its snapshot couldn't hold", pause, { memory: false, memoryKept: true }, "paused", undefined],
		["a stop whose host kept memory all the same", stop, { memory: false, memoryKept: true }, "stopped", ""],
	] as const)("records %s", (_name, asked, done, state, killedSaying) => {
		const outcome = stopOutcome(asked, done);
		expect(outcome).toMatchObject({ state, reason: undefined, error: undefined });
		if (killedSaying instanceof RegExp) expect(outcome.killedSaying).toMatch(killedSaying);
		else expect(outcome.killedSaying).toBe(killedSaying);
		// Its snapshot changes none of that: only what is said of it.
		const failed = stopOutcome(asked, { ...done, unsaved: full });
		expect(failed).toMatchObject({ state, killedSaying: outcome.killedSaying, reason: unsaved });
		expect(failed.error).toMatchObject({
			code: "exhausted",
			message: `It is ${state}, its disk kept on its host, but the stop couldn't be finished: the host's disk is full`,
			details: { free: 0 },
		});
	});

	it.each([
		["auto-stop", "Its auto-stop time came. "],
		["idle-stop", "It went 10 minutes without use (its idle stop). "],
	])("keeps why Kantel stopped it (%s), in words where there is more to say", (reason, words) => {
		expect(stopOutcome({ ...stop, reason }, {}).reason).toBe(reason);
		expect(stopOutcome({ ...stop, reason }, { unsaved: full }).reason).toBe(`${words}${unsaved}`);
	});
});

describe("a stop that failed", () => {
	const away = new KantelError("unavailable", "its host isn't connected");
	const refused = new KantelError("conflict", "it has been started since");
	const broken = new Error("the store is down");
	const rows: readonly [StopFailed["asked"], Error, owed: string, asked: string][] = [
		[false, broken, "handed back", "error"],
		[false, refused, "handed back", "error"],
		[true, away, "handed back", "error"],
		[true, broken, "handed back", "error"],
		[true, refused, "error", "error"],
	];

	it.each(rows)("(its host asked: %s; %s) leaves one owed %s, and one asked for %s", (wasAsked, error, owed, asked) => {
		const left = (state: StopAsked["was"]["state"], isOwed: boolean) =>
			failedStopOutcome({ was: from(state) }, { asked: wasAsked, error, owed: isOwed });
		expect([left("running", true), left("running", false)]).toEqual([owed, asked]);
		expect([left("paused", true), left("paused", false)]).toEqual([owed === "handed back" ? "stopping" : owed, asked]);
		// Nothing has become of one in `error`, whatever its host said.
		expect([left("error", true), left("error", false)]).toEqual(["handed back", asked]);
	});
});
