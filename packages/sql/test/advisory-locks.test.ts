// Postgres's advisory locks share one space of numbers across the whole deployment: two uses of one number wait for each
// other, though they have nothing to do with each other.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("gives each use of a Postgres advisory lock a number of its own", () => {
	const root = fileURLToPath(new URL("../../../", import.meta.url));
	const lines = ["packages", "apps"]
		.flatMap((group) => readdirSync(join(root, group)).map((name) => join(root, group, name, "src")))
		.flatMap((source) => {
			try {
				return readdirSync(source, { recursive: true, encoding: "utf8" }).map((file) => join(source, file));
			} catch {
				return [];
			}
		})
		.filter((file) => file.endsWith(".ts"))
		.flatMap((file) => readFileSync(file, "utf8").split("\n"))
		.filter((line) => !/^\s*(\*|\/\/)/.test(line));
	const numbers = (pattern: RegExp) => lines.flatMap((line) => [...line.matchAll(pattern)].map(([, number]) => number));
	// A lock by two numbers, the second its account's or address's, is in a space of its own.
	for (const [uses, least] of [
		[numbers(/\b(7316102\d{3})\b/g), 6],
		[numbers(/advisory\w*\((\d+), /g), 3],
	] as const) {
		expect(uses.length).toBeGreaterThanOrEqual(least);
		expect(uses.toSorted()).toEqual([...new Set(uses)].toSorted());
	}
});
