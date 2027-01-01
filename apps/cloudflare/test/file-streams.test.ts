import { describe, expect, it } from "vitest";
import { FILE_BYTES, FILE_HELD, filePlaces } from "../src/file-streams.ts";

// Sandboxes are `<account>/<n>`.
const accountOf = async (sandboxId: string) => sandboxId.split("/")[0] ?? "";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("room for files passing through the stack object", () => {
	it("is so much at once, one account never having all of it, each place free again once it is given back", async () => {
		const place = filePlaces(accountOf, { stream: 5, part: 5 });
		const fill = async (sandboxId: string, held: "stream" | "part") => {
			const mine: (() => void)[] = [];
			await expect(
				(async () => {
					for (;;) mine.push(await place(sandboxId, held));
				})(),
			).rejects.toMatchObject({ code: "exhausted", details: { retryAfterSeconds: 1 } });
			return mine;
		};
		const mine = await fill("a/1", "stream");
		expect(mine.length).toBeGreaterThan(1);
		// Another account still has some, and with all the streams there may be there is room for a call of a part.
		const theirs = await fill("b/1", "stream");
		expect(theirs.length).toBeGreaterThan(0);
		const parts = await fill("a/1", "part");
		expect(parts.length).toBeGreaterThan(0);
		const streams = mine.length + theirs.length;
		expect(streams * FILE_HELD.stream + parts.length * FILE_HELD.part).toBeLessThanOrEqual(FILE_BYTES);
		for (const leave of [...theirs, ...parts]) leave();
		// Given back twice, it is one place.
		mine[0]?.();
		mine[0]?.();
		await place("a/2", "stream");
		await expect(place("a/2", "stream")).rejects.toMatchObject({ code: "exhausted" });
	});

	it("is waited for in turn, and not by one whose client has gone", async () => {
		const place = filePlaces(accountOf, { stream: 5, part: 5_000 });
		const held: (() => void)[] = [];
		const order: number[] = [];
		const asking = Array.from({ length: 12 }, async (_, n) => {
			held.push(await place("a/1", "part"));
			order.push(n);
		});
		await pause(20);
		const at = held.length;
		expect(at * FILE_HELD.part).toBeLessThanOrEqual(FILE_BYTES);
		expect(at).toBeLessThan(12);
		const gone = new AbortController();
		const left = place("a/1", "part", gone.signal);
		gone.abort(new Error("gone"));
		await expect(left).rejects.toThrow("gone");
		// Another account doesn't wait behind them.
		(await place("b/1", "part"))();
		for (let n = 0; n < 12; n += 1) {
			await pause(0);
			held[n]?.();
		}
		await Promise.all(asking);
		expect(order).toEqual(order.toSorted((a, b) => a - b));
	});
});
