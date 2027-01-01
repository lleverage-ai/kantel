// How a deletion goes from pass to pass, one row each: who may make a pass and when, what one that ended or failed
// leaves, and what is kept of a person.
import { describe, expect, it } from "vitest";
import {
	DELETION_LEASE_MS,
	deletionsDueAt,
	firstPassDone,
	leaseToRenew,
	passFailed,
	passTaken,
	personalAccountsOf,
	personGone,
	retiredUser,
	waitsForHosts,
} from "../src/accounts/account-deletion-outcomes.ts";
import { personalAccountIdOf } from "../src/auth.ts";
import { NEVER } from "../src/due.ts";
import type { StoredDeletion } from "../src/store.ts";

const MINUTE = 60_000;
const AT = 1_000 * MINUTE;
const deletion = (fields: Partial<StoredDeletion> = {}): StoredDeletion => ({
	id: "usr_ann",
	stage: "running",
	personalAccountId: "acc_ann",
	name: "Ann",
	email: "ann@example.com",
	startedAt: 5,
	dueAt: AT,
	attempts: 0,
	...fields,
});
const lease = (until: number) => ({ token: "theirs", until });

describe("a pass", () => {
	it.each([
		["due", {}, true],
		["not due yet", { dueAt: AT + 1 }, false],
		["another gateway's", { lease: lease(AT + 1) }, false],
		["left by a gateway whose lease ran out", { lease: lease(AT) }, true],
		["of a deletion that is done", { stage: "done" }, false],
	] as const)("%s is taken: %o, %s", (_name, fields, taken) => {
		const current = deletion(fields);
		const mine = { ...current, lease: { token: "mine", until: AT + DELETION_LEASE_MS } };
		expect(passTaken(current, "mine", AT)).toEqual(taken ? mine : undefined);
	});

	it("renews its lease once half of it has gone", () => {
		const until = AT + DELETION_LEASE_MS;
		expect(leaseToRenew(until, AT + DELETION_LEASE_MS / 2 - 1)).toBe(false);
		expect(leaseToRenew(until, AT + DELETION_LEASE_MS / 2)).toBe(true);
	});

	it.each([
		[1, 30_000],
		[2, MINUTE],
		[5, 8 * MINUTE],
		[6, 15 * MINUTE],
		[500, 15 * MINUTE],
	])("that failed, the %ith in a row, is made again in %i ms, and lets its lease go", (attempts, after) => {
		const current = deletion({ clearedAt: 7, attempts: attempts - 1, lease: lease(AT) });
		expect(passFailed(current, attempts, new Error("the store is away"), AT)).toEqual({
			...deletion({ clearedAt: 7 }),
			attempts,
			lastError: "the store is away",
			dueAt: AT + after,
		});
	});

	it("that cleared everything leaves the last due once writes under way have landed", () => {
		const current = deletion({ attempts: 3, lastError: "the store is away", lease: lease(AT) });
		const left = firstPassDone(current, AT);
		expect(left).toEqual(deletion({ clearedAt: AT, dueAt: AT + 10 * MINUTE }));
		expect(left).not.toHaveProperty("lastError");
		expect(left).not.toHaveProperty("lease");
	});
});

describe("when the next pass can be taken", () => {
	it.each([
		["nothing to carry on", [], [], NEVER],
		["one that is due", [{ dueAt: 9 }], [], 9],
		["one being made, as its lease runs out", [{ dueAt: 9, lease: lease(20) }], [], 20],
		["one whose lease ran out before it is due", [{ dueAt: 9, lease: lease(4) }], [], 9],
		["the soonest of several", [{ dueAt: 9 }, { dueAt: 7 }], [{ dueAt: 8 }], 7],
		["a departure, the soonest", [{ dueAt: 9 }], [{ dueAt: 8 }], 8],
	] as const)("is, with %s", (_name, deletions, departures, at) => {
		expect(deletionsDueAt(deletions, departures)).toBe(at);
	});
});

it("waits a day for an account's own hosts, and no longer", () => {
	const day = 24 * 60 * MINUTE;
	expect(waitsForHosts(AT, AT + day - 1)).toBe(true);
	expect(waitsForHosts(AT, AT + day)).toBe(false);
});

describe("what is kept of a person", () => {
	it("is their user ID alone, once their deletion is done", () => {
		const current = deletion({ clearedAt: 7, attempts: 2, lastError: "away", lease: lease(AT) });
		expect(personGone(current, AT)).toStrictEqual({
			id: "usr_ann",
			stage: "done",
			personalAccountId: "acc_ann",
			name: "",
			startedAt: 5,
			clearedAt: AT,
			dueAt: Number.MAX_SAFE_INTEGER,
			attempts: 0,
		});
	});

	it("is the same of their record as they are retired, whether or not there is one", () => {
		const kept = { id: "usr_ann", name: "", superAdmin: false, retiredAt: AT };
		const user = { id: "usr_ann", name: "Ann", email: "ann@example.com", superAdmin: true, provisioned: true } as const;
		expect(retiredUser(deletion(), { ...user, personalAccountId: "acc_other", createdAt: 2 }, AT)).toStrictEqual({
			...kept,
			personalAccountId: "acc_other",
			createdAt: 2,
		});
		expect(retiredUser(deletion(), undefined, AT)).toStrictEqual({
			...kept,
			personalAccountId: "acc_ann",
			createdAt: 5,
		});
	});
});

it("counts as a person's own each personal account they are named in, or that has gone, and no organisation", () => {
	const named = [
		{ accountId: "acc_stray", account: { kind: "personal" } },
		{ accountId: "acc_gone", account: undefined },
		{ accountId: "acc_org", account: { kind: "organisation" } },
	] as const;
	const always = ["acc_ann", personalAccountIdOf("usr_ann")];
	expect([...personalAccountsOf(deletion(), [])]).toEqual(always);
	expect([...personalAccountsOf(deletion(), named)]).toEqual([...always, "acc_stray", "acc_gone"]);
});
