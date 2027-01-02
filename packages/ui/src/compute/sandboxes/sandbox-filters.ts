// What the Sandboxes list shows: a search over each sandbox's name, address and ID, and a filter each for its state,
// its latest snapshot, its type, who made it, its pool, its host and its labels, the dropdowns over the table (after
// boat.dev's, Tom, 5 Nov 2026).

import { DAY } from "../../primitives/format.ts";
import type { Sandbox, SandboxKind, SandboxState } from "../compute-model.ts";

export type StateFilter = "all" | "running" | "stopped" | "error" | "lost";
export type SnapshotFilter = "all" | "day" | "older" | "none";
export type TypeFilter = "all" | SandboxKind;
/** `all`, or the ID of the person or API key that made it. */
export type CreatorFilter = string;
/** `all`, or a pool's ID. */
export type PoolFilter = string;
/** `all`, or a host's ID. */
export type HostFilter = string;
/** `all`, or one label as `labelValue` encodes it: its key and value, which `key=value` can't tell apart. */
export type LabelFilter = string;

export interface SandboxFilters {
	readonly state: StateFilter;
	readonly snapshot: SnapshotFilter;
	readonly type: TypeFilter;
	/** Who made it; absent is anyone, as `all` is. */
	readonly creator?: CreatorFilter;
	/** The pool it was placed in; absent is any, as `all` is. */
	readonly pool?: PoolFilter;
	/** The host it runs on (or last ran on); absent is any, as `all` is. */
	readonly host?: HostFilter;
	/** A label it has, as `labelValue` encodes it; absent is any, as `all` is. */
	readonly label?: LabelFilter;
	readonly search: string;
}

export const NO_FILTERS: SandboxFilters = {
	state: "all",
	snapshot: "all",
	type: "all",
	creator: "all",
	pool: "all",
	host: "all",
	label: "all",
	search: "",
};

/** The filters that may be absent, which is "any". */
type OptionalFilter = "creator" | "pool" | "host" | "label";

/** Whether an optional filter lets every sandbox through. */
export const anyOf = (filters: SandboxFilters, key: OptionalFilter): boolean =>
	filters[key] === undefined || filters[key] === "all";

/** A label as the Label filter's menu says it, as the API's `label.key=value` does. */
export const labelText = (key: string, value: string): string => `${key}=${value}`;

/**
 * A label as the Label filter keeps it: its key and value as JSON, since `key=value` alone can't tell `a=b` with `c`
 * from `a` with `b=c`, and keys and values may hold any character.
 */
export const labelValue = (key: string, value: string): LabelFilter => JSON.stringify([key, value]);

/** The menu's text for a label `labelValue` made; anything else as given. */
function labelValueText(label: LabelFilter): string {
	try {
		const pair: unknown = JSON.parse(label);
		if (Array.isArray(pair) && pair.length === 2) {
			const [key, value]: unknown[] = pair;
			if (typeof key === "string" && typeof value === "string") return labelText(key, value);
		}
	} catch {
		// Not one `labelValue` made: shown as it is.
	}
	return label;
}

const encoded = new WeakMap<object, readonly LabelFilter[]>();

/** A sandbox's labels, as `labelValue` encodes each: once, however often the list is filtered and counted. */
function labelsOf({ labels }: Pick<Sandbox, "labels">): readonly LabelFilter[] {
	if (labels === undefined) return [];
	const known = encoded.get(labels) ?? Object.entries(labels).map(([key, value]) => labelValue(key, value));
	encoded.set(labels, known);
	return known;
}

/** One collator for every comparison: there may be a label for every sandbox, and `localeCompare` makes its own. */
const byText = new Intl.Collator();

/** Each filter's options, the first being "any". The label is the menu's row; `short`, the trigger's once chosen. */
export const STATE_FILTERS: readonly { value: StateFilter; label: string }[] = [
	{ value: "all", label: "Any state" },
	{ value: "running", label: "Running" },
	{ value: "stopped", label: "Stopped" },
	{ value: "error", label: "Error" },
	{ value: "lost", label: "Lost" },
];

export const SNAPSHOT_FILTERS: readonly { value: SnapshotFilter; label: string; short: string }[] = [
	{ value: "all", label: "Any snapshot", short: "Any" },
	{ value: "day", label: "Saved in the last day", short: "Last day" },
	{ value: "older", label: "Older than a day", short: "Older" },
	{ value: "none", label: "No snapshot yet", short: "None" },
];

