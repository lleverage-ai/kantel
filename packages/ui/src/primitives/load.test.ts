// What stays on screen when a page's read fails: an earlier value, unless the failure says something against it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { whyOutOfDate } from "../compute/out-of-date.tsx";
import { afterFailure, gotNoAnswer, inAWhile, type Loaded, mayBeDone } from "./load.ts";

const answered = (status: number) => Object.assign(new Error("said so"), { status });
const shown: Loaded<string[]> = { status: "ready", value: ["one"] };

describe("a change that failed", () => {
	it.each([
		["with no answer", new TypeError("Failed to fetch"), true],
		["with one that can't be read", new SyntaxError("Unexpected end of JSON input"), true],
		["by a proxy on the way", { status: 502 }, true],
		["in the server", { status: 500 }, true],
		["as it waited too long", { status: 408 }, true],
		["as not supported", { status: 501 }, false],
		["at a limit", { status: 429 }, false],
		["as refused", { status: 409 }, false],
		["as another try at it is at work", { status: 409, details: { idempotencyKey: "in_progress" } }, true],
		["for a reason of its own", new Error("No"), false],
	])("%s may have been made: %s", (_how, error, may) => {
		expect(mayBeDone(error)).toBe(may);
	});
});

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

describe("reading again in a while", () => {
	afterEach(() => void vi.useRealTimers());

	it("reads once after each wait, and not once a later change takes over", () => {
		vi.useFakeTimers();
		const read = vi.fn();
		const forget = inAWhile(read, [2_000, 10_000, 60_000]);
		vi.advanceTimersByTime(1_999);
		expect(read).not.toHaveBeenCalled();
		vi.advanceTimersByTime(8_001);
		expect(read).toHaveBeenCalledTimes(2);
		forget();
		vi.advanceTimersByTime(100_000);
		expect(read).toHaveBeenCalledTimes(2);
	});
});
