// What becomes of a running command's record, a row for each of what may be known of it and what its sandbox may be at.
import { describe, expect, it } from "vitest";
import {
	type CommandEnding,
	type CommandOutcome,
	commandEnding,
	type EndsIn,
	LOST_COMMAND_MS,
} from "../src/commands/command-outcomes.ts";
import type { StoredSandbox } from "../src/store.ts";

const ended = (exitCode: number, more: { beforeStop?: boolean; timedOut?: boolean } = {}): CommandOutcome => ({
	kind: "ended",
	result: { exitCode, stdout: "", stderr: "", timedOut: more.timedOut === true },
	...(more.beforeStop === undefined ? {} : { beforeStop: more.beforeStop }),
});

const OUTCOMES = {
	succeeded: ended(0),
	failed: ended(2),
	"timed out": ended(0, { timedOut: true }),
	"failed, before its stop": ended(2, { beforeStop: true }),
	"call failed": { kind: "call failed" },
	"still runs": { kind: "still runs" },
	"not known": { kind: "not known" },
	"can't say": { kind: "can't say" },
	"no answer": { kind: "no answer" },
} as const satisfies { readonly [name: string]: CommandOutcome };
type Name = keyof typeof OUTCOMES;
const NAMES = Object.keys(OUTCOMES) as Name[];

const NOW = 1_000_000;
const moving = (from: "running" | "paused", phase: string, keepMemory = false): EndsIn =>
	({ state: from === "paused" ? "starting" : "running", moving: { from, phase, keepMemory } }) as unknown as EndsIn;
const dropped = (settlesAt?: number): EndsIn => ({
	state: "error",
	memoryDropped: { at: NOW - 1, generation: 1, why: "its VM ended", ...(settlesAt === undefined ? {} : { settlesAt }) },
});
const booting = (from?: StoredSandbox["state"]): EndsIn => ({ state: "starting", booting: { heartbeatAt: 1, from } });

/** What each outcome comes to there: `record` for those named, or `kill`, and `leave` for the rest. */
const recorded = (...names: Name[]) => ({ record: names, kill: [] as Name[] });
const killed = (...names: Name[]) => ({ record: ["succeeded"] as Name[], kill: names });
const ENDS = ["succeeded", "failed", "timed out", "failed, before its stop"] as const;
const ALL_BUT_SUCCESS = NAMES.filter((name) => name !== "succeeded");

describe("a running command whose sandbox", () => {
	it.each<[string, EndsIn | undefined, { readonly record: Name[]; readonly kill: Name[] }, settles?: boolean]>([
		["runs", { state: "running" }, recorded(...ENDS, "call failed", "not known")],
		["is in error", { state: "error" }, recorded(...ENDS, "call failed")],
		["is paused", { state: "paused" }, recorded(...ENDS, "call failed")],
		["isn't recorded any more", undefined, recorded(...ENDS, "call failed")],
		["is being stopped", { state: "stopping" }, recorded("succeeded", "failed, before its stop")],
		["is being deleted", { state: "deleting" }, recorded("succeeded", "failed, before its stop")],
		["is booted afresh from paused", { ...booting("paused"), memoryDropping: "started afresh" }, recorded("succeeded")],
		["is booted again, having run", booting("running"), recorded(...ENDS)],
		["is booted from stopped", booting("stopped"), recorded(...ENDS, "call failed")],
		["moves with its memory", moving("running", "final-copy", true), recorded(...ENDS, "call failed", "not known")],
		["moves from paused without it", moving("paused", "copying"), recorded("succeeded")],
		["is copied for a move without it", moving("running", "copying"), recorded(...ENDS, "call failed", "not known")],
		["is stopped for that move", moving("running", "stopping"), recorded(...ENDS)],
		["was stopped for that move", moving("running", "final-copy"), recorded("succeeded")],
		["has let go of its memory in a boot", dropped(), killed(...ALL_BUT_SUCCESS)],
		["ended just now, read by anyone", dropped(NOW + 1), killed("failed", "timed out", "failed, before its stop")],
		[
			"ended just now, asked by who ends its commands",
			dropped(NOW + 1),
			killed("failed", "timed out", "failed, before its stop", "still runs", "not known", "can't say"),
			true,
		],
		["ended a while ago", dropped(NOW), killed(...ALL_BUT_SUCCESS)],
	])("%s", (_name, sandbox, { record, kill }, settles) => {
		const command = { startedAt: NOW - LOST_COMMAND_MS };
		const expected = Object.fromEntries(
			NAMES.map((name): [Name, CommandEnding] => [
				name,
				record.includes(name) ? "record" : kill.includes(name) ? "kill" : "leave",
			]),
		);
		const came = Object.fromEntries(
			NAMES.map((name) => [name, commandEnding(command, OUTCOMES[name], sandbox, NOW, settles)]),
		);
		expect(came).toEqual(expected);
	});

	it("let go of an earlier memory is none of a later one's", () => {
		const command = { startedAt: 0, memoryGeneration: 1 };
		for (const name of NAMES) expect(commandEnding(command, OUTCOMES[name], dropped(), NOW)).not.toBe("kill");
	});

	it("runs isn't lost in its first minute, when its host may not have recorded its start", () => {
		const command = { startedAt: NOW - LOST_COMMAND_MS + 1 };
		expect(commandEnding(command, OUTCOMES["not known"], { state: "running" }, NOW)).toBe("leave");
	});
});
