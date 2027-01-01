// The sandboxes as a table, on a wide screen: its head, and its rows a group at a time.

import { type KeyboardEvent, memo, type ReactNode } from "react";
import { Button } from "../primitives/button.tsx";
import { numberText } from "../primitives/format.ts";
import { SideScroll } from "../primitives/side-scroll.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import type { HostingMode } from "./compute-model.ts";
import { tableFrame } from "./parts.tsx";
import { column, head, type Widths } from "./sandbox-columns.ts";
import { SandboxRow } from "./sandbox-row.tsx";
import { type RowsProps, skipped } from "./sandboxes-groups.ts";
import type { Selection } from "./sandboxes-selection.tsx";
import { TickBox } from "./tick-box.tsx";

const TableRows = memo(function TableRows({
	group,
	creatorOf,
	ticked,
	...row
}: RowsProps & Widths & { hosting: HostingMode }) {
	return (
		<tbody className="group/rows block" {...skipped(group, 10, 9)}>
			{group.rows.map((box) => (
				<SandboxRow key={box.id} sandbox={box} creator={creatorOf?.(box)} ticked={ticked.has(box.id)} {...row} />
			))}
		</tbody>
	);
});

/** A column's heading that says what it means in a tooltip: a Tab stop, underlined, so a keyboard reaches it too. */
function HeadHint({ label, children }: { label: string; children: ReactNode }) {
	return (
		<Tooltip content={children}>
			<button
				type="button"
				className="kt-focusable cursor-help border-0 bg-transparent p-0 text-inherit underline decoration-border-strong decoration-dotted underline-offset-4 label-caps hover:text-fg"
			>
				{label}
			</button>
		</Tooltip>
	);
}

/**
 * Up and Down move between rows, to the same column's control in the next or the last one, so a list is walked without
 * Tabbing through every control of every row. A field and a menu's button keep the keys for themselves.
 */
function moveBetweenRows(event: KeyboardEvent<HTMLTableElement>): void {
	if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
	const from = event.target;
	if (event.defaultPrevented || !(from instanceof HTMLElement) || !event.currentTarget.contains(from)) return;
	if (from.matches("input:not([type=checkbox])") || from.closest("dialog") !== null) return;
	const column = from.closest("td");
	const row = from.closest("tr[data-sandbox]");
	if (column === null || row === null) return;
	const rows = [...event.currentTarget.querySelectorAll("tr[data-sandbox]")];
	const next = rows[rows.indexOf(row) + (event.key === "ArrowDown" ? 1 : -1)];
	const beside = next?.children[[...row.children].indexOf(column)];
	const control = beside?.querySelector<HTMLElement>("input, a[href]:not([tabindex='-1']), button:not(:disabled)");
	event.preventDefault();
	control?.focus();
}

/** A column's heading. `from`: the width of the list it shows from; absent, always. */
const Heading = ({ width, from, children }: { width: string; from?: string; children: ReactNode }) => (
	<th className={`${head} ${width}`} scope="col" data-from={from}>
		{children}
	</th>
);

function TableHead({
	widths,
	hosting,
	selection: { all, some, none, tickAll },
}: {
	widths: Widths;
	hosting: HostingMode;
	selection: Selection;
}) {
	return (
		<thead className="sticky top-0 z-2 block bg-raised">
			<tr className="flex">
				<Heading width={column.tick}>
					<TickBox label="Select all sandboxes" checked={all} indeterminate={some} disabled={none} onChange={tickAll} />
				</Heading>
				<Heading width={column.name}>Name</Heading>
				<Heading width={widths.state}>State</Heading>
				<Heading width={column.machine} from="half">
					Machine
				</Heading>
				<Heading width={widths.created} from="page">
					Created
				</Heading>
				<Heading width={column.stops} from="half">
					<HeadHint label="Stops in">
						When auto-stop stops it, and saves a snapshot to start from again. Its page can push this back or make it
						always on.
					</HeadHint>
				</Heading>
				<Heading width={column.snapshot} from="wide">
					<HeadHint label="Snapshot">
						When its latest snapshot was taken, on its last stop or when asked for. It starts again from this one.
					</HeadHint>
				</Heading>
				{hosting === "hosted" ? (
					<Heading width={column.cost} from="page">
						<HeadHint label="Cost">What it has cost this billing period. Billing has the account's total.</HeadHint>
					</Heading>
				) : null}
				<Heading width={column.usage}>
					<HeadHint label="Usage">
						CPU, memory, disk and IO over the last 10 minutes, as a share of what it has. Click a chart for its metrics
						over an hour, a day or a week, and its busiest processes.
					</HeadHint>
				</Heading>
				<Heading width={column.actions}>
					<span className="kt-sr-only">Actions</span>
				</Heading>
			</tr>
		</thead>
	);
}

export function SandboxesTable({
	groups,
	watchGroups,
	widths,
	hosting,
	selection,
	more,
}: {
	/** What each group's rows have. */
	groups: readonly RowsProps[];
	watchGroups: (list: HTMLElement | null) => (() => void) | undefined;
	widths: Widths;
	hosting: HostingMode;
	selection: Selection;
	/** Further matching rows not mounted yet, revealed as the list scrolls or on Show more. */
	more?: {
		readonly shown: number;
		readonly total: number;
		readonly onShowMore: () => void;
		readonly sentinelRef: (node: HTMLElement | null) => void;
	};
}) {
	return (
		<SideScroll className={tableFrame} fill>
			{/* Rows of flex, their columns a width each, rather than a table's own layout: that one reads every row of the list
			    whenever a word in one changes. Still a table to a screen reader. */}
			<table ref={watchGroups} className="block w-full min-w-fit text-left text-md" onKeyDown={moveBetweenRows}>
				<TableHead widths={widths} hosting={hosting} selection={selection} />
				{groups.map((rows) => (
					<TableRows key={rows.group.key} {...rows} {...widths} hosting={hosting} />
				))}
				{more === undefined ? null : (
					<tfoot ref={more.sentinelRef} className="block">
						<tr className="flex border-t border-border px-3 py-2 text-sm text-muted tabular-nums">
							<td className="flex w-full items-center justify-between gap-3" colSpan={hosting === "hosted" ? 10 : 9}>
								<span>
									Showing {numberText(more.shown)} of {numberText(more.total)}
								</span>
								<Button size="sm" variant="ghost" onClick={more.onShowMore}>
									Show more
								</Button>
							</td>
						</tr>
					</tfoot>
				)}
			</table>
		</SideScroll>
	);
}
