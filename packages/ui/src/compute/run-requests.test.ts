import { describe, expect, it, vi } from "vitest";
import { noteRunAsked, unlessAskedSince } from "./run-requests.ts";
import { settledInTurns, stillToDo } from "./sandboxes/sandbox-selection.ts";

describe("a bulk stop still to reach a sandbox", () => {
	it("leaves alone one paused meanwhile, answered or not, and stops the rest", async () => {
		const targets = ["a", "b", "c", "d", "e", "f"].map((id) => ({ id }));
		const waiting: (() => void)[] = [];
		const stopped: string[] = [];
		const stop = async ({ id }: { id: string }) => {
			stopped.push(id);
			await new Promise<void>((done) => waiting.push(done));
		};
		const done = settledInTurns(targets, unlessAskedSince(targets, stop), () => {});
		expect(stopped).toEqual(["a", "b", "c", "d"]);
		// E is paused from its row or its page, its answer still to come.
		noteRunAsked("e");
		for (const answer of waiting.splice(0)) answer();
		await vi.waitFor(() => expect(waiting).toHaveLength(1));
		waiting[0]?.();
		const results = await done;
		expect(stopped).toEqual(["a", "b", "c", "d", "f"]);
		// Nothing of it failed, so it isn't left ticked to try again.
		expect(stillToDo(targets, results)).toEqual([]);
	});

	it("stops one that was paused and resumed before the stop was asked for", async () => {
		noteRunAsked("g");
		const stop = vi.fn(async () => {});
		await unlessAskedSince([{ id: "g" }], stop)({ id: "g" });
		expect(stop).toHaveBeenCalledOnce();
	});
});
