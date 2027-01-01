/**
 * Every sandbox the tests' stores are given, in memory or in SQL, checked against the rules of what a record may say
 * (`src/store/sandbox-rules.ts`). A setup file (`setupFiles` in the vitest configs), so every suite is checked, and no
 * test asks for it: a write that breaks a rule its record kept fails the test it was made in.
 *
 * A `put` isn't checked: nothing in the service puts a sandbox, so it is a test storing one as it likes. One that stores
 * what this version never writes (an older gateway's record, say) changes it with `forged`.
 */
import { afterAll, afterEach, vi } from "vitest";
import { brokenRules, WORK_FIELDS } from "../src/store/sandbox-rules.ts";
import type { StoredSandbox } from "../src/store/sandboxes.ts";
import type { ComputeStore } from "../src/store.ts";

/** What was wrong with each write since the last test. */
const wrong: string[] = [];

function check(written: StoredSandbox, was?: StoredSandbox): void {
	const before = was === undefined ? [] : brokenRules(was);
	const broken = brokenRules(written).filter((rule) => !before.includes(rule));
	if (broken.length === 0) return;
	const marks = Object.fromEntries(WORK_FIELDS.map((field) => [field, written[field]]));
	const at = (new Error().stack ?? "").split("\n").filter((line) => /\/(src|test)\//.test(line));
	wrong.push(
		[
			`A sandbox was stored as its rules say none is (src/store/sandbox-rules.ts):`,
			...broken.map(({ rule, why }) => `- ${rule}. ${why}.`),
			`From ${was?.state ?? "nothing"} to ${written.state}, with ${JSON.stringify(marks)}`,
			...at,
		].join("\n"),
	);
}

type Change = (current: StoredSandbox) => StoredSandbox | undefined;

/** Makes a write of `change`, and checks what it wrote against the record it was made on. */
async function checking<T extends StoredSandbox | "full" | "late" | undefined>(
	change: Change,
	write: (change: Change) => Promise<T>,
): Promise<T> {
	let was: StoredSandbox | undefined;
	const written = await write((current) => {
		was = structuredClone(current);
		return change(current);
	});
	if (written !== undefined && written !== "full" && written !== "late") check(written as StoredSandbox, was);
	return written;
}

const checked = (store: ComputeStore): ComputeStore => ({
	...store,
	sandboxes: {
		...store.sandboxes,
		update: (id, change, ...rest) => checking(change, (made) => store.sandboxes.update(id, made, ...rest)),
	},
	async insertSandboxesWithinLimit(sandboxes, ...rest) {
		const inserted = await store.insertSandboxesWithinLimit(sandboxes, ...rest);
		if (inserted) for (const sandbox of sandboxes) check(sandbox);
		return inserted;
	},
	updateSandboxWithinLimit: (id, change, limit) =>
		checking(change, (made) => store.updateSandboxWithinLimit(id, made, limit)),
	putSnapshotOf: (snapshot, change, ...rest) =>
		checking(change, (made) => store.putSnapshotOf(snapshot, made, ...rest)),
	nameSnapshot: (sandboxId, snapshotId, change) =>
		checking(change, (made) => store.nameSnapshot(sandboxId, snapshotId, made)),
});

vi.mock("../src/store.ts", async (original) => {
	const real = await original<typeof import("../src/store.ts")>();
	return { ...real, createMemoryStore: () => checked(real.createMemoryStore()) };
});
vi.mock("../src/sql-store.ts", async (original) => {
	const real = await original<typeof import("../src/sql-store.ts")>();
	return {
		...real,
		createSqlComputeStore: (...args: Parameters<typeof real.createSqlComputeStore>) =>
			checked(real.createSqlComputeStore(...args)),
	};
});

const failOnWrong = () => {
	const found = wrong.splice(0);
	if (found.length > 0) throw new Error(found.join("\n\n"));
};
afterEach(failOnWrong);
// What was still being written as the last test ended.
afterAll(failOnWrong);
