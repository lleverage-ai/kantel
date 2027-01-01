// A sandbox's own snapshots, on the Snapshots page and its page's Snapshots tab.

import { agoText, fullTime } from "../../primitives/format.ts";
import { FolderIcon, ForkIcon } from "../../primitives/icons.tsx";
import { useReloadOn } from "../../primitives/load.ts";
import { EllipsisIcon, TrashIcon } from "../../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../../primitives/menu.tsx";
import { EmptyState } from "../../primitives/surface.tsx";
import {
	bytesText,
	HISTORY_TAKEN,
	type Sandbox,
	type SandboxSnapshot,
	type SnapshotReason,
	type SnapshotsSource,
	snapshotLeftText,
} from "../compute-model.ts";
import { ConfirmDelete } from "../confirm-dialog.tsx";
import { ShowMore, useHistory } from "../history.tsx";
import { None, ReadFailed, rowHover, TableFrame, TableSkeleton, table, td, th } from "../parts.tsx";
import { useSnapshotDelete } from "../snapshots/snapshot-delete.ts";
import { type ForkCalls, forkSandbox, unless, useForking, whyNoForkFrom } from "./sandbox-fork.ts";

const SNAPSHOT_REASON_LABELS: Readonly<Record<SnapshotReason, string>> = {
	stop: "Stopped",
	manual: "Manual",
	periodic: "While running",
};

/** One sandbox's history: its own snapshots, newest first, each with Browse files, Fork from this and Delete. Its page's Snapshots tab. */
export function SandboxHistory({
	source,
	sandbox,
	now,
	fill = false,
	onBrowse,
	fork,
}: {
	source: SnapshotsSource;
	sandbox: Sandbox;
	now: number;
	/** The table fills the room its page leaves (TableFrame's `fill`): on Snapshots, not on a sandbox's own tab. */
	fill?: boolean;
	onBrowse: (snap: SandboxSnapshot) => void;
	/** Forks the sandbox from one, and says over the page what that or a delete came to. */
	fork: ForkCalls;
}) {
	const forking = useForking(sandbox.id);
	const read = useHistory(() => source.history(sandbox.id, sandbox.accountId), [source, sandbox.id, sandbox.accountId]);
	const { state, reload } = read;
	// A stop or a save while it's shown adds a snapshot: read the history again.
	useReloadOn(sandbox.snapshot?.id, reload);
	const { left, deleting, ask, confirm } = useSnapshotDelete<SandboxSnapshot>(
		(id) => source.removeSnapshot(id),
		({ takenAt }) => {
			fork.onNotice({ level: "info", text: `Deleted ${sandbox.name}'s snapshot from ${agoText(takenAt, now)}.` });
			reload();
		},
	);

	if (state.status === "error") {
		return (
			<ReadFailed error={state.error} otherwise={`Kantel couldn't read ${sandbox.name}'s history.`} onRetry={reload} />
		);
	}
	if (state.status === "loading") return <TableSkeleton rows={4} />;
	const history = left(state.value);
	if (history.length === 0) {
		// On Snapshots the sandbox's own field says when they are taken, just above.
		return <EmptyState title="No snapshots yet">{fill ? undefined : `${HISTORY_TAKEN}.`}</EmptyState>;
	}
	return (
		<>
			<TableFrame fill={fill}>
				<table className={table}>
					<thead>
						<tr>
							<th className={th} scope="col">
								Taken
							</th>
							<th className={th} scope="col">
								Why
							</th>
							<th className={`${th} text-right`} scope="col">
								Size
							</th>
							<th className={th} scope="col">
								Expires
							</th>
							<th className={th} scope="col">
								<span className="kt-sr-only">Actions</span>
							</th>
						</tr>
					</thead>
					<tbody>
						{history.map((snap) => {
							const entries: MenuEntry[] = [
								{
									kind: "item",
									id: "browse",
									label: "Browse files",
									icon: <FolderIcon size="sm" />,
									onSelect: () => onBrowse(snap),
								},
								{
									kind: "item",
									id: "fork",
									label: forking ? "Forking" : "Fork from this",
									icon: <ForkIcon size="sm" />,
									...(forking ? { disabled: true } : unless(whyNoForkFrom(sandbox))),
									onSelect: () => forkSandbox(fork, sandbox, snap.id),
								},
								{ kind: "separator", id: "sep-delete" },
								{
									kind: "item",
									id: "delete",
									label: "Delete",
									icon: <TrashIcon />,
									danger: true,
									onSelect: () => ask(snap),
								},
							];
							return (
								<tr key={snap.id} className={rowHover} data-snapshot={snap.id}>
									<td className={td}>
										<span className="text-fg" title={fullTime(snap.takenAt)}>
											{agoText(snap.takenAt, now)}
										</span>
									</td>
									<td className={td}>{SNAPSHOT_REASON_LABELS[snap.reason]}</td>
									<td className={`${td} text-right tabular-nums`}>{bytesText(snap.sizeBytes)}</td>
									<td className={`${td} text-muted`}>
										{snapshotLeftText(snap, sandbox.snapshot?.id, now) ?? <None className="text-faint" />}
									</td>
									<td className={`${td} w-0 text-right`}>
										<Menu
											label={`Actions for the snapshot ${agoText(snap.takenAt, now)}`}
											icon={<EllipsisIcon />}
											entries={entries}
											align="end"
										/>
									</td>
								</tr>
							);
						})}
					</tbody>
				</table>
			</TableFrame>
			<ShowMore of={read} />
			<ConfirmDelete title="Delete snapshot?" name={`a snapshot of ${sandbox.name}`} of={deleting?.id} {...confirm}>
				<p>
					{sandbox.name}'s snapshot from {deleting === undefined ? "" : agoText(deleting.takenAt, now)} goes for good.
				</p>
			</ConfirmDelete>
		</>
	);
}