export const TYPE_FILTERS: readonly { value: TypeFilter; label: string }[] = [
	{ value: "all", label: "Any type" },
	{ value: "microvm", label: "MicroVM" },
	{ value: "isolate", label: "Isolate" },
];

/** Which state filter a state counts under: starting and stopping are running's, paused is stopped's. */
export const stateBucket = (state: SandboxState): Exclude<StateFilter, "all"> =>
	state === "error" || state === "lost" ? state : state === "stopped" || state === "paused" ? "stopped" : "running";

/**
 * Which snapshot filter a sandbox counts under: `unknown`, which no filter but Any picks, for a snapshot whose time the
 * source doesn't say.
 */
export function snapshotBucket(
	box: Pick<Sandbox, "snapshot">,
	now: number,
): Exclude<SnapshotFilter, "all"> | "unknown" {
	if (box.snapshot === undefined) return "none";
	if (box.snapshot.takenAt === undefined) return "unknown";
	return now - box.snapshot.takenAt <= DAY ? "day" : "older";
}

const searchFields = new WeakMap<Pick<Sandbox, "id" | "name" | "hostname">, readonly [string, string, string]>();

/** A sandbox's name, address and ID in lower case, cached per sandbox so typing in search doesn't re-allocate them. */
function searchFieldsOf(box: Pick<Sandbox, "id" | "name" | "hostname">): readonly [string, string, string] {
	let fields = searchFields.get(box);
	if (fields === undefined) {
		fields = [box.name.toLowerCase(), box.hostname.toLowerCase(), box.id.toLowerCase()];
		searchFields.set(box, fields);
	}
	return fields;
}

function matchesNeedle(box: Pick<Sandbox, "id" | "name" | "hostname">, needle: string): boolean {
	if (needle === "") return true;
	const [name, hostname, id] = searchFieldsOf(box);
	return name.includes(needle) || hostname.includes(needle) || id.includes(needle);
}

/** Whether the search is in its name, its address or its ID, trimmed and case-blind. Empty matches everything. */
export function matchesSearch(box: Pick<Sandbox, "id" | "name" | "hostname">, search: string): boolean {
	return matchesNeedle(box, search.trim().toLowerCase());
}

const FILTER_KEYS = ["state", "snapshot", "type", "creator", "pool", "host", "label"] as const;
export type SandboxFilterKey = (typeof FILTER_KEYS)[number];

/** Whether a sandbox matches one active filter value (`value !== "all"`). */
function matchesFilter(box: Sandbox, key: SandboxFilterKey, value: string, now: number): boolean {
	switch (key) {
		case "state":
			return stateBucket(box.state) === value;
		case "snapshot":
			return snapshotBucket(box, now) === value;
		case "type":
			return box.kind === value;
		case "creator":
			return box.creator?.id === value;
		case "pool":
			return box.poolId === value;
		case "host":
			return box.hostId === value;
		case "label":
			return labelsOf(box).includes(value);
	}
}

/** Counts a sandbox under its options of one filter. "All" is every one there is, and no option of its own. */
function countOption(box: Sandbox, key: SandboxFilterKey, now: number, counts: Map<string, number>): void {
	const count = (option: string | undefined) => {
		if (option !== undefined && option !== "all") counts.set(option, (counts.get(option) ?? 0) + 1);
	};
	switch (key) {
		case "state":
			count(stateBucket(box.state));
			break;
		case "snapshot":
			count(snapshotBucket(box, now));
			break;
		case "type":
			count(box.kind);
			break;
		case "creator":
			count(box.creator?.id);
			break;
		case "pool":
			count(box.poolId);
			break;
		case "host":
			count(box.hostId);
			break;
		case "label":
			for (const label of labelsOf(box)) count(label);
	}
}

/** The sandboxes the filters and the search leave, in the order given. */
export function sandboxesShown(
	sandboxes: readonly Sandbox[],
	filters: SandboxFilters,
	now: number,
): readonly Sandbox[] {
	const set = FILTER_KEYS.filter((key) => (filters[key] ?? "all") !== "all");
	const needle = filters.search.trim().toLowerCase();
	if (set.length === 0 && needle === "") return sandboxes;
	return sandboxes.filter(
		(box) => set.every((key) => matchesFilter(box, key, filters[key] ?? "all", now)) && matchesNeedle(box, needle),
	);
}

