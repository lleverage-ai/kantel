// The README's table of where things are names files by hand: one renamed or removed since is caught here.
import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("names only files there are in the README's table", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const rows =
		readme
			.split("## Where things are")[1]
			?.split("\n## ")[0]
			?.match(/^\|.*$/gm) ?? [];
	const named = rows.flatMap((row) => [...row.matchAll(/`([^`]+\.tsx?)`/g)].map(([, file]) => file));
	expect(named.length).toBeGreaterThan(50);
	expect(named.filter((file) => !existsSync(new URL(`../src/compute/${file}`, import.meta.url)))).toEqual([]);
});
