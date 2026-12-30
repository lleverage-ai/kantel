import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkBundleBudget, formatBudgetFailure } from "../../scripts/bundle-budget.ts";

const dirs: string[] = [];

function makeDist(files: Record<string, string>) {
	const dir = join(tmpdir(), `kantel-budget-${crypto.randomUUID()}`);
	dirs.push(dir);
	mkdirSync(join(dir, "assets"), { recursive: true });
	for (const [rel, content] of Object.entries(files)) {
		writeFileSync(join(dir, rel), content);
	}
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("console bundle budget check", () => {
	it("passes when entry and Sandboxes first load stay under budget and keep deferred chunks out", () => {
		const dir = makeDist({
			"index.html": `<script type="module" src="/assets/index-aaa.js"></script><link rel="modulepreload" href="/assets/shared-bbb.js">`,
			"assets/index-aaa.js": `import "./shared-bbb.js"; export const app = 1;`,
			"assets/shared-bbb.js": `export const shared = 2;`,
			"assets/sandboxes-page-ccc.js": `import "./shared-bbb.js"; export const SandboxesPage = 3;`,
			"assets/api-source-ddd.js": `export const apiCompute = 4;`,
			"assets/fixtures-eee.js": `export const fixtures = "${"x".repeat(50_000)}";`,
			"assets/languages-fff.js": `export const hljs = "${"y".repeat(50_000)}";`,
		});
		const report = checkBundleBudget(dir, { entryJsGzipBytes: 10_000, sandboxesFirstLoadGzipBytes: 20_000 });
		expect(report.violations).toEqual([]);
		expect(report.entryChunks.map((c) => c.file).sort()).toEqual(["index-aaa.js", "shared-bbb.js"]);
		expect(report.sandboxesFirstLoadChunks.map((c) => c.file).sort()).toEqual([
			"api-source-ddd.js",
			"index-aaa.js",
			"sandboxes-page-ccc.js",
			"shared-bbb.js",
		]);
	});

	it("fails with actionable guidance when a budget is exceeded or a deferred chunk leaks into first load", () => {
		// Incompressible random-ish payload to guarantee gzip exceeds 100 bytes.
		const payload = Array.from({ length: 400 }, (_, i) => ((i * 7919) % 97).toString(36)).join("");
		const dir = makeDist({
			"index.html": `<script type="module" src="/assets/index-aaa.js"></script>`,
			"assets/index-aaa.js": `import "./fixtures-eee.js"; export const data = "${payload}";`,
			"assets/fixtures-eee.js": `export const sample = 1;`,
		});
		const report = checkBundleBudget(dir, { entryJsGzipBytes: 100, sandboxesFirstLoadGzipBytes: 100 });
		expect(report.violations.length).toBeGreaterThanOrEqual(2);
		expect(report.violations.some((v) => v.includes("Entry JS gzipped size"))).toBe(true);
		expect(report.violations.some((v) => v.includes('Deferred chunk "fixtures-eee.js"'))).toBe(true);

		const message = formatBudgetFailure(report);
		expect(message).toContain("What to do:");
		expect(message).toContain("dynamic import()");
		expect(message).toContain("bundle-budget.ts");
	});
});
