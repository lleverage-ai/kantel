// Over the sandboxes list: the search, the filters people reach for (State and who made it) and one Filters menu for the
// rest, which show beside it once they narrow the list. On a phone, the search and one Filter button, whose dialog has
// every filter, with the ones in force under them. Once sandboxes are ticked, what acts on them takes the filters'
// place in the same row, so the list under it never moves.

import { type ReactNode, type RefObject, useMemo, useState } from "react";
import { Button, buttonClass, buttonLabelClass } from "../../primitives/button.tsx";
import { SelectField, TextField } from "../../primitives/controls.tsx";
import { Dialog } from "../../primitives/dialog.tsx";
import { keepingFocus } from "../../primitives/focus.ts";
import { plural } from "../../primitives/format.ts";
import { ChevronDownIcon } from "../../primitives/icons.tsx";
import { CloseIcon, FilterIcon } from "../../primitives/lucide.tsx";
import { Menu } from "../../primitives/menu.tsx";
import { useShortcutsOn } from "../../primitives/shortcuts.ts";
import { Kbd } from "../../primitives/spinner.tsx";
import type { Sandbox } from "../compute-model.ts";
import {
	allFilterCounts,
	creatorCount,
	creatorFilters,
	filterCounts,
	filtered,
	hostFilters,
	labelFilters,
	NO_FILTERS,
	poolFilters,
	type SandboxFilterKey,
	type SandboxFilters,
	SNAPSHOT_FILTERS,
	STATE_FILTERS,
	TYPE_FILTERS,
} from "./sandbox-filters.ts";

type FilterKey = SandboxFilterKey;

/** One filter as the toolbar shows it: its options and the one chosen; counts are worked out only while its menu is open. */
interface Filter {
	readonly key: FilterKey;
	readonly name: string;
	readonly value: string;
	readonly options: readonly { readonly value: string; readonly label: string; readonly short?: string }[];
}

/** Inputs needed to compute filter facet counts lazily when a menu or dialog is open. */
interface CountSource {
	readonly sandboxes: readonly Sandbox[];
	readonly filters: SandboxFilters;
	readonly matched: readonly Sandbox[] | undefined;
	readonly now: number;
}

/** Whether it narrows the list: its first option is "any". */
const narrows = (filter: Filter): boolean => filter.value !== filter.options[0]?.value;

/** The chosen option, in the words a button has room for: "Running". */
const chosenText = (filter: Filter): string => {
	const chosen = filter.options.find((option) => option.value === filter.value);
	return chosen?.short ?? chosen?.label ?? filter.value;
};

/**
 * The filters worth offering, the most used first. Type tells apart only where there are both, Created by where more
 * than one person or key made them, Pool and Host where there is more than one, and Label where any has a label. Each
 * stays while it's chosen, so it can be cleared.
 */
export function filtersOffered(
	sandboxes: readonly Sandbox[],
	filters: SandboxFilters,
	{
		viewerId,
		poolNames,
		hostNames,
	}: {
		readonly viewerId: string | undefined;
		readonly poolNames: ReadonlyMap<string, string>;
		readonly hostNames: ReadonlyMap<string, string>;
		readonly now?: number;
	},
): readonly Filter[] {
	const filter = <K extends FilterKey>(
		key: K,
		name: string,
		options: readonly { value: NonNullable<SandboxFilters[K]>; label: string; short?: string }[],
	): Filter => ({
		key,
		name,
		value: filters[key] ?? "all",
		options,
	});
	const pools = poolFilters(sandboxes, poolNames, filters.pool ?? "all");
	const hosts = hostFilters(sandboxes, filters.host ?? "all", hostNames);
	const labels = labelFilters(sandboxes, filters.label ?? "all");
	const offered: readonly (readonly [Filter, boolean])[] = [
		[filter("state", "State", STATE_FILTERS), true],
		[filter("creator", "Created by", creatorFilters(sandboxes, viewerId)), creatorCount(sandboxes) > 1],
		[filter("type", "Type", TYPE_FILTERS), sandboxes.some((box) => box.kind !== sandboxes[0]?.kind)],
		[filter("snapshot", "Snapshot", SNAPSHOT_FILTERS), true],
		[filter("pool", "Pool", pools), pools.length > 2],
		[filter("host", "Host", hosts), hosts.length > 2],
		[filter("label", "Label", labels), labels.length > 1],
	];
	return offered.flatMap(([each, tells]) => (tells || narrows(each) ? [each] : []));
}