/** How many sandboxes each option of a filter would leave, the other filters and the search as they are. */
export function filterCounts<K extends SandboxFilterKey>(
	sandboxes: readonly Sandbox[],
	filters: SandboxFilters,
	key: K,
	options: readonly { value: NonNullable<SandboxFilters[K]> }[],
	now: number,
	/** Pre-computed `sandboxesShown(sandboxes, filters, now)`, reused when this filter is already "all". */
	matched?: readonly Sandbox[],
): ReadonlyMap<NonNullable<SandboxFilters[K]>, number> {
	const left =
		matched !== undefined && (filters[key] ?? "all") === "all"
			? matched
			: sandboxesShown(sandboxes, { ...filters, [key]: "all" }, now);
	const counts = new Map<string, number>([["all", left.length]]);
	for (const box of left) countOption(box, key, now, counts);
	return new Map(options.map((option) => [option.value, counts.get(option.value) ?? 0]));
}

/** A filter to count, by its options. */
interface Counted {
	readonly key: SandboxFilterKey;
	readonly options: readonly { readonly value: string }[];
}

/** `filterCounts` of several filters at once, going over the sandboxes once. */
export function allFilterCounts(
	sandboxes: readonly Sandbox[],
	filters: SandboxFilters,
	requested: readonly Counted[],
	now: number,
	/** What the filters and the search leave, where the caller has it: all there is to count when none of these is set. */
	matched?: readonly Sandbox[],
): ReadonlyMap<SandboxFilterKey, ReadonlyMap<string, number>> {
	const counts = new Map(requested.map(({ key }) => [key, new Map<string, number>()]));
	/** How many pass every filter, and by filter, how many pass every other but not it. */
	let pass = 0;
	const failOnly = new Map<SandboxFilterKey, number>();
	const isSet = (key: SandboxFilterKey) => (filters[key] ?? "all") !== "all";
	const spares = matched !== undefined && !requested.some(({ key }) => isSet(key));
	const set = spares ? [] : FILTER_KEYS.filter(isSet);
	const needle = spares ? "" : filters.search.trim().toLowerCase();
	for (const box of spares ? matched : sandboxes) {
		if (!matchesNeedle(box, needle)) continue;
		const fails = set.filter((key) => !matchesFilter(box, key, filters[key] ?? "all", now));
		// One that fails a filter counts for that one alone, which is counted as if it weren't set; two, for none.
		const [failed, another] = fails;
		if (another !== undefined) continue;
		if (failed === undefined) {
			pass += 1;
			for (const [key, of] of counts) countOption(box, key, now, of);
		} else {
			failOnly.set(failed, (failOnly.get(failed) ?? 0) + 1);
			const of = counts.get(failed);
			if (of !== undefined) countOption(box, failed, now, of);
		}
	}
	return new Map(
		requested.map(({ key, options }) => {
			const all = pass + (failOnly.get(key) ?? 0);
			const of = counts.get(key);
			return [key, new Map(options.map(({ value }) => [value, value === "all" ? all : (of?.get(value) ?? 0)]))];
		}),
	);
}

/** Each filter's name in the address. */
const PARAMS: Readonly<Record<keyof SandboxFilters, string>> = {
	search: "q",
	state: "state",
	type: "type",
	snapshot: "saved",
	creator: "by",
	pool: "pool",
	host: "host",
	label: "label",
};
export const SANDBOX_FILTER_PARAMS: readonly string[] = Object.values(PARAMS);

/** The filters and search an address's query names; a value that isn't one of a filter's is any. */
export function filtersOf(search: string): SandboxFilters {
	const params = new URLSearchParams(search);
	const one = <T extends string>(key: keyof SandboxFilters, options: readonly { value: T }[]): T | "all" =>
		options.find((option) => option.value === params.get(PARAMS[key]))?.value ?? "all";
	const any = (key: OptionalFilter) => params.get(PARAMS[key]) || "all";
	return {
		search: params.get(PARAMS.search) ?? "",
		state: one("state", STATE_FILTERS),
		snapshot: one("snapshot", SNAPSHOT_FILTERS),
		type: one("type", TYPE_FILTERS),
		creator: any("creator"),
		pool: any("pool"),
		host: any("host"),
		label: any("label"),
	};
}

/** `params` with the filters in it, only those that narrow the list. */
export function setFilters(params: URLSearchParams, filters: SandboxFilters): void {
	for (const key of Object.keys(PARAMS) as (keyof SandboxFilters)[]) {
		const value = filters[key] ?? "all";
		if (value === NO_FILTERS[key]) params.delete(PARAMS[key]);
		else params.set(PARAMS[key], value);
	}
}

