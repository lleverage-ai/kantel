// What someone's leaving an organisation means for each of their keys and sandboxes there, one row each.
import { describe, expect, it } from "vitest";
import {
	endedKeys,
	leaversSandbox,
	movedOn,
	PERSON_LEFT,
	stillOwes,
	stopOwed,
	stopToBegin,
} from "../src/accounts/departure-outcomes.ts";
import type { StoredApiKey, StoredMember, StoredSandbox } from "../src/store.ts";

type Fields = Partial<StoredSandbox>;
const sandbox = (fields: Fields = {}) =>
	({
		id: "sbx_1",
		state: "running",
		visibility: "private",
		hostId: "host_1",
		lifecycle: 4,
		...fields,
	}) as StoredSandbox;
const moving = { operationId: "mov_1", at: 1, heartbeatAt: 1, phase: "copying", from: "running", before: {} } as const;
const upgrading = { operationId: "upg_1", at: 1, heartbeatAt: 1, from: "running", before: { runs: [] } } as const;
const deleteOwed = { at: 1, previousState: "running" } as const;

describe("a leaver's sandbox", () => {
	it.each<[string, Fields, ReturnType<typeof leaversSandbox>]>([
		["running", {}, "a stop"],
		["the organisation's", { visibility: "organisation" }, "nothing"],
		["stopped", { state: "stopped" }, "nothing"],
		["paused", { state: "paused" }, "nothing"],
		["being stopped by someone else", { state: "stopping" }, "a stop"],
		["starting", { state: "starting" }, "a later look"],
		["being deleted", { state: "deleting", deleteOwed }, "a later look"],
		["moving as it runs", { moving }, "a stop"],
		["moving, stopped for it", { state: "starting", moving }, "a stop"],
		["in error", { state: "error" }, "a stop"],
		["in error, its delete owed", { state: "error", deleteOwed }, "nothing"],
		["in error, never placed", { state: "error", hostId: undefined }, "nothing"],
		["in error, its move unsettled", { state: "error", moving }, "a later look"],
		["in error, its upgrade unsettled", { state: "error", upgrading }, "a later look"],
	])("that is %s needs %o: %s", (_name, fields, needs) => {
		expect(leaversSandbox(sandbox(fields))).toBe(needs);
	});

	it.each<[string, Fields, boolean]>([
		["is as it was", { name: "renamed" }, false],
		["was restarted", { lifecycle: 6 }, true],
		["changed state", { state: "stopping" }, true],
		["became the organisation's", { visibility: "organisation" }, true],
		["began to move", { moving }, true],
	])("that %s since it was read has moved on, or not", (_name, fields, moved) => {
		expect(movedOn(sandbox(), sandbox(fields))).toBe(moved);
	});

	it("has moved on once its move is over, or another has begun", () => {
		expect(movedOn(sandbox({ moving }), sandbox())).toBe(true);
		expect(movedOn(sandbox({ moving }), sandbox({ moving: { ...moving, operationId: "mov_2" } }))).toBe(true);
		expect(movedOn(sandbox({ moving }), sandbox({ moving: { ...moving, phase: "stopping" } }))).toBe(false);
	});
});

describe("the stop a leaver's sandbox owes", () => {
	it.each<[string, Fields, Fields | undefined, begins: boolean]>([
		["running", {}, { stopFor: PERSON_LEFT }, true],
		["in error", { state: "error" }, { stopFor: PERSON_LEFT }, true],
		["owing one already", { stopFor: "auto-stop" }, undefined, false],
		["being stopped", { state: "stopping", stopClaimedAt: 3 }, { stopFor: PERSON_LEFT, stopClaimedAt: 3 }, false],
		["being stopped, unclaimed", { state: "stopping" }, { stopFor: PERSON_LEFT, stopClaimedAt: 9 }, false],
		["moving", { moving }, { moving: { ...moving, stopAfter: PERSON_LEFT } }, false],
		["moving, its stop owed", { moving: { ...moving, stopAfter: "auto-stop" } }, undefined, false],
	])("is written down of one %s", (_name, fields, changes, begins) => {
		const latest = sandbox(fields);
		const due = stopOwed(latest, 9);
		expect(due).toEqual(changes === undefined ? undefined : { ...latest, ...changes });
		if (due !== undefined) expect(stopToBegin(due)).toBe(begins);
	});

	it.each<[string, Fields, boolean]>([
		["is as it was", {}, true],
		["was started again", { lifecycle: 6 }, false],
		["was stopped", { stopFor: undefined }, false],
		["is to stop for something else", { stopFor: "auto-stop" }, false],
	])("is still owed, or not, by one that %s since", (_name, fields, owes) => {
		const due = sandbox({ stopFor: PERSON_LEFT });
		expect(stillOwes(due, { ...due, ...fields })).toBe(owes);
	});
});

it("ends the live keys of a membership that is over, and none of the one they have now", () => {
	const member = { id: "acc_1:usr_1", joinId: "mbr_2", joinedAt: 10 } as StoredMember;
	const key = (id: string, fields: Partial<StoredApiKey>) => ({ id, createdAt: 12, ...fields }) as StoredApiKey;
	const keys = [
		key("earlier", { membership: "mbr_1" }),
		key("now", { membership: "mbr_2" }),
		key("unbound, earlier", { createdAt: 9 }),
		key("unbound, now", {}),
		key("revoked", { membership: "mbr_1", revokedAt: 11 }),
	];
	const ended = (now: StoredMember | undefined) => endedKeys(keys, now).map(({ id }) => id);
	expect(ended(member)).toEqual(["earlier", "unbound, earlier"]);
	expect(ended(undefined)).toEqual(["earlier", "now", "unbound, earlier", "unbound, now"]);
});
