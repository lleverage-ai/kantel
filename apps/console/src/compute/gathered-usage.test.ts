import type { UsageSeries } from "@kantel/ui";
import { expect, it } from "vitest";
import { gatheredUsage, type UsageReadMany } from "./gathered-usage.ts";

it("reads what is asked for together in one call for each account", async () => {
	const calls: Parameters<UsageReadMany>[0][] = [];
	const series = (id: string) => ({ id }) as unknown as UsageSeries;
	const read = gatheredUsage(
		async (query) => {
			calls.push(query);
			// Kantel leaves out what isn't in the account asked of.
			const theirs = Object.keys(query.since).filter((id) => id.startsWith(query.account ?? ""));
			return new Map(theirs.map((id) => [id, series(id)]));
		},
		async () => Promise.reject(new Error("one at a time")),
	);
	const asked = [read("a_1", 5, "a"), read("b_1", 6, "b"), read("a_2", 7, "a"), read("a_1", 3, "a")];
	expect(await Promise.all(asked)).toEqual(["a_1", "b_1", "a_2", "a_1"].map(series));
	expect(calls).toEqual([
		{ account: "a", since: { a_1: 3, a_2: 7 } },
		{ account: "b", since: { b_1: 6 } },
	]);
});