/** Whether anything narrows the list. */
export const filtered = (filters: SandboxFilters): boolean =>
	filters.state !== "all" ||
	filters.snapshot !== "all" ||
	filters.type !== "all" ||
	!anyOf(filters, "creator") ||
	!anyOf(filters, "pool") ||
	!anyOf(filters, "host") ||
	!anyOf(filters, "label") ||
	filters.search.trim() !== "";

/** Who made a sandbox, as the list says it: "You" for the viewer, an API key's name with "(API key)". */
export function creatorText(box: Pick<Sandbox, "createdBy" | "creator">, viewerId: string | undefined): string {
	if (box.creator !== undefined && viewerId !== undefined && box.creator.id === viewerId) return "You";
	const name = box.createdBy || box.creator?.id || "";
	return box.creator?.kind === "api_key" && name !== "" ? `${name} (API key)` : name;
}

/**
 * The Created by filter's options: Anyone, then You (the viewer, whether or not they made any here), then everyone
 * else who made one, by name.
 */
export function creatorFilters(
	sandboxes: readonly Pick<Sandbox, "createdBy" | "creator">[],
	viewerId: string | undefined,
): readonly { value: CreatorFilter; label: string }[] {
	const others = new Map<string, string>();
	for (const box of sandboxes) {
		if (box.creator === undefined || box.creator.id === viewerId || others.has(box.creator.id)) continue;
		others.set(box.creator.id, creatorText(box, viewerId));
	}
	return [
		{ value: "all", label: "Anyone" },
		...(viewerId === undefined ? [] : [{ value: viewerId, label: "You" }]),
		...[...others].sort(([, a], [, b]) => a.localeCompare(b)).map(([value, label]) => ({ value, label })),
	];
}

/** How many people and API keys made the sandboxes listed. */
export function creatorCount(sandboxes: readonly Pick<Sandbox, "creator">[]): number {
	const ids = new Set<string>();
	for (const box of sandboxes) if (box.creator !== undefined) ids.add(box.creator.id);
	return ids.size;
}

/**
 * The Pool filter's options: Any pool, then each pool a listed sandbox is in (and the chosen one, though none is), by name. A pool the account's list doesn't
 * name (it couldn't be read, or the sandbox is another account's host's) goes by its ID.
 */
export function poolFilters(
	sandboxes: readonly Pick<Sandbox, "poolId">[],
	poolNames: ReadonlyMap<string, string>,
	chosen: PoolFilter = "all",
): readonly { value: PoolFilter; label: string }[] {
	const ids = new Set<string>();
	for (const box of sandboxes) if (box.poolId !== undefined) ids.add(box.poolId);
	if (chosen !== "all") ids.add(chosen);
	return [
		{ value: "all", label: "Any pool" },
		...[...ids]
			.map((id) => ({ value: id, label: poolNames.get(id) ?? id }))
			.sort((a, b) => a.label.localeCompare(b.label)),
	];
}

/**
 * The Host filter's options: Any host, then each host a listed sandbox is on (and the chosen one), by name. The chosen
 * one, where no listed sandbox is on it any more, takes its name from `known` (the names seen before), else its ID.
 */
export function hostFilters(
	sandboxes: readonly Pick<Sandbox, "hostId" | "hostName">[],
	chosen: HostFilter = "all",
	known: ReadonlyMap<string, string> = new Map(),
): readonly { value: HostFilter; label: string }[] {
	const hosts = new Map<string, string>(chosen === "all" ? [] : [[chosen, known.get(chosen) ?? chosen]]);
	for (const box of sandboxes) {
		if (box.hostId === undefined) continue;
		if (box.hostName !== undefined) hosts.set(box.hostId, box.hostName);
		else if (!hosts.has(box.hostId)) hosts.set(box.hostId, known.get(box.hostId) ?? box.hostId);
	}
	return [
		{ value: "all", label: "Any host" },
		...[...hosts].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
	];
}

/**
 * The Label filter's options: Any label, then each label a listed sandbox has (and the chosen one), as `key=value` in
 * order, each kept as `labelValue` encodes it.
 */
export function labelFilters(
	sandboxes: readonly Pick<Sandbox, "labels">[],
	chosen: LabelFilter = "all",
): readonly { value: LabelFilter; label: string }[] {
	const labels = new Set<LabelFilter>();
	for (const box of sandboxes) for (const label of labelsOf(box)) labels.add(label);
	if (chosen !== "all") labels.add(chosen);
	return [
		{ value: "all", label: "Any label" },
		...[...labels]
			.map((value) => ({ value, label: labelValueText(value) }))
			.sort((a, b) => byText.compare(a.label, b.label) || byText.compare(a.value, b.value)),
	];
}