/** A filter's dropdown: "State: Running", with each option's count, the current one ticked. */
function FilterMenu({
	filter,
	source,
	onChange,
}: {
	filter: Filter;
	source: CountSource;
	onChange: (value: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const on = narrows(filter);
	// Clock ticks only affect snapshot age buckets; other filters skip recounting when `now` ticks.
	const effectiveNow = filter.key === "snapshot" || source.filters.snapshot !== "all" ? source.now : 0;
	const counts = useMemo(
		() =>
			open
				? filterCounts<FilterKey>(
						source.sandboxes,
						source.filters,
						filter.key,
						filter.options,
						effectiveNow,
						source.matched,
					)
				: undefined,
		[open, source.sandboxes, source.filters, source.matched, effectiveNow, filter],
	);
	return (
		<Menu
			label={`Filter by ${filter.name.toLowerCase()}`}
			triggerClassName={`${buttonClass("secondary", "sm")} kt-sandbox-filter max-w-full ${on ? "bg-selected" : ""}`}
			trigger={
				<>
					<span className={buttonLabelClass}>
						<span className="text-muted">{filter.name}</span>
						{on ? <span className="text-fg">: {chosenText(filter)}</span> : null}
					</span>
					<ChevronDownIcon size="sm" className="text-faint" />
				</>
			}
			size="sm"
			onOpenChange={setOpen}
			entries={
				counts === undefined
					? []
					: filter.options.map((option) => ({
							kind: "item",
							id: option.value,
							label: option.label,
							detail: String(counts.get(option.value) ?? 0),
							checked: option.value === filter.value,
							onSelect: () => onChange(option.value),
						}))
			}
		/>
	);
}

/** The filters behind one button, each with its options to the side. */
function MoreFilters({
	filters,
	source,
	onChange,
}: {
	filters: readonly Filter[];
	source: CountSource;
	onChange: (key: FilterKey, value: string) => void;
}) {
	const [open, setOpen] = useState(false);
	const needsClock = source.filters.snapshot !== "all" || filters.some((filter) => filter.key === "snapshot");
	const effectiveNow = needsClock ? source.now : 0;
	const countsByKey = useMemo(
		() => (open ? allFilterCounts(source.sandboxes, source.filters, filters, effectiveNow, source.matched) : undefined),
		[open, source.sandboxes, source.filters, source.matched, effectiveNow, filters],
	);
	return (
		<Menu
			label="More filters"
			triggerClassName={`${buttonClass("secondary", "sm")} kt-sandbox-filter`}
			trigger={
				<>
					<FilterIcon size="sm" className="text-muted" />
					<span className={`${buttonLabelClass} text-muted`}>Filters</span>
				</>
			}
			size="sm"
			onOpenChange={setOpen}
			entries={
				countsByKey === undefined
					? []
					: filters.map((filter) => {
							const counts = countsByKey.get(filter.key);
							return {
								kind: "choices",
								id: filter.key,
								label: filter.name,
								value: filter.value,
								choices: filter.options.map((option) => ({
									value: option.value,
									label: option.label,
									detail: String(counts?.get(option.value) ?? 0),
								})),
								onChoose: (value) => onChange(filter.key, value),
							};
						})
			}
		/>
	);
}

/** Every filter, on a phone: the list behind it follows each choice, and the button says how many it leaves. */
function FilterDialog({
	open,
	filters,
	source,
	left,
	onChange,
	onClear,
	onClose,
}: {
	open: boolean;
	filters: readonly Filter[];
	source: CountSource;
	/** How many sandboxes the filters and the search leave. */
	left: number;
	onChange: (key: FilterKey, value: string) => void;
	onClear: () => void;
	onClose: () => void;
}) {
	const needsClock = source.filters.snapshot !== "all" || filters.some((filter) => filter.key === "snapshot");
	const effectiveNow = needsClock ? source.now : 0;
	const countsByKey = useMemo(
		() => (open ? allFilterCounts(source.sandboxes, source.filters, filters, effectiveNow, source.matched) : undefined),
		[open, source.sandboxes, source.filters, source.matched, effectiveNow, filters],
	);
	return (
		<Dialog
			open={open}
			title="Filters"
			onClose={onClose}
			onSubmit={onClose}
			actions={
				<>
					<Button variant="ghost" disabled={!filters.some(narrows)} onClick={onClear}>
						Clear
					</Button>
					<Button type="submit" variant="primary">
						{`Show ${plural(left, "sandbox", "sandboxes")}`}
					</Button>
				</>
			}
		>
			{countsByKey !== undefined ? (
				<div className="flex flex-col gap-4 py-1">
					{filters.map((filter) => {
						const counts = countsByKey.get(filter.key);
						return (
							<SelectField
								key={filter.key}
								label={filter.name}
								value={filter.value}
								options={filter.options.map((option) => ({
									value: option.value,
									label: `${option.label} (${counts?.get(option.value) ?? 0})`,
								}))}
								onChange={(event) => onChange(filter.key, event.currentTarget.value)}
							/>
						);
					})}
				</div>
			) : null}
		</Dialog>
	);
}

/** Two rows in one place: `over` takes the room of `children`, which stay in it unseen, so what's under never moves. */
function Swap({ over, className = "", children }: { over: ReactNode; className?: string; children: ReactNode }) {
	const taken = over !== undefined;
	return (
		<div className={`grid min-w-0 items-center ${className}`}>
			<div className={`col-start-1 row-start-1 min-w-0 ${taken ? "invisible" : ""}`}>{children}</div>
			{taken ? <div className="col-start-1 row-start-1 min-w-0">{over}</div> : null}
		</div>
	);
}

export function SandboxToolbar({
	sandboxes,
	matched,
	filters,
	viewerId,
	poolNames,
	hostNames,
	now,
	narrow,
	left,
	searchRef,
	onEnter,
	selection,
	onChange,
}: {
	sandboxes: readonly Sandbox[];
	/** Pre-computed `sandboxesShown(sandboxes, filters, now)`, reused when an open menu counts an unset filter. */
	matched?: readonly Sandbox[];
	filters: SandboxFilters;
	viewerId: string | undefined;
	/** Each pool's name, by ID. */
	poolNames: ReadonlyMap<string, string>;
	/** Every host name the list has said, by ID: added to as it renders. */
	hostNames: Map<string, string>;
	now: number;
	narrow: boolean;
	/** How many sandboxes the filters and the search leave. */
	left: number;
	/** The search field, for the page's `/`. */
	searchRef: RefObject<HTMLInputElement | null>;
	/** Enter in the search: on to what it found. */
	onEnter: () => void;
	/** What acts on the ticked sandboxes, in the filters' place; absent, none are ticked. */
	selection?: ReactNode;
	onChange: (filters: SandboxFilters) => void;
}) {
	const [choosing, setChoosing] = useState(false);
	const shortcutsOn = useShortcutsOn();
	const { state, snapshot, type, creator, pool, host, label, search: searchText } = filters;
	// Which filters to offer and their options don't depend on the search or the clock, so typing and 30 s ticks skip them.
	const offered = useMemo(() => {
		for (const box of sandboxes)
			if (box.hostId !== undefined && box.hostName !== undefined) hostNames.set(box.hostId, box.hostName);
		return filtersOffered(
			sandboxes,
			{ state, snapshot, type, creator, pool, host, label, search: "" },
			{ viewerId, poolNames, hostNames },
		);
	}, [sandboxes, state, snapshot, type, creator, pool, host, label, viewerId, poolNames, hostNames]);
	const stableFilters = useMemo<SandboxFilters>(
		() => ({ state, snapshot, type, creator, pool, host, label, search: searchText }),
		[state, snapshot, type, creator, pool, host, label, searchText],
	);
	const countSource: CountSource = useMemo(
		() => ({ sandboxes, filters: stableFilters, matched, now }),
		[sandboxes, stableFilters, matched, now],
	);
	const { front, rest } = useMemo(() => {
		// In front, the state and who made it, or the type where one person made them all; the rest behind one button.
		const inFront = offered.filter(
			(filter) =>
				filter.key === "state" ||
				filter.key === "creator" ||
				(filter.key === "type" && !offered.some((each) => each.key === "creator")),
		);
		return { front: inFront, rest: offered.filter((filter) => !inFront.includes(filter)) };
	}, [offered]);
	const active = offered.filter(narrows);
	const set = (key: FilterKey, value: string) => onChange({ ...filters, [key]: value });
	const clear = () => onChange({ ...NO_FILTERS, search: filters.search });
	const search = (
		<span className="relative block">
			<TextField
				ref={searchRef}
				label="Search sandboxes"
				hideLabel
				type="search"
				placeholder={narrow ? "Search" : "Search name, address or ID"}
				{...(shortcutsOn ? { "aria-keyshortcuts": "/" } : {})}
				value={filters.search}
				onChange={(event) => onChange({ ...filters, search: event.currentTarget.value })}
				onKeyDown={(event) => {
					if (event.key === "Enter" && !event.nativeEvent.isComposing) onEnter();
				}}
			/>
			{filters.search !== "" || !shortcutsOn || narrow ? null : (
				<span
					className="pointer-events-none absolute inset-y-0 right-2 flex items-center pointer-coarse:hidden"
					aria-hidden="true"
				>
					<Kbd>/</Kbd>
				</span>
			)}
		</span>
	);
	if (narrow) {
		return (
			<div className="kt-sandbox-toolbar flex min-w-0 flex-col gap-2">
				<Swap over={selection}>
					<div className="flex min-w-0 items-center gap-2">
						<div className="min-w-0 flex-1">{search}</div>
						<Button icon={<FilterIcon size="sm" />} aria-haspopup="dialog" onClick={() => setChoosing(true)}>
							{active.length === 0 ? "Filter" : `Filter (${active.length})`}
						</Button>
					</div>
				</Swap>
				{active.length === 0 ? null : (
					<ul className="m-0 flex list-none flex-wrap gap-2 p-0" aria-label="Filters in force">
						{active.map((filter) => (
							<li key={filter.key} className="flex min-w-0 max-w-full">
								<button
									type="button"
									className={`${buttonClass("secondary", "xs")} max-w-full bg-selected`}
									aria-label={`Remove ${filter.name}: ${chosenText(filter)}`}
									onClick={() => keepingFocus(() => set(filter.key, "all"))}
								>
									<span className={buttonLabelClass}>{chosenText(filter)}</span>
									<CloseIcon size="sm" />
								</button>
							</li>
						))}
					</ul>
				)}
				<FilterDialog
					open={choosing}
					filters={offered}
					source={countSource}
					left={left}
					onChange={set}
					onClear={clear}
					onClose={() => setChoosing(false)}
				/>
			</div>
		);
	}
	return (
		<div className="kt-sandbox-toolbar flex min-w-0 items-start gap-2">
			<div className="min-w-48 max-w-(--kt-popover-width) grow basis-48">{search}</div>
			<Swap over={selection}>
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					{front.map((filter) => (
						<FilterMenu
							key={filter.key}
							filter={filter}
							source={countSource}
							onChange={(value) => set(filter.key, value)}
						/>
					))}
					{rest.length === 0 ? null : <MoreFilters filters={rest} source={countSource} onChange={set} />}
					{rest.filter(narrows).map((filter) => (
						<FilterMenu
							key={filter.key}
							filter={filter}
							source={countSource}
							onChange={(value) => set(filter.key, value)}
						/>
					))}
					{filtered({ ...filters, search: "" }) ? (
						<Button size="sm" variant="ghost" onClick={() => keepingFocus(clear)}>
							Clear
						</Button>
					) : null}
				</div>
			</Swap>
		</div>
	);
}
