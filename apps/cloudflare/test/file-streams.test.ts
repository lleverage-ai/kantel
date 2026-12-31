import { describe, expect, it } from "vitest";
import { FILE_STREAMS, filePlaces } from "../src/file-streams.ts";

describe("places for files streamed through the stack object", () => {
	it("are so many at once, one account never all of them, each free again once it is given back", async () => {
		// Sandboxes are `<account>/<n>`.
		const place = filePlaces(async (sandboxId) => sandboxId.split("/")[0] ?? "");
		const mine: (() => void)[] = [];
		await expect(
			(async () => {
				for (;;) mine.push(await place("a/1"));
			})(),
		).rejects.toMatchObject({ code: "exhausted" });
		expect(mine.length).toBeGreaterThan(1);
		expect(mine.length).toBeLessThan(FILE_STREAMS);
		// Another account still has one.
		for (let round = 0; round < FILE_STREAMS; round += 1) (await place("b/1"))();
		// Given back twice, it is one place.
		mine[0]?.();
		mine[0]?.();
		await place("a/2");
		await expect(place("a/2")).rejects.toMatchObject({ code: "exhausted" });
	});
});
