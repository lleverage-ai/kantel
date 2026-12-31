import { describe, expect, it } from "vitest";
import { jsonSize } from "../src/json-size.ts";

const over = (value: unknown) => jsonSize(value) - JSON.stringify(value).length;

describe("jsonSize", () => {
	it("is never less than the JSON, whatever is in it", () => {
		const texts = ["", "plain", 'say "hi"\\\n', "\u0000\u001f\u007f", "caf\u00e9 \u{1f980}", "\ud800 alone", "\u2028"];
		const numbers = [0, 9, 10, 99, 999, 1000, 999_999_999_999_999, Number.MAX_SAFE_INTEGER, 1e21, -7, 0.1 + 0.2];
		numbers.push(-1.2345678901234567e-308, 5e-324, Number.MAX_VALUE, Number.NaN, 2 ** 53, 0.000001);
		for (let digits = 1; digits < 16; digits += 1) numbers.push(10 ** digits - 1, 10 ** digits, 10 ** digits + 1);
		for (const value of [...texts, ...numbers, true, false, null, [], {}]) {
			for (const each of [value, [value, value], { value }, { [String(value)]: [value] }]) {
				expect(over(each), JSON.stringify(each)).toBeGreaterThanOrEqual(0);
			}
		}
		expect(over({ stdout: "aGk=", stderr: "" })).toBeGreaterThanOrEqual(0);
	});

	it("is close to it for what hosts say most", () => {
		const sandbox = { id: "sbx_0123456789", kind: "microvm", cpu: 0.125, memUsedBytes: 1_234_567_890, oomKills: 0 };
		const tick = {
			kind: "usage",
			usage: { at: 1_793_793_600_000, sandboxes: Array.from({ length: 20 }, () => sandbox) },
		};
		expect(jsonSize(tick)).toBeLessThan(1.3 * JSON.stringify(tick).length);
		const output = { kind: "exec.output", stdout: "aGk=".repeat(8192), at: 1_793_793_600_000 };
		expect(over(output)).toBeLessThan(16);
	});
});
