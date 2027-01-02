// The Sandboxes page's list: the filters over it, then the table on a wide screen or rows on a phone.

import { memo, type ReactNode, useRef } from "react";
import { Button } from "../../primitives/button.tsx";
import { numberText } from "../../primitives/format.ts";
import { type HostingMode, type Sandbox, showsHostUnreachable } from "../compute-model.ts";
import type { Widths } from "./sandbox-columns.ts";
import { SandboxPhoneRow } from "./sandbox-phone-row.tsx";
import type { RowCalls } from "./sandbox-row-actions.tsx";
import { selectedText } from "./sandbox-selection.ts";
import { type RowsProps, skipped, useRowGroups } from "./sandboxes-groups.ts";
import { SelectionBar, useBulkActions, useSelection } from "./sandboxes-selection.tsx";
import { SandboxesTable } from "./sandboxes-table.tsx";

const PhoneRows = memo(function PhoneRows({ group, creatorOf, ticked, ...row }: RowsProps) {
	return (
		<ul className="m-0 flex list-none flex-col p-0" {...skipped(group, 17, 12)}>
			{group.rows.map((box) => (
				<SandboxPhoneRow key={box.id} sandbox={box} creator={creatorOf?.(box)} ticked={ticked.has(box.id)} {...row} />
			))}
		</ul>
	);
});

/** `calls` as the same object until one of them changes, so no row is drawn again for another. */
function useRowCalls(calls: RowCalls): RowCalls {
	const last = useRef(calls);
	const names = Object.keys({ ...last.current, ...calls }) as (keyof RowCalls)[];
	if (names.some((name) => calls[name] !== last.current[name])) last.current = calls;
	return last.current;
}

/**
 * The filters, the table on a wide screen or rows on a phone, and what acts on the ticked ones, which takes the filters'
 * place, so ticking a row doesn't move the list under the pointer.
 */
export function SandboxList({
	toolbar,
	sandboxes,
	hosting,
	now,
	fixedNow,
	narrow,
	partial,
	filtered: narrowed,
	filterKey,
	onClearFilters,
	creatorOf,
	initialTicked = [],
	...rowCalls
}: {
	/** The search and filters, with what acts on the ticked sandboxes in the filters' place while any are. */
	toolbar: (selection: ReactNode | undefined) => ReactNode;
	sandboxes: readonly Sandbox[];
	hosting: HostingMode;
	now: number;
	/** The time is fixed (a story): countdowns don't tick. */
	fixedNow: boolean;
	narrow: boolean;
	/** More of the list is still being read. */
	partial: boolean;
	/** Something narrows the list, so an empty one says so and offers to clear it. */
	filtered: boolean;
	/** Identifies the active search and filters, so changing them resets how many rows are mounted. */
	filterKey: string;
	onClearFilters: () => void;
	/** Who made a sandbox, as its row says it under when; undefined, rows don't say. */
	creatorOf: ((box: Sandbox) => string) | undefined;
	initialTicked: readonly string[] | undefined;
} & RowCalls) {
	const calls = useRowCalls(rowCalls);
	const selection = useSelection(sandboxes, initialTicked);
	const { selected, ticked, tick } = selection;
	const actions = useBulkActions(selection, rowCalls);
	const { groups, watchGroups, shownCount, hasMore, showMore, sentinelRef } = useRowGroups(
		sandboxes,
		ticked,
		now,
		!fixedNow,
		{
			calls,
			onTick: tick,
			creatorOf,
		},
		filterKey,
	);
	const words = selected.length === 0 ? "" : selectedText(selected.length, selection.selectable, partial);
	const filterRow = (
		<>
			<span className="kt-sr-only" aria-live="polite">
				{words}
			</span>
			{toolbar(
				selected.length === 0 ? undefined : (
					<SelectionBar narrow={narrow} words={words} selection={selection} actions={actions} />
				),
			)}
		</>
	);
	if (sandboxes.length === 0) {
		return (
			<>
				{filterRow}
				<p className="m-0 flex items-center gap-2 text-sm text-muted">
					{partial ? "No sandboxes match so far." : "No sandboxes match."}
					{narrowed ? (
						<Button size="xs" variant="ghost" onClick={onClearFilters}>
							Clear search and filters
						</Button>
					) : null}
				</p>
			</>
		);
	}
	const widths: Widths = {
		state: sandboxes.some(showsHostUnreachable) ? "w-42" : "w-30",
		created: creatorOf === undefined ? "w-22" : "w-43",
	};
	const more = hasMore
		? {
				shown: shownCount,
				total: sandboxes.length,
				partial,
				onShowMore: showMore,
				sentinelRef,
			}
		: undefined;
	return (
		<>
			{filterRow}
			{/* The table fills the room under the header and filters (`kt-fill`, base.css), so New and the filters stay in
			    view down a long list, and measures it for the columns it has room for (`kt-table-fit`, table.css). */}
			<div className={`kt-fill flex min-w-0 flex-col ${narrow ? "" : "kt-table-fit"}`}>
				{narrow ? (
					<div ref={watchGroups} className="kt-sandbox-rows flex flex-col">
						{groups.map((rows) => (
							<PhoneRows key={rows.group.key} {...rows} />
						))}
						{more === undefined ? null : (
							<div
								ref={more.sentinelRef}
								className="flex items-center justify-between gap-3 border-t border-border py-2 text-sm text-muted tabular-nums"
							>
								<span>
									Showing {numberText(more.shown)} of {numberText(more.total)}
									{more.partial ? " so far" : ""}
								</span>
								<Button size="sm" variant="ghost" onClick={more.onShowMore}>
									Show more
								</Button>
							</div>
						)}
					</div>
				) : (
					<SandboxesTable
						groups={groups}
						watchGroups={watchGroups}
						widths={widths}
						hosting={hosting}
						selection={selection}
						{...(more === undefined ? {} : { more })}
					/>
				)}
				{actions.dialog}
			</div>
		</>
	);
}
