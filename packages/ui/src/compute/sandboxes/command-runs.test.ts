import { describe, expect, it } from "vitest";
import type { CommandLine, SandboxCommand } from "../compute-model.ts";
import {
	createCommandRuns,
	folderOf,
	RUN_BOX,
	recentLines,
	startRun,
	TRIED_AGAIN_FOR_MS,
	type UnansweredRun,
} from "./command-runs.ts";
import { commandRunsOf } from "./kept-command-runs.ts";

const line: CommandLine = { command: "make deploy", cwd: "/home/user/app" };
const commandOf = (from: CommandLine, startedAt = 0): SandboxCommand => ({
	...{ id: `cmd_${startedAt}`, startedAt, state: "running", by: "", stdout: "", stderr: "", outputCut: false },
	...from,
});
const noAnswer = new TypeError("Failed to fetch");
const answered = (status: number, details?: object) => Object.assign(new Error("Said so."), { status, details });

/** A gateway that runs each key once. `fails` is what the page gets in place of an answer, one for each call. */
function gateway(...fails: (Error | undefined)[]) {
	const ran = new Map<string, SandboxCommand>();
	const start = async (asked: CommandLine, key: string) => {
		const fail = fails.shift();
		const command = ran.get(key) ?? commandOf(asked, ran.size);
		ran.set(key, command);
		if (fail !== undefined) throw fail;
		return command;
	};
	return { ran, start };
}

async function unansweredAt(start: Parameters<typeof startRun>[0], now = 0, earlier?: UnansweredRun) {
	const outcome = await startRun(start, line, earlier, now);
	if (!("unanswered" in outcome)) throw new Error("It was answered.");
	return outcome.unanswered;
}

describe("a run whose answer was lost", () => {
	it("is answered the one it started when tried again, whatever ran meanwhile and however often it is lost", async () => {
		const { ran, start } = gateway(noAnswer, undefined, answered(502));
		const first = await unansweredAt(start);
		await startRun(start, { command: "ls" }, undefined, 1);
		const second = await unansweredAt(start, 20 * 60_000, first);
		expect(second).toMatchObject({ key: first.key, firstAt: 0 });
		const outcome = await startRun(start, line, second, 21 * 60_000);
		expect(outcome).toMatchObject({ started: { command: "make deploy" } });
		expect([...ran.values()].map(({ command }) => command)).toEqual(["make deploy", "ls"]);
	});

	it("isn't sent again once Kantel may have forgotten its key", async () => {
		const { ran, start } = gateway(noAnswer);
		const first = await unansweredAt(start, 5);
		const late = await startRun(start, line, first, 5 + TRIED_AGAIN_FOR_MS + 1);
		expect(late).toMatchObject({ refused: expect.stringContaining("Check the list before you run it again") });
		expect(ran.size).toBe(1);
	});

	it.each([401, 403, 404, 429])("stays unanswered where the next try is turned away with %s", async (status) => {
		const { start } = gateway(noAnswer, answered(status));
		const first = await unansweredAt(start);
		expect(await unansweredAt(start, 1, first)).toMatchObject({ key: first.key, why: "Said so." });
	});

	it("stays so while the first try is still at work, and is let go once Kantel can't say", async () => {
		const { start } = gateway(
			noAnswer,
			answered(409, { idempotencyKey: "in_progress" }),
			answered(409, { idempotencyKey: "held" }),
		);
		const second = await unansweredAt(start, 1, await unansweredAt(start));
		expect(await startRun(start, line, second, 2)).toEqual({ refused: "Said so." });
	});

	it("says what Kantel did, and not what the browser did", async () => {
		expect((await unansweredAt(gateway(noAnswer).start)).why).toBe("Kantel didn't answer.");
		expect((await unansweredAt(gateway(answered(503)).start)).why).toBe("Said so.");
	});
});

it("is refused, with nothing to find out, where Kantel says no at once", async () => {
	expect(await startRun(gateway(answered(403)).start, line, undefined, 0)).toEqual({ refused: "Said so." });
});

