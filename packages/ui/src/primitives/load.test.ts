// What stays on screen when a page's read fails: an earlier value, unless the failure says something against it.
import { describe, expect, it } from "vitest";
import { whyOutOfDate } from "../compute/out-of-date.tsx";
import { afterFailure, gotNoAnswer, type Loaded } from "./load.ts";

const answered = (status: number) => Object.assign(new Error("said so"), { status });
const shown: Loaded<string[]> = { status: "ready", value: ["one"] };

describe("a read that failed", () => {
	it("got no answer when the network, the server or a time limit failed it, not when it was refused", () => {
		for (const error of [
			new TypeError("Failed to fetch"),
			new DOMException("timed out", "TimeoutError"),
			...[408, 429, 500, 502, 503, 504].map(answered),
		]) {
			expect(gotNoAnswer(error)).toBe(true);
		}
		for (const error of [new Error("no"), undefined, "no", ...[400, 401, 403, 404, 409, 501].map(answered)]) {
			expect(gotNoAnswer(error)).toBe(false);
		}
	});

	it("keeps what was read before, marked as out of date, when it got no answer", () => {
		const [down, offline] = [answered(503), new TypeError("Failed to fetch")];
		expect(afterFailure(shown, down)).toEqual({ status: "ready", value: ["one"], stale: { error: down } });
		expect(afterFailure({ ...shown, stale: { error: down } }, offline)).toEqual({
			status: "ready",
			value: ["one"],
			stale: { error: offline },
		});
		expect(whyOutOfDate(Object.assign(new Error("Kantel couldn't ask GitHub"), { status: 503 }))).toBe(
			"Kantel couldn't ask GitHub.",
		);
		expect(whyOutOfDate(offline)).toBe("Kantel isn't answering.");
	});

	it("shows its error when it was refused, or there is nothing whole to keep", () => {
		const gone = answered(404);
		expect(afterFailure(shown, gone)).toEqual({ status: "error", error: gone });
		const down = answered(503);
		expect(afterFailure({ status: "loading" }, down)).toEqual({ status: "error", error: down });
		expect(afterFailure({ status: "ready", value: ["one"], partial: true }, down)).toEqual({
			status: "error",
			error: down,
		});
	});
});
