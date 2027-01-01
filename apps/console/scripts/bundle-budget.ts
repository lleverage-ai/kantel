// Enforces the console's first-load JavaScript bundle budget after `vite build`.
// Measures the gzipped size of:
//   1. Every script referenced by `dist/index.html` (entry + static modulepreloads).
//   2. The full first load for opening Sandboxes on the API (entry + sandboxes-page + api-source and their static JS deps).
// Also checks that deferred bundles (sample fixtures, highlight.js, sign-in, and secondary pages) never sneak back into
// the initial load.

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

export interface BundleBudgets {
	/** Max gzipped bytes for the entry script and its static `<link rel="modulepreload">` chunks in index.html. */
	readonly entryJsGzipBytes: number;
	/** Max gzipped bytes for entry + Sandboxes page + API source and their static JS dependencies. */
	readonly sandboxesFirstLoadGzipBytes: number;
}

/** Agreed first-load budgets (gzipped). Raising these requires an explanation in the PR. */
export const DEFAULT_BUDGETS: BundleBudgets = {
	entryJsGzipBytes: 140 * 1024,
	sandboxesFirstLoadGzipBytes: 195 * 1024,
};

/** Chunk prefixes that must stay out of the Sandboxes first load. */
export const FORBIDDEN_FIRST_LOAD_PREFIXES: readonly string[] = [
	"fixtures-",
	"languages-",
	"sign-in-",
	"hosts-page-",
	"templates-page-",
	"environments-page-",
	"snapshots-page-",
	"account-egress-page-",
	"sandbox-page-",
	"usage-metrics-",
	"console-account-dialogs-",
];

export interface ChunkSize {
	readonly file: string;
	readonly rawBytes: number;
	readonly gzipBytes: number;
}

export interface BundleReport {
	readonly entryChunks: readonly ChunkSize[];
	readonly entryGzipBytes: number;
	readonly sandboxesFirstLoadChunks: readonly ChunkSize[];
	readonly sandboxesFirstLoadGzipBytes: number;
	readonly violations: readonly string[];
}

const formatKb = (bytes: number): string => `${(bytes / 1024).toFixed(2)} kB`;

/**
 * Extracts static ES import targets from a built chunk, regardless of minification whitespace
 * (`import "./a.js"`, `import"./a.js"`, `import{a}from"./b.js"`, `import*as x from"./c.js"`, `import x,{y}from"./d.js"`),
 * while ignoring dynamic `import("./lazy.js")` calls.
 */