describe("what someone typed and sent", () => {
	const home = "/home/user";
	/** Runs whose starts are answered by hand, in any order. */
	function held() {
		const sent: { readonly key: string; readonly answer: (how: SandboxCommand | Error) => void }[] = [];
		const runs = createCommandRuns({
			run: (_line, key) =>
				new Promise((resolve, reject) => {
					sent.push({ key, answer: (how) => (how instanceof Error ? reject(how) : resolve(how)) });
				}),
			stop: async () => ({ state: "killed" }),
		});
		return { runs, sent };
	}

	it("sends one run at a time, and empties the box of that one alone", async () => {
		const { runs, sent } = held();
		runs.type({ command: "make deploy", folder: "app" });
		const first = runs.start(line, RUN_BOX, home);
		await runs.start({ command: "ls", cwd: home }, "cmd_1", home);
		expect(sent).toHaveLength(1);
		sent[0]?.answer(commandOf(line));
		await first;
		expect(runs.typed()).toEqual({ command: "", folder: "app" });

		const second = runs.start(line, "cmd_0", home);
		runs.type({ command: "make dep" });
		sent[1]?.answer(commandOf(line, 1));
		await second;
		expect(runs.typed().command).toBe("make dep");
		expect(runs.state().starting).toBeUndefined();
	});

	it("sends a line whose first try was lost under the same key, whatever was pressed for it, until it is let go", async () => {
		const { runs, sent } = held();
		const go = async (pressed: string, how: SandboxCommand | Error) => {
			const ended = runs.start(line, pressed, home);
			sent.at(-1)?.answer(how);
			await ended;
		};
		await go(RUN_BOX, noAnswer);
		await go("cmd_9", noAnswer);
		expect(runs.state().unanswered).toHaveLength(1);
		expect(new Set(sent.map(({ key }) => key)).size).toBe(1);
		runs.letGo(sent[0]?.key ?? "");
		await go(RUN_BOX, commandOf(line));
		expect(new Set(sent.map(({ key }) => key)).size).toBe(2);
	});

	it("can repeat a command only where its line is all there was to it", async () => {
		const { runs, sent } = held();
		const theirs = commandOf(line, 7);
		expect(runs.canRepeat(theirs, home)).toBe(false);
		const mine = runs.start(line, RUN_BOX, home);
		sent[0]?.answer(noAnswer);
		await mine;
		// Its key answers what it started, whichever row it is sent from.
		expect(runs.canRepeat(theirs, home)).toBe(true);
		const again = runs.start(line, theirs.id, home);
		sent[1]?.answer(commandOf(line, 8));
		await again;
		expect(runs.canRepeat(theirs, home)).toBe(false);
		expect(runs.canRepeat(commandOf(line, 8), home)).toBe(true);
	});

	it.each([
		{ command: "make dep", folder: "/srv" },
		{ command: "", folder: "/srv" },
		{ command: "make dep", folder: undefined },
	])(
		"has $command in $folder back from a box filled from the list, once asked for or once that has run",
		async (draft) => {
			const { runs, sent } = held();
			runs.type(draft);
			runs.fill(line, home);
			runs.fill({ command: "ls", cwd: home }, home);
			expect(runs.typed()).toMatchObject({ command: "ls", folder: undefined });
			runs.putBack();
			expect(runs.typed()).toMatchObject(draft);
			runs.fill(line, home);
			runs.type({ command: "make deploy --dry-run" });
			const edited = { command: "make deploy --dry-run", cwd: line.cwd ?? home };
			const ran = runs.start(edited, RUN_BOX, home);
			sent[0]?.answer(commandOf(edited));
			await ran;
			expect(runs.typed()).toMatchObject(draft);
			// An emptied box is the person's own again, and one that had nothing has nothing to put back.
			runs.fill(line, home);
			runs.type({ command: "", folder: undefined });
			expect(runs.typed().filled).toBeUndefined();
			runs.fill(line, home);
			expect(runs.typed().filled).toEqual({ replaced: undefined });
		},
	);

	it("is kept for each sandbox of a source, and goes with the source", () => {
		const source = {};
		commandRunsOf(source, "sbx_1").type({ command: "make dep" });
		expect(commandRunsOf(source, "sbx_1").typed().command).toBe("make dep");
		expect(commandRunsOf(source, "sbx_2").typed().command).toBe("");
		expect(commandRunsOf({}, "sbx_1").typed().command).toBe("");
	});
});

it("goes back through the last commands, newest first, each once for each folder", () => {
	const ran = [
		commandOf({ command: "npm test", cwd: "/a" }, 1),
		commandOf({ command: "npm test", cwd: "/b" }, 2),
		commandOf({ command: "npm test", cwd: "/a" }, 4),
		commandOf({ command: "ls" }, 3),
	];
	expect(recentLines(ran)).toEqual([
		{ command: "npm test", cwd: "/a" },
		{ command: "ls" },
		{ command: "npm test", cwd: "/b" },
	]);
});

it.each([
	["", "/home/user"],
	[" ~ ", "/home/user"],
	["~/app/", "/home/user/app"],
	["app", "/home/user/app"],
	["app/./api/../web", "/home/user/app/web"],
	["../other", "/home/other"],
	["/srv//www/", "/srv/www"],
	["/..", "/"],
	["/", "/"],
	["~app", "/home/user/~app"],
])("takes %j as %s", (typed, folder) => {
	expect(folderOf(typed, "/home/user")).toBe(folder);
});
