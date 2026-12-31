#!/usr/bin/env node
/**
 * Runs the tests a pull request can break (affected.ts picks them), for ci.yml's Tests job:
 *
 *   node tools/ci/test-affected.ts            what changed since HEAD's first parent, the base of a PR's merge commit
 *   node tools/ci/test-affected.ts --base origin/main
 *                                             on a branch: what changed since it left main, uncommitted work included
 *   node tools/ci/test-affected.ts --list     only say which tests those are
 *
 * The root suite and the suites of apps and packages with a config of their own run side by side, sharing
 * VITEST_MAX_WORKERS (4 unless set). Without a base to compare with, everything runs.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { everything, type Plan, planTests, readUnits, type Unit } from "./affected.ts";

const root = resolve(import.meta.dirname, "../..");
const { values } = parseArgs({ options: { base: { type: "string" }, list: { type: "boolean", default: false } } });

const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });

function changedFiles(): string[] | undefined {
	try {
		const from = values.base === undefined ? "HEAD^1" : git("merge-base", values.base, "HEAD").trim();
		// Both names of a file that moved: --no-renames lists it as one removed and one added.
		const changed = git(
			"diff",
			"--name-only",
			"--no-renames",
			"-z",
			from,
			...(values.base === undefined ? ["HEAD"] : []),
		);
		const added = values.base === undefined ? "" : git("ls-files", "--others", "--exclude-standard", "-z");
		return `${changed}${added}`.split("\0").filter((path) => path !== "");
	} catch (error) {
		console.error(`Can't tell what changed (${(error as Error).message.split("\n")[0]}).`);
		return undefined;
	}
}

function describePlan(plan: Plan, changed: number): string {
	const files = changed === 1 ? "1 changed file" : `${changed} changed files`;
	if (plan.units.size === 0) return `No test depends on the ${files}.`;
	if (plan.everything !== undefined) return `Every test: ${plan.everything}.`;
	return [
		`The tests of ${plan.units.size === 1 ? "1 package" : `${plan.units.size} packages`}, for ${files}:`,
		"",
		...[...plan.units].map(([dir, why]) => `- \`${dir}\`: ${why}`),
	].join("\n");
}

/** One vitest run; its output comes in one piece at the end when `buffered`, so two runs' lines don't mix. */
function vitest(name: string, cwd: string, args: string[], workers: number, buffered: boolean): Promise<boolean> {
	const started = Date.now();
	return new Promise((done) => {
		const child = spawn("pnpm", ["exec", "vitest", "run", ...args], {
			cwd,
			env: { ...process.env, VITEST_MAX_WORKERS: String(workers) },
			stdio: ["ignore", buffered ? "pipe" : "inherit", buffered ? "pipe" : "inherit"],
		});
		const output: Buffer[] = [];
		for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk: Buffer) => output.push(chunk));
		const finish = (ok: boolean): void => {
			if (buffered) process.stdout.write(`\n${Buffer.concat(output).toString("utf8")}`);
			console.log(`${name}: ${ok ? "passed" : "FAILED"} in ${Math.round((Date.now() - started) / 1000)} s`);
			done(ok);
		};
		child.on("error", (error) => {
			output.push(Buffer.from(`${error.message}\n`));
			finish(false);
		});
		child.on("close", (code) => finish(code === 0));
	});
}

async function runTests(units: readonly Unit[]): Promise<boolean> {
	const workers = Math.max(1, Number(process.env.VITEST_MAX_WORKERS ?? 4));
	const own = units.filter((unit) => unit.ownSuite);
	const shared = units.filter((unit) => !unit.ownSuite);
	const both = own.length > 0 && shared.length > 0 && workers > 1;
	// A third for the apps, one suite after another, and the rest for the root suite: they then end at about the same time.
	const ownWorkers = both ? Math.max(1, Math.floor(workers / 3)) : workers;
	const ownSuites = async (): Promise<boolean> => {
		let ok = true;
		for (const unit of own) ok = (await vitest(unit.dir, join(root, unit.dir), [], ownWorkers, both)) && ok;
		return ok;
	};
	const rootSuite = async (): Promise<boolean> =>
		shared.length === 0 ||
		vitest(
			"root suite",
			root,
			// A folder can have no tests of its own (tools/release).
			["--passWithNoTests", ...shared.map((unit) => `${unit.dir}/`)],
			both ? workers - ownWorkers : workers,
			false,
		);
	if (both) return (await Promise.all([rootSuite(), ownSuites()])).every((ok) => ok);
	return (await rootSuite()) && (await ownSuites());
}

const changed = changedFiles();
const units = readUnits(root, changed);
const plan = changed === undefined ? everything("a change that can't be listed", units) : planTests(changed, units);
const summary = describePlan(plan, changed?.length ?? 0);
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Tests\n\n${summary}\n`);
// For the job's later steps: the self-hosted gateway's tests run on Bun as well.
if (process.env.GITHUB_OUTPUT) {
	appendFileSync(process.env.GITHUB_OUTPUT, `selfhosted=${plan.units.has("apps/selfhosted")}\n`);
}
if (!values.list) {
	const ok = await runTests(units.filter((unit) => plan.units.has(unit.dir)));
	process.exitCode = ok ? 0 : 1;
}
