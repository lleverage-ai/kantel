// A pull request runs only the tests picked here before it merges, and a green main deploys, so what matters is that
// nothing a change can break is left out.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { planTests, readUnits, type Unit } from "../affected.ts";

const unit = (dir: string, options: Partial<Unit> = {}): Unit => ({
	dir,
	name: `@kantel/${dir.split("/").at(-1)}`,
	ownSuite: false,
	dependencies: [],
	reads: [],
	...options,
});

const units: Unit[] = [
	unit("packages/contracts"),
	unit("packages/store", { dependencies: ["@kantel/contracts"] }),
	unit("packages/ui"),
	unit("apps/gateway", { dependencies: ["@kantel/store"], reads: ["deploy/compose.yaml"], ownSuite: true }),
	{ dir: "tools/index", ownSuite: false, dependencies: [], reads: ["packages/store/src"] },
	{ dir: "tools/ci", ownSuite: false, dependencies: [], reads: [] },
];
const picked = (...changed: string[]): string[] => [...planTests(changed, units).units.keys()].sort();
const all = units.map((each) => each.dir).sort();

describe("planTests", () => {
	it("runs a changed package and everything that depends on it, however far, by name or by path", () => {
		expect(picked("packages/contracts/src/ids.ts")).toEqual([
			"apps/gateway",
			"packages/contracts",
			"packages/store",
			"tools/index",
		]);
		expect(picked("packages/ui/package.json")).toEqual(["packages/ui"]);
	});

	it("runs only a package's own tests when only they changed, unless its code changed too", () => {
		expect(picked("packages/contracts/test/ids.test.ts")).toEqual(["packages/contracts"]);
		expect(picked("packages/ui/src/button.test.ts")).toEqual(["packages/ui"]);
		expect(picked("packages/store/test/a.test.ts", "packages/store/src/a.ts")).toEqual([
			"apps/gateway",
			"packages/store",
			"tools/index",
		]);
	});

	it("runs nothing for docs and code no vitest suite loads, but the reader of a file that a test names", () => {
		expect(picked("README.md", "packages/store/README.md", "docs/site/sidebar.mjs", "apps/host/main.go")).toEqual([]);
		expect(picked("deploy/other.yaml")).toEqual([]);
		expect(picked("deploy/compose.yaml")).toEqual(["apps/gateway"]);
	});

	it("runs everything for shared config, the lockfile, CI, and any path it doesn't know", () => {
		for (const path of [
			"pnpm-lock.yaml",
			"package.json",
			"tsconfig.base.json",
			"vitest.config.ts",
			"patches/a.patch",
			".github/workflows/ci.yml",
			"tools/ci/affected.ts",
			"new-folder/a.ts",
		]) {
			const plan = planTests(["README.md", path], units);
			expect([...plan.units.keys()].sort(), path).toEqual(all);
			expect(plan.everything, path).toContain(path);
		}
	});
});

describe("this repository", () => {
	const real = readUnits(join(import.meta.dirname, "../../.."));
	const dirs = (path: string) => [...planTests([path], real).units.keys()];

	it("has every workspace package, without the site, which is outside the workspace", () => {
		const found = real.map((each) => each.dir);
		for (const dir of ["packages/contracts", "apps/console", "images/isolate-host", "targets/selfhosted/sandbox"]) {
			expect(found).toContain(dir);
		}
		expect(found).not.toContain("apps/site");
		expect(found).not.toContain("apps/host/isolate-runtime");
	});

	it("knows the files tests read across packages", () => {
		expect(dirs("apps/host/guest/Dockerfile")).toContain("packages/hosts");
		expect(dirs("images/browser/agent/reflex.mjs")).toContain("packages/browser");
		expect(dirs("deploy/compose/compose.yaml")).toContain("apps/selfhosted");
		expect(dirs("packages/compute/src/base-images.ts")).toContain("tools/base-images");
	});
});
