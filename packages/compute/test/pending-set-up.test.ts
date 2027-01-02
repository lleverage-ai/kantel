// What a sandbox's record says of its set-up still to do: whose each piece is, until when, and what a pass leaves of it.
import { describe, expect, it } from "vitest";
import { ANY_TIME, NEVER } from "../src/due.ts";
import {
	afterPass,
	CLONE_LEASE_MS,
	filesOf,
	isStillAt,
	leftForNextStart,
	type Outcome,
	SET_UP_LEASE_MS,
	takenUpDue,
	withAuthorised,
} from "../src/environments/pending-set-up.ts";
import type { FilesWork, PathsWork, ProvisionWork, ReposWork, StoredEnvironment } from "../src/store.ts";

const AT = 1_000_000;
const REPOS = [{ url: "https://github.com/acme/app" }];
const files: FilesWork = { id: "pw_files", kind: "files", environmentId: "env_a", lateAt: AT };
const paths: PathsWork = { id: "pw_paths", kind: "paths", paths: ["/a"], lateAt: AT };
const unclaimed: ReposWork = { id: "pw_repos", kind: "repos", environmentId: "env_a" };
const claimedBy = (by: string): ReposWork => ({
	...unclaimed,
	waits: { revision: 1, startedAt: AT, repos: REPOS, claim: { by, until: AT } },
});
const running = (pendingProvision: readonly ProvisionWork[], provisionFence = 3) => ({
	state: "running" as const,
	startedAt: AT,
	provisionFence,
	pendingProvision,
});
const pass = { fence: 3, by: "psu_ours", startedAt: AT };
const after = (sandbox: ReturnType<typeof running>, outcomes: Record<string, Outcome>, until?: number) =>
	afterPass(sandbox, pass, new Map(Object.entries(outcomes)), until).pendingProvision;

describe("what a set-up's pass leaves", () => {
	it("is nothing of what is done, whoever is at it by now", () => {
		const all = [files, paths, claimedBy("psu_other")];
		expect(after(running(all, 4), { pw_files: "done", pw_paths: "done", pw_repos: "done" })).toBeUndefined();
	});

	it("is the files it couldn't write, for the next start, under the piece's own ID", () => {
		expect(after(running([files]), { pw_files: { unwritten: ["/b"] } })).toEqual([
			{ ...files, kind: "paths", paths: ["/b"], leftIn: AT },
		]);
	});

	it("is a newer set-up's files as they are", () => {
		expect(after(running([files], 4), { pw_files: { unwritten: ["/b"] } })).toEqual([files]);
	});

	it.each([
		["its own claim on them", claimedBy("psu_ours")],
		["nobody's, which it wasn't allowed", unclaimed],
	])("is the repositories it didn't clone, %s, for the next start", (_whose, work) => {
		const left = after(running([work]), { pw_repos: "left" });
		expect(left).toEqual([{ ...unclaimed, waits: undefined, leftIn: AT }]);
	});

	it("is the repositories another has claimed since as they are", () => {
		const work = claimedBy("psu_other");
		expect(after(running([work]), { pw_repos: "left" })).toEqual([work]);
	});

	it("is what it hasn't come to, leased on while it goes on, and another's not", () => {
		const until = AT + CLONE_LEASE_MS;
		const ours = running([files, claimedBy("psu_ours")]);
		expect(after(ours, {})).toEqual(ours.pendingProvision);
		const repos = claimedBy("psu_ours");
		expect(after(ours, {}, until)).toEqual([
			{ ...files, lateAt: until },
			{ ...repos, waits: { ...repos.waits, claim: { by: "psu_ours", until } } },
		]);
		const others = running([files, claimedBy("psu_other"), unclaimed], 4);
		expect(after(others, {}, until)).toEqual(others.pendingProvision);
	});

	it("is a piece of a later version's kind, and one added meanwhile, as they are", () => {
		const later = { id: "pw_later", kind: "later" } as unknown as ProvisionWork;
		const added = { ...files, id: "pw_added" };
		expect(after(running([later, files, added]), { pw_files: "done" }, undefined)).toEqual([later, added]);
		expect(isStillAt(running([later]), "pw_later", pass)).toBe(false);
		expect(takenUpDue(running([later]))).toBe(NEVER);
	});
});

describe("whose a piece is", () => {
	const soon = AT + SET_UP_LEASE_MS;
	it.each([
		["files a start hasn't begun", { ...files, lateAt: undefined }, soon, false],
		["files leased past that", { ...files, lateAt: soon + 1 }, soon + 1, false],
		["files left in this run", { ...files, leftIn: AT }, NEVER, true],
		["files left in an earlier one", { ...files, leftIn: 1 }, soon, false],
		["clones another holds", claimedBy("psu_other"), AT, false],
		[
			"clones nobody has claimed",
			{ ...unclaimed, waits: { revision: 1, startedAt: AT, repos: REPOS } },
			ANY_TIME,
			false,
		],
		["clones nobody can say", unclaimed, NEVER, true],
		[
			"clones that waited in an earlier run",
			{ ...unclaimed, waits: { revision: 1, startedAt: 1, repos: REPOS } },
			NEVER,
			true,
		],
	] as const)("of %s", (_what, work, due, left) => {
		expect(takenUpDue(running([work]))).toBe(due);
		expect(leftForNextStart(running([work]), work, soon)).toBe(left);
		expect(leftForNextStart({ ...running([work]), state: "stopped" }, work, soon)).toBe(false);
	});

	it("is its caller's start's where it authorised the clones, for any gateway once the lease is over", () => {
		const other = { ...unclaimed, id: "pw_other", environmentId: "env_b" };
		const start = running([{ ...unclaimed, leftIn: 1 }, other]);
		const claimed = withAuthorised(start, [{ id: "env_a", repos: REPOS }], { by: "psu_ours", at: AT });
		expect(claimed.pendingProvision?.[1]).toBe(other);
		const taken = { ...start, ...claimed };
		expect(isStillAt(taken, "pw_repos", pass)).toBe(true);
		expect(takenUpDue(taken, 0)).toBe(AT + CLONE_LEASE_MS);
	});
});

describe("the files a pass writes", () => {
	const environment = (id: string, ...written: string[]) =>
		({ id, files: written.map((path) => ({ path })) }) as unknown as StoredEnvironment;
	it("are each written once, by the last piece that names them", () => {
		const [a, b] = [environment("env_a", "/a", "/shared"), environment("env_b", "/b", "/shared")];
		const winners = new Map(
			[a, b].flatMap((each) => each.files.map((item) => [item.path, { environment: each, item }] as const)),
		);
		const work: ProvisionWork[] = [
			files,
			{ ...files, id: "pw_b", environmentId: "env_b" },
			{ ...paths, paths: ["/shared", "/a", "/nobody's"] },
		];
		const named = [...filesOf(work, { files: winners })].map(([id, each]) => [id, each.map(({ item }) => item.path)]);
		expect(named).toEqual([
			["pw_files", []],
			["pw_b", ["/b"]],
			["pw_paths", ["/a", "/shared"]],
		]);
	});
});
