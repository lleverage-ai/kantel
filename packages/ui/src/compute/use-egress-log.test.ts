import { describe, expect, it } from "vitest";
import type { EgressLogEntry } from "./compute-model.ts";
import { ALL_EGRESS, egressShown, sameEgressFilters } from "./egress/egress-filters.ts";
import { joinedLog } from "./use-egress-log.ts";

const entry = (id: string, at: number, over: Partial<EgressLogEntry> = {}): EgressLogEntry => ({
	id,
	at,
	method: "GET",
	host: "api.github.com",
	port: 443,
	path: "/user",
	decision: "allowed",
	swapped: [],
	inspected: true,
	bytesUp: 0,
	bytesDown: 0,
	sandboxId: "sbx_1",
	sandboxName: "one",
	...over,
});

describe("a log read in parts", () => {
	it("has each entry once, newest first, one that came late in its place", () => {
		const page = [entry("c", 30), entry("a", 10)];
		// What follows answers in no order, and may answer one again.
		const newer = [entry("late", 20), entry("d", 40), entry("c", 30)];
		expect(joinedLog(newer, page, [entry("a", 10), entry("z", 1)]).map(({ id }) => id)).toEqual([
			"d",
			"c",
			"late",
			"a",
			"z",
		]);
	});
});

describe("the log's filters", () => {
	it("leave what Kantel's API leaves for them", () => {
		const denied = entry("x", 1, { decision: "denied", host: "Example.com", port: 8443 });
		expect(egressShown(denied, ALL_EGRESS)).toBe(true);
		expect(egressShown(denied, { ...ALL_EGRESS, show: "swapped" })).toBe(false);
		expect(egressShown(denied, { show: "denied", sandbox: "sbx_1", search: " example.COM:8443/us " })).toBe(true);
		expect(egressShown(denied, { ...ALL_EGRESS, sandbox: "sbx_2" })).toBe(false);
		// The scheme's own port isn't written.
		expect(egressShown(entry("y", 1), { ...ALL_EGRESS, search: "443" })).toBe(false);
		expect(sameEgressFilters(ALL_EGRESS, { ...ALL_EGRESS, search: "  " })).toBe(true);
	});
});
