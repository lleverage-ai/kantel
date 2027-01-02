// An account's saved snapshots: each with a name, kept until it's deleted, and what new sandboxes start from.

import { memo, useMemo, useRef, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { Dialog } from "../../primitives/dialog.tsx";
import { compactAge, fullTime, numberText, plural } from "../../primitives/format.ts";
import { FolderIcon, PlusIcon } from "../../primitives/icons.tsx";
import { showInBatches, useLoad } from "../../primitives/load.ts";
import { EllipsisIcon, ServerIcon, TrashIcon } from "../../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../../primitives/menu.tsx";
import { useShortcuts } from "../../primitives/shortcuts.ts";
import { EmptyState } from "../../primitives/surface.tsx";
import {
	bytesText,
	type ComputeAccount,
	SANDBOX_KIND_LABELS,
	type SavedSnapshot,
	type SnapshotsSource,
} from "../compute-model.ts";
import { ConfirmDelete } from "../confirm-dialog.tsx";
import { groupRows, keepSame, type RowGroup, useRowWindow } from "../list-groups.ts";
import { ListSearch } from "../list-search.tsx";
import { cellSub, ReadFailed, rowHover, TableFrame, TableSkeleton, table, td, th } from "../parts.tsx";
import { BaseOutdatedBadge } from "../templates/base-outdated.tsx";
import { labelsText, savedMatching } from "./saved-search.ts";
import { useSnapshotDelete } from "./snapshot-delete.ts";
import { SavedSnapshotHosts } from "./snapshot-hosts.tsx";

const NO_SAVED: readonly SavedSnapshot[] = [];

/** Stable callbacks shared by every row, so opening a dialog or typing in search never redraws unchanged rows. */
interface SavedRowCalls {
	/** Starts a sandbox from it; undefined, it isn't offered. */
	readonly onStart: ((entry: SavedSnapshot) => void) | undefined;
	readonly onBrowse: (entry: SavedSnapshot) => void;
	/** Shows its hosts, where the source says them. */
	readonly onHosts: ((entry: SavedSnapshot) => void) | undefined;
	readonly onDelete: (entry: SavedSnapshot) => void;
}

/** A saved snapshot's row, with Start in reach and the rest in its menu. */
const SavedRow = memo(function SavedRow({
	entry,
	now,
	calls,
}: {
	entry: SavedSnapshot;
	now: number;
	calls: SavedRowCalls;
}) {
	const { onStart, onBrowse, onHosts, onDelete } = calls;
	const labels = labelsText(entry);
	const entries = useMemo<MenuEntry[]>(
		() => [
			...(onStart === undefined
				? []
				: [
						{
							kind: "item" as const,
							id: "start",
							label: "Start a sandbox from it",
							icon: <PlusIcon size="sm" />,
							onSelect: () => onStart(entry),
						},
					]),
			{
				kind: "item",
				id: "browse",
				label: "Browse files",
				icon: <FolderIcon size="sm" />,
				onSelect: () => onBrowse(entry),
			},
			...(onHosts === undefined
				? []
				: [
						{
							kind: "item" as const,
							id: "hosts",
							label: "Hosts",
							icon: <ServerIcon />,
							onSelect: () => onHosts(entry),
						},
					]),
			{ kind: "separator", id: "sep-delete" },
			{
				kind: "item",
				id: "delete",
				label: "Delete",
				icon: <TrashIcon />,
				danger: true,
				onSelect: () => onDelete(entry),
			},
		],
		[entry, onStart, onBrowse, onHosts, onDelete],
	);
	return (
		<tr className={`${rowHover} [&>td]:align-baseline`} data-snapshot={entry.id}>
			<td className={td}>
				<span className="block max-w-(--kt-card-width) truncate font-medium text-fg">{entry.name}</span>
				{entry.description === undefined || entry.description === "" ? null : (
					<span className={`${cellSub} max-w-(--kt-card-width) truncate`} title={entry.description}>
						{entry.description}
					</span>
				)}
				{/* Its saver's labels, such as the commit a checkout in it is at, so a stale cache shows. */}
				{labels === undefined ? null : (
					<span className={`${cellSub} max-w-(--kt-card-width) truncate font-mono`} title={labels} data-snapshot-labels>
						{labels}
					</span>
				)}
				{entry.base?.outdated === true ? (
					<span className="mt-1 flex">
						<BaseOutdatedBadge base={entry.base} now={now} subject="snapshot" />
					</span>
				) : null}
			</td>
			{/* On a phone (table.css): where it came from on a line of its own, then the type, size and uses,
			    then when and by whom. */}
			<td className={td} data-phone="line">
				<span className="text-fg">{entry.sandboxName}</span>
				{entry.sandboxId === undefined ? <span className={cellSub}>Since deleted</span> : null}
			</td>
			{/* Plain words, as the sandboxes list gives a type: a tag here would outweigh the name. On a phone the
			    type, size and uses carry their column's name before them, as a key card's facts do. */}
			<td className={td} data-phone="pair">
				{SANDBOX_KIND_LABELS[entry.kind]}
			</td>
			<td className={`${td} text-right tabular-nums`} data-phone="pair">
				{bytesText(entry.sizeBytes)}
			</td>
			{/* On a phone, when and by whom on the card's last line, after what it is, its size and its uses. */}
			<td className={`${td} whitespace-nowrap`} data-phone="bare line last">
				<span className="text-fg" title={fullTime(entry.createdAt)}>
					{compactAge(entry.createdAt, now)}
				</span>
				{entry.createdBy === undefined ? null : <span className={cellSub}>by {entry.createdBy}</span>}
			</td>
			<td className={`${td} text-right tabular-nums`} data-phone="pair">
				{entry.uses.toLocaleString("en-GB")}
			</td>
			<td className={`${td} w-0 pl-6 text-right`}>
				{/* What a saved snapshot is for, in reach on its row; the rest stays in the menu. A wider gutter keeps
				    Start apart from the Uses figure before it. */}
				<span className="inline-flex items-center gap-1">
					{onStart === undefined ? null : (
						<Button size="sm" onClick={() => onStart(entry)} aria-label={`Start a sandbox from ${entry.name}`}>
							Start
						</Button>
					)}
					<Menu label={`Actions for ${entry.name}`} icon={<EllipsisIcon />} entries={entries} align="end" />
				</span>
			</td>
		</tr>
	);
});

/** One group of saved rows inside the table's single `<tbody>`, so deleting one row redraws its group alone. */
const SavedGroup = memo(function SavedGroup({
	group,
	now,
	calls,
}: {
	group: RowGroup<SavedSnapshot>;
	now: number;
	calls: SavedRowCalls;
}) {
	return (
		<>
			{group.rows.map((entry) => (
				<SavedRow key={entry.id} entry={entry} now={now} calls={calls} />
			))}
		</>
	);
});

export function SavedList({
	source,
	account,
	now,
	onStartFrom,
	hostsOf,
	onBrowse,
	say,
	search,
	onSearch,
	narrow,
}: {
	source: SnapshotsSource;
	account: ComputeAccount;
	now: number;
	onStartFrom?: (saved: SavedSnapshot) => void;
	hostsOf?: string;
	onBrowse: (saved: SavedSnapshot) => void;
	/** Says what was done, over the page. */
	say: (text: string) => void;
	/** What is searched for: the page's, so that it is still there on the way back from a snapshot's files. */
	search: string;
	onSearch: (search: string) => void;
	/** A phone. */
	narrow: boolean;
}) {
	const searchRef = useRef<HTMLInputElement>(null);
	useShortcuts({ "/": () => searchRef.current?.focus() });
	const list = useRef<HTMLDivElement>(null);
	const { state, reload } = useLoad<readonly SavedSnapshot[]>(
		(show, signal) => source.saved(account.id, showInBatches(show), signal),
		[source, account.id],
	);
	const { left, deleting, ask, confirm } = useSnapshotDelete<SavedSnapshot>(
		(id) => source.removeSaved(id),
		({ name }) => {
			say(`Deleted ${name}.`);
			reload();
		},
	);
	// The one whose hosts show, by ID: the dialog reads them when it opens.
	const [showingHosts, setShowingHosts] = useState(hostsOf);

	// Reset row-identity caches when switching accounts so old account snapshots aren't retained.
	const lastAccount = useRef(account.id);
	const drawn = useRef<readonly SavedSnapshot[]>(NO_SAVED);
	const groupOf = useRef(new Map<string, number>()).current;
	const lastGroups = useRef<readonly RowGroup<SavedSnapshot>[]>([]);
	if (lastAccount.current !== account.id) {
		lastAccount.current = account.id;
		drawn.current = NO_SAVED;
		groupOf.clear();
		lastGroups.current = [];
	}

	const loadedValue = state.status === "ready" ? state.value : undefined;
	const saved = useMemo(() => {
		if (loadedValue === undefined) return NO_SAVED;
		const next = keepSame(drawn.current, left(loadedValue));
		drawn.current = next;
		return next;
	}, [loadedValue, left]);

	// The page reads every page of them, so once it has (`partial` no longer) this is a search of them all.
	const found = useMemo(() => savedMatching(saved, search), [saved, search]);
	const { shownCount, hasMore, showMore, sentinelRef } = useRowWindow(found.length, `${account.id}\0${search}`);
	const groups = useMemo(() => {
		const rows = shownCount < found.length ? found.slice(0, shownCount) : found;
		lastGroups.current = groupRows(rows, groupOf, lastGroups.current);
		return lastGroups.current;
	}, [found, shownCount, groupOf]);

	// Keep the callbacks object stable across parent renders so `SavedRow` memoisation holds while typing.
	const latest = useRef({ onStartFrom, onBrowse });
	latest.current = { onStartFrom, onBrowse };
	const canStart = onStartFrom !== undefined;
	const hasHosts = source.hosts !== undefined;
	const calls = useMemo<SavedRowCalls>(
		() => ({
			onStart: canStart ? (entry) => latest.current.onStartFrom?.(entry) : undefined,
			onBrowse: (entry) => latest.current.onBrowse(entry),
			onHosts: hasHosts ? (entry) => setShowingHosts(entry.id) : undefined,
			onDelete: ask,
		}),
		[canStart, hasHosts, ask],
	);

	if (state.status === "error") {
		return <ReadFailed error={state.error} otherwise="Kantel couldn't read the saved snapshots." onRetry={reload} />;
	}
	if (state.status === "loading") return <TableSkeleton rows={4} />;
	const hostsShown = saved.find((entry) => entry.id === showingHosts);
	if (saved.length === 0) {
		return (
			<EmptyState title="No saved snapshots yet">
				Save one from a sandbox's menu on the Sandboxes page. It stays until you delete it, and new sandboxes can start
				from it.
			</EmptyState>
		);
	}
	const partial = state.partial === true;
	return (
		<div ref={list} className="kt-fill flex min-w-0 flex-col gap-3">
			<div className={narrow ? "min-w-0" : "max-w-(--kt-popover-width)"}>
				<ListSearch
					ref={searchRef}
					label="Search saved snapshots"
					over="name, source or labels"
					value={search}
					onChange={onSearch}
					onEnter={() => list.current?.querySelector<HTMLElement>("[data-snapshot] button")?.focus()}
					narrow={narrow}
				/>
			</div>
			<p role="status" className="kt-sr-only">
				{search.trim() === "" || partial ? "" : `${plural(found.length, "saved snapshot")} found`}
			</p>
			{found.length === 0 ? (
				<p className="m-0 flex items-center gap-2 text-sm text-muted">
					{partial ? "No saved snapshots match so far." : "No saved snapshots match."}
					<Button
						size="xs"
						variant="ghost"
						onClick={() => {
							onSearch("");
							searchRef.current?.focus();
						}}
					>
						Clear search
					</Button>
				</p>
			) : (
				<TableFrame fill>
					<table className={table}>
						<thead>
							<tr>
								<th className={th} scope="col">
									Name
								</th>
								<th className={th} scope="col">
									Saved from
								</th>
								<th className={th} scope="col">
									Type
								</th>
								<th className={`${th} text-right`} scope="col">
									Size
								</th>
								<th className={th} scope="col">
									Created
								</th>
								<th className={`${th} text-right`} scope="col">
									Uses
								</th>
								<th className={th} scope="col">
									<span className="kt-sr-only">Actions</span>
								</th>
							</tr>
						</thead>
						<tbody>
							{groups.map((group) => (
								<SavedGroup key={group.key} group={group} now={now} calls={calls} />
							))}
						</tbody>
					</table>
					{hasMore ? (
						<div
							ref={sentinelRef}
							className="flex items-center justify-between gap-3 border-t border-border px-4 py-2 text-sm text-muted tabular-nums"
						>
							<span>
								Showing {numberText(shownCount)} of {numberText(found.length)}
								{partial ? " so far" : ""}
							</span>
							<Button size="sm" variant="ghost" onClick={showMore}>
								Show more
							</Button>
						</div>
					) : null}
				</TableFrame>
			)}
			{/* Its hosts in a dialog of their own: the list's columns are what each snapshot is, not where it is. */}
			<Dialog
				open={hostsShown !== undefined}
				title={hostsShown === undefined ? "Hosts" : `${hostsShown.name}'s hosts`}
				onClose={() => setShowingHosts(undefined)}
			>
				{hostsShown === undefined ? null : (
					<SavedSnapshotHosts key={hostsShown.id} source={source} snapshot={hostsShown} />
				)}
			</Dialog>
			<ConfirmDelete title="Delete saved snapshot?" name={deleting?.name} of={deleting?.id} {...confirm}>
				<p>
					<strong>{deleting?.name}</strong> goes for good. Sandboxes already started from it keep their own disks.
				</p>
			</ConfirmDelete>
		</div>
	);
}
