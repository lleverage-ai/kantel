import { describe, expect, it } from "vitest";
import { LIST_PARAMS, listAddress } from "./compute-paths.ts";
import { egressFiltersOf, setEgressFilters } from "./egress/egress-filters.ts";
import { filtersOf, labelValue, NO_FILTERS, type SandboxFilters, setFilters } from "./sandboxes/sandbox-filters.ts";

const address = (filters: SandboxFilters, search = "") =>
	listAddress("/sandboxes", search, "org_a", (params) => setFilters(params, filters));

describe("a list's filters in the address", () => {
	it("come back as they were, with the account they were chosen in", () => {
		const filters: SandboxFilters = {
			search: "api & co",
			state: "running",
			snapshot: "older",
			type: "microvm",
			creator: "u_ada",
			pool: "pool_ci",
			host: "hst_1",
			label: labelValue("a=b", "c&d"),
		};
		const url = new URL(address(filters, "?hosting=hosted"), "https://kantel.test");
		expect(filtersOf(url.search)).toEqual(filters);
		expect(url.searchParams.get("account")).toBe("org_a");
		expect(url.searchParams.get("hosting")).toBe("hosted");
		// Whatever they add, an app going to another page knows to drop.
		for (const name of LIST_PARAMS) url.searchParams.delete(name);
		expect(url.search).toBe("?hosting=hosted");
	});

	it("leave nothing in it once cleared", () => {
		expect(address(NO_FILTERS, new URL(address({ ...NO_FILTERS, state: "error" }), "https://k.test").search)).toBe(
			"/sandboxes",
		);
	});

	it("are any where the address names one there isn't", () => {
		expect(filtersOf("?state=bogus&type=&saved=1&pool=")).toEqual(NO_FILTERS);
	});

	it("hold the egress log's too, beside its tab", () => {
		const filters = { show: "denied", sandbox: "sbx_1", search: "github.com" } as const;
		const made = listAddress("/egress", "?tab=log", "org_a", (params) => setEgressFilters(params, filters));
		const { search } = new URL(made, "https://kantel.test");
		expect(egressFiltersOf(search)).toEqual(filters);
		expect(new URLSearchParams(search).get("tab")).toBe("log");
		expect(egressFiltersOf("?show=bogus")).toEqual({ show: "all", sandbox: "", search: "" });
	});
});