export function staticImportTargets(code: string): string[] {
	const found = new Set<string>();
	const pattern =
		/(?:^|[;}\n\r])\s*import(?:\s*["']\.\/([^"']+\.js)["']|(?:\s+|(?=[{*]))[^"'();]+?from\s*["']\.\/([^"']+\.js)["'])/g;
	for (const match of code.matchAll(pattern)) {
		const target = match[1] ?? match[2];
		if (target !== undefined) found.add(target);
	}
	return [...found];
}

/** Walks static imports from `roots` within `assetsDir` and returns all reachable JS filenames. */
function collectStaticClosure(roots: readonly string[], codeByFile: ReadonlyMap<string, string>): string[] {
	const visited = new Set<string>();
	const queue = [...roots];
	while (queue.length > 0) {
		const next = queue.shift()!;
		if (visited.has(next)) continue;
		const code = codeByFile.get(next);
		if (code === undefined) continue;
		visited.add(next);
		for (const dep of staticImportTargets(code)) {
			if (!visited.has(dep)) queue.push(dep);
		}
	}
	return [...visited];
}

export function checkBundleBudget(distDir: string, budgets: BundleBudgets = DEFAULT_BUDGETS): BundleReport {
	const indexHtml = readFileSync(join(distDir, "index.html"), "utf8");
	const assetsDir = join(distDir, "assets");
	const jsFiles = readdirSync(assetsDir).filter((file) => file.endsWith(".js"));

	const sizeByFile = new Map<string, ChunkSize>();
	const codeByFile = new Map<string, string>();
	for (const file of jsFiles) {
		const buf = readFileSync(join(assetsDir, file));
		sizeByFile.set(file, { file, rawBytes: buf.byteLength, gzipBytes: gzipSync(buf).byteLength });
		codeByFile.set(file, buf.toString("utf8"));
	}

	const htmlJsRefs = [...indexHtml.matchAll(/(?:src|href)="\/assets\/([^"]+\.js)"/g)].map((m) => m[1]!);
	const entryFiles = collectStaticClosure(htmlJsRefs, codeByFile);

	const sandboxesChunk = jsFiles.find((file) => file.startsWith("sandboxes-page-"));
	const apiSourceChunk = jsFiles.find((file) => file.startsWith("api-source-"));
	const firstLoadRoots = [
		...entryFiles,
		...(sandboxesChunk === undefined ? [] : [sandboxesChunk]),
		...(apiSourceChunk === undefined ? [] : [apiSourceChunk]),
	];
	const firstLoadFiles = collectStaticClosure(firstLoadRoots, codeByFile);

	const toSorted = (files: readonly string[]): ChunkSize[] =>
		files
			.map((file) => sizeByFile.get(file))
			.filter((size): size is ChunkSize => size !== undefined)
			.sort((a, b) => b.gzipBytes - a.gzipBytes);

	const entryChunks = toSorted(entryFiles);
	const sandboxesFirstLoadChunks = toSorted(firstLoadFiles);
	const entryGzipBytes = entryChunks.reduce((sum, chunk) => sum + chunk.gzipBytes, 0);
	const sandboxesFirstLoadGzipBytes = sandboxesFirstLoadChunks.reduce((sum, chunk) => sum + chunk.gzipBytes, 0);

	const violations: string[] = [];
	if (entryChunks.length === 0) {
		violations.push("No entry script found in dist/index.html.");
	}
	if (entryGzipBytes > budgets.entryJsGzipBytes) {
		violations.push(
			`Entry JS gzipped size is ${formatKb(entryGzipBytes)}, over the ${formatKb(budgets.entryJsGzipBytes)} budget.`,
		);
	}
	if (sandboxesFirstLoadGzipBytes > budgets.sandboxesFirstLoadGzipBytes) {
		violations.push(
			`Sandboxes first-load JS gzipped size is ${formatKb(sandboxesFirstLoadGzipBytes)}, over the ${formatKb(budgets.sandboxesFirstLoadGzipBytes)} budget.`,
		);
	}
	for (const file of firstLoadFiles) {
		const bad = FORBIDDEN_FIRST_LOAD_PREFIXES.find((prefix) => file.startsWith(prefix));
		if (bad !== undefined) {
			violations.push(`Deferred chunk "${file}" was pulled into the Sandboxes first load.`);
		}
	}

	return {
		entryChunks,
		entryGzipBytes,
		sandboxesFirstLoadChunks,
		sandboxesFirstLoadGzipBytes,
		violations,
	};
}

export function formatBudgetFailure(report: BundleReport): string {
	const top = report.sandboxesFirstLoadChunks
		.slice(0, 8)
		.map((chunk) => `  - ${chunk.file}: ${formatKb(chunk.gzipBytes)} gzip (${formatKb(chunk.rawBytes)} raw)`)
		.join("\n");
	return [
		"Console bundle budget check failed:",
		...report.violations.map((v) => `  * ${v}`),
		"",
		"Largest chunks in the Sandboxes first load:",
		top,
		"",
		"What to do:",
		"  1. Check for new static imports in apps/console/src/main.tsx, apps/console/src/compute/compute-app.tsx,",
		"     packages/ui/src/compute/compute-console.tsx, or packages/ui/src/compute/sandboxes/sandboxes-page.tsx.",
		"  2. Move secondary pages, dialogs, sample fixtures (@kantel/ui/compute/fixtures), sign-in (@kantel/ui/sign-in),",
		"     or highlight.js behind dynamic import() (see packages/ui/src/compute/page-chunks.ts).",
		"  3. If the growth is intentional and justified, update DEFAULT_BUDGETS in apps/console/scripts/bundle-budget.ts",
		"     and note why in the pull request.",
	].join("\n");
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const distDir = resolve(fileURLToPath(new URL("../dist", import.meta.url)));
	const report = checkBundleBudget(distDir);
	if (report.violations.length > 0) {
		console.error(formatBudgetFailure(report));
		process.exit(1);
	}
	console.log(
		`Console bundle budget OK: entry ${formatKb(report.entryGzipBytes)} / ${formatKb(DEFAULT_BUDGETS.entryJsGzipBytes)} gzip, ` +
			`Sandboxes first load ${formatKb(report.sandboxesFirstLoadGzipBytes)} / ${formatKb(DEFAULT_BUDGETS.sandboxesFirstLoadGzipBytes)} gzip.`,
	);
}
