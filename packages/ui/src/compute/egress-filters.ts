// The egress log's filters, and their place in the address.

export type EgressLogFilter = "all" | "denied" | "swapped";

export const EGRESS_LOG_FILTERS: readonly { value: EgressLogFilter; label: string }[] = [
	{ value: "all", label: "All" },
	{ value: "denied", label: "Denied" },
	{ value: "swapped", label: "Swapped" },
];

export const ALL_SANDBOXES = "";

/** What the log is narrowed to: a kind of request, one sandbox's (by ID; empty, all) and a search. */
export interface EgressLogFilters {
	readonly show: EgressLogFilter;
	readonly sandbox: string;
	readonly search: string;
}

/** Each one's name in the address. */
export const EGRESS_LOG_PARAMS: readonly string[] = ["show", "sandbox", "q"];

/** The log's filters an address's query names. */
export function egressFiltersOf(search: string): EgressLogFilters {
	const params = new URLSearchParams(search);
	return {
		show: EGRESS_LOG_FILTERS.find((option) => option.value === params.get("show"))?.value ?? "all",
		sandbox: params.get("sandbox") ?? ALL_SANDBOXES,
		search: params.get("q") ?? "",
	};
}

/** `params` with the log's filters in it, only those that narrow it. */
export function setEgressFilters(params: URLSearchParams, { show, sandbox, search }: EgressLogFilters): void {
	for (const [name, value] of [
		["show", show === "all" ? "" : show],
		["sandbox", sandbox],
		["q", search],
	] as const) {
		if (value === "") params.delete(name);
		else params.set(name, value);
	}
}
