// Each rule of what a stored sandbox's marks of lifecycle work may say together: a record that breaks it, and no other,
// beside the one a step writes instead.
import { describe, expect, it } from "vitest";
import { brokenRules, SANDBOX_RULES } from "../src/store/sandbox-rules.ts";
import type { StoredSandbox } from "../src/store.ts";

type Fields = Partial<StoredSandbox>;

const booting = { heartbeatAt: 1 };
const recreating = {
	hostId: "host_1",
	eventId: "evt_1",
	previousState: "running",
	snapshotId: "snap_1",
	heartbeatAt: 1,
} as const;
const losing = { hostId: "host_1", eventId: "evt_1", previousState: "running", at: 1 } as const;
const lostEvent = { eventId: "evt_1", previousState: "running" } as const;
const move = { operationId: "mov_1", at: 1, heartbeatAt: 1, before: {} };
const copying = { ...move, phase: "copying", from: "running" } as const;
const stopping = { ...move, phase: "stopping", from: "running" } as const;
const upgrade = { operationId: "upg_1", at: 1, heartbeatAt: 1, before: { runs: [] } };
const upgrading = { ...upgrade, from: "running" } as const;
const deleteOwed = { at: 1, previousState: "running" } as const;
const stopFor = "unenforced";

/** By rule: a record that breaks it, then one like it that breaks none. */
const CASES: { readonly [rule: string]: readonly [broken: Fields, kept: Fields] } = {
	"starting has its work": [{ state: "starting" }, { state: "starting", booting }],
	"stopping has its claim": [{ state: "stopping" }, { state: "stopping", stopClaimedAt: 1, stopAsked: {} }],
	"deleting has what it owes": [{ state: "deleting" }, { state: "deleting", deleteOwed }],
	"moving is no stored state": [{ state: "moving" }, { state: "starting", moving: stopping }],
	"booting only while starting": [
		{ state: "running", booting },
		{ state: "starting", booting, recreating },
	],
	"memoryDropping only while starting": [
		{ state: "error", memoryDropping: "started afresh" },
		{ state: "starting", booting, memoryDropping: "started afresh" },
	],
	"moving only while starting or running or error": [
		{ state: "stopped", moving: copying },
		{ state: "error", moving: copying },
	],
	"upgrading only while starting or error or deleting or deleted": [
		{ state: "running", upgrading },
		{ state: "deleting", upgrading, deleteOwed },
	],
	"deleteOwed only while deleting or error": [
		{ state: "running", deleteOwed },
		{ state: "error", deleteOwed },
	],
	"strandedOn only while starting or running": [
		{ state: "stopped", strandedOn: ["host_1"] },
		{ state: "running", moving: copying, strandedOn: ["host_1"] },
	],
	"errorCause only while error or stopping": [
		{ state: "running", errorCause: "gone_from_host" },
		{ state: "stopping", stopClaimedAt: 1, errorCause: "host_revoked" },
	],
	"recreating never while lost": [
		{ state: "lost", recreating },
		{ state: "running", recreating },
	],
	"losing never while lost or deleting or deleted": [
		{ state: "deleting", losing, deleteOwed },
		{ state: "error", losing, deleteOwed },
	],
	"createdOwed never while stopped or paused or error or deleted": [
		{ state: "error", createdOwed: true },
		{ state: "deleting", createdOwed: true, deleteOwed },
	],
	"lostEvent only while lost, or owed its delete as lost": [
		{ state: "error", lostEvent, deleteOwed },
		{ state: "error", lostEvent, deleteOwed: { ...deleteOwed, previousState: "lost" } },
	],
	"stopAsked only while stopping, or running again to be stopped": [
		{ state: "starting", booting, stopAsked: { keepMemory: true } },
		{ state: "starting", upgrading, stopAsked: { keepMemory: true } },
	],
	"one of booting, moving, upgrading at most": [
		{ state: "starting", booting, upgrading },
		{ state: "starting", upgrading },
	],
	"one of losing, lostEvent at most": [
		{ state: "error", losing, lostEvent, deleteOwed: { ...deleteOwed, previousState: "lost" } },
		{ state: "starting", booting, losing },
	],
	"one of recreating, lostEvent at most": [
		{ state: "error", recreating, lostEvent, deleteOwed: { ...deleteOwed, previousState: "lost" } },
		{ state: "starting", recreating, losing },
	],
	"one of moving, deleteOwed at most": [
		{ state: "error", moving: copying, deleteOwed },
		{ state: "error", moving: copying },
	],
	"a stop owed while starting has its time": [
		{ state: "starting", booting, stopFor },
		{ state: "starting", booting, stopFor, stopsAt: 1 },
	],
	"a move keeps its stop, once it has stopped it": [
		{ state: "starting", moving: stopping, stopFor, stopsAt: 1 },
		{ state: "starting", moving: { ...stopping, stopAfter: stopFor } },
	],
	"what a stopped isolate was stopped for isn't its upgrade's": [
		{ state: "starting", upgrading: { ...upgrade, from: "stopped" }, stopFor },
		{ state: "starting", upgrading, stopFor },
	],
	"a move runs only until it stops what it moves": [
		{ state: "running", moving: { ...copying, phase: "starting" } },
		{ state: "running", moving: copying, stopFor },
	],
	"a running sandbox's move copies only as it runs": [
		{ state: "starting", moving: copying },
		{ state: "starting", moving: { ...copying, from: "paused" } },
	],
};

const broken = (fields: Fields) => brokenRules({ id: "sbx_1", ...fields } as StoredSandbox).map(({ rule }) => rule);

describe("a stored sandbox's rules", () => {
	it("each have a case here", () => {
		expect(Object.keys(CASES).toSorted()).toEqual(SANDBOX_RULES.map(({ rule }) => rule).toSorted());
	});

	it.each(Object.entries(CASES))("%s", (rule, [breaks, keeps]) => {
		expect(broken(breaks)).toEqual([rule]);
		expect(broken(keeps)).toEqual([]);
	});

	it("leave a sandbox with nothing under way alone, its last stop's claim and reason on it", () => {
		for (const state of ["stopped", "paused", "error", "lost", "deleted"] as const) {
			expect(broken({ state, stopClaimedAt: 1, stopFor })).toEqual([]);
		}
	});
});
