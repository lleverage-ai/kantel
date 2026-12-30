import { globSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../../../", import.meta.url).pathname;
const modules = ["icons.tsx", "lucide.tsx"];

describe("icons", () => {
	// `index.ts` exports every icon, so nothing else notices one whose last screen went. A story alone is no use for one.
	it("are each used by the library or the console", () => {
		const used = globSync(["packages/ui/src/**/*.{ts,tsx}", "apps/console/src/**/*.{ts,tsx}"], { cwd: root })
			.filter((path) => !/\.(stories|test)\.tsx?$/.test(path) && !modules.includes(basename(path)))
			.map((path) => readFileSync(`${root}${path}`, "utf8"))
			.join("\n");
		const names = new Set(used.match(/\w+Icon\b/g));
		const icons = modules.flatMap((module) =>
			[
				...readFileSync(new URL(`../src/primitives/${module}`, import.meta.url), "utf8").matchAll(
					/^export const (\w+Icon)\b/gm,
				),
			].map(([, name]) => name as string),
		);
		expect(icons.length).toBeGreaterThan(0);
		expect(icons.filter((name) => !names.has(name))).toEqual([]);
	});
});
