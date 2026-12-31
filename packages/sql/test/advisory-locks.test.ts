// Postgres's advisory locks share one space of numbers across the whole deployment: two uses of one number wait for each
// other, though they have nothing to do with each other.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("gives each use of a Postgres advisory lock a number of its own", () => {
	const root = fileURLToPath(new URL("../../../", import.meta.url));
	const uses = ["packages", "apps"]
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
		.filter((line) => !/^\s*(\*|\/\/)/.test(line))
		.flatMap((line) => [...line.matchAll(/\b7316102\d{3}\b/g)].map(([number]) => number));
	expect(uses.length).toBeGreaterThan(5);
	expect(uses.toSorted()).toEqual([...new Set(uses)].toSorted());
});
