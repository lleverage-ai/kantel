import { describe, expect, it } from "vitest";
import {
	ChangeCounter,
	failuresText,
	keepShown,
	retryTargets,
	selectedText,
	settledInTurns,
	stillToDo,
} from "./sandbox-selection.ts";

describe("what a selection covers", () => {
	it("is said of the whole list, which may have more rows than are on screen, and may still be coming", () => {
		expect(selectedText(3, 2_400, false)).toBe("3 of 2,400 selected");
		expect(selectedText(2_400, 2_400, false)).toBe("All 2,400 selected");
		expect(selectedText(200, 200, true)).toBe("200 selected, more loading");
	});
});

describe("a slow bulk-stop answer", () => {
	it("applies when nothing changed the sandbox after it was asked", () => {
		const changes = new ChangeCounter();
		const a = changes.ask("a");
		const b = changes.ask("b");
		expect(changes.take("a", a)).toBe(true);
		expect(changes.take("b", b)).toBe(true);
	});

	it("doesn't bring back a sandbox deleted while it was waiting", () => {
		const changes = new ChangeCounter();
		const asked = changes.ask("a");
		// A's stop answered, then A was deleted from its row's menu; B's slow stop is the only one still to come.
		expect(changes.take("a", asked)).toBe(true);
		expect(changes.take("a")).toBe(true);
		// Had A's stop been the slow one, its answer now is stale.
		expect(changes.take("a", asked)).toBe(false);
	});

	it("loses to a row action that answered first", () => {
		const changes = new ChangeCounter();
		const asked = changes.ask("a");
		expect(changes.take("a")).toBe(true);
		expect(changes.take("a", asked)).toBe(false);
		// The row's own changes always apply.
		expect(changes.take("a")).toBe(true);
	});
});

describe("the ticked sandboxes", () => {
	it("drops one a search hides, so clearing the search doesn't tick it again", () => {
		let ticked: ReadonlySet<string> = new Set(["a"]);
		ticked = keepShown(ticked, ["b"]);
		ticked = new Set([...ticked, "b"]);
		ticked = keepShown(ticked, ["a", "b", "c"]);
		expect([...ticked]).toEqual(["b"]);
	});

	it("is unchanged by a refresh that still shows them all", () => {
		const ticked: ReadonlySet<string> = new Set(["a", "b"]);
		expect(keepShown(ticked, ["c", "b", "a"])).toBe(ticked);
	});
});

describe("a bulk delete that partly failed", () => {
	it("tries again only the ones that failed", () => {
		const results: PromiseSettledResult<unknown>[] = [
			{ status: "fulfilled", value: undefined },
			{ status: "rejected", reason: new Error("busy") },
			{ status: "fulfilled", value: undefined },
		];
		expect(stillToDo(["a", "b", "c"], results)).toEqual(["b"]);
		expect(stillToDo(["a"], [{ status: "fulfilled", value: undefined }])).toEqual([]);
	});

	const partly: PromiseSettledResult<unknown>[] = [
		{ status: "fulfilled", value: undefined },
		{ status: "rejected", reason: new Error("busy") },
	];

	it("keeps the confirmation open on the failed ones while it still asks about them", () => {
		const attempted = ["a", "b"];
		expect(retryTargets(attempted, attempted, partly)).toEqual(["b"]);
	});

	it("doesn't reopen a confirmation closed while it ran", () => {
		expect(retryTargets(undefined, ["a", "b"], partly)).toBeUndefined();
	});

	it("leaves a confirmation opened since on its own targets", () => {
		const newer = ["c"];
		expect(retryTargets(newer, ["a", "b"], partly)).toBe(newer);
		// The same names in a new confirmation are still a new confirmation.
		const again = ["a", "b"];
		expect(retryTargets(again, ["a", "b"], partly)).toBe(again);
	});
});

describe("a bulk action", () => {
	const boxes = Array.from({ length: 20 }, (_, at) => ({ name: `box-${at}` }));

	it("sends a few calls at a time, says how many have ended, and answers each in its place", async () => {
		let under = 0;
		let most = 0;
		const ended: number[] = [];
		const results = await settledInTurns(
			boxes,
			async ({ name }) => {
				most = Math.max(most, ++under);
				await new Promise((resolve) => setTimeout(resolve, 1));
				under -= 1;
				if (name === "box-3") throw new Error("Its host is away");
			},
			(count) => ended.push(count),
		);
		expect(most).toBe(4);
		expect(ended).toEqual(boxes.map((_, at) => at + 1));
		expect(stillToDo(boxes, results)).toEqual([{ name: "box-3" }]);
	});

	it("names what failed, each reason once, and counts the names past five", () => {
		const no = (why: string) => ({ status: "rejected", reason: new Error(why) }) as const;
		const done = { status: "fulfilled", value: undefined } as const;
		const failed = (...results: PromiseSettledResult<unknown>[]) => failuresText("stop", boxes, results);
		expect(failed(done, no("Its host is away"))).toBe("Kantel couldn't stop box-1: Its host is away.");
		expect(failed(no("Away."), no("Moving."), no("Away."))).toBe(
			"Kantel couldn't stop box-0 and box-2: Away. Kantel couldn't stop box-1: Moving.",
		);
		expect(failed(...boxes.map(() => no("Away.")))).toBe(
			"Kantel couldn't stop box-0, box-1, box-2, box-3, box-4 and 15 more: Away.",
		);
	});
});
