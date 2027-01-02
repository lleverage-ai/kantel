// The Snapshots page (compute console, experimental): an account's saved snapshots, each sandbox's own history, and
// the files in any of them. Saved snapshots have a name, stay until deleted, and new sandboxes start from them; a
// sandbox's history is taken when it stops, or when asked for, and each is kept for a while. Every call goes through
// the `SnapshotsSource` the host binds; stories bind it to fixtures. The view is plain state the host can mirror in its
// address (`view` and `onViewChange`), as the Environments page's is.

import { type ReactNode, useCallback, useState } from "react";
import { useNow } from "../../primitives/clock.ts";
import { SegmentedControl, SelectField } from "../../primitives/controls.tsx";
import { PageHeader } from "../../primitives/form-layout.tsx";
import { agoText } from "../../primitives/format.ts";
import { useLoad } from "../../primitives/load.ts";
import { Skeleton } from "../../primitives/spinner.tsx";
import { EmptyState } from "../../primitives/surface.tsx";
import { ActionNotice } from "../action-notice.tsx";
import {
	type ComputeAccount,
	type ComputeSource,
	HISTORY_TAKEN,
	type Sandbox,
	type SandboxesSource,
	type SandboxKind,
	type SandboxSnapshot,
	type SavedSnapshot,
	type SnapshotsSource,
} from "../compute-model.ts";
import { computePage, ReadFailed, TableSkeleton } from "../parts.tsx";
import type { SandboxNotice } from "../sandboxes/sandbox-actions.tsx";
import type { ForkCalls } from "../sandboxes/sandbox-fork.ts";
import { SandboxHistory } from "../sandboxes/sandbox-history.tsx";
import { SavedList } from "./saved-snapshots.tsx";
import { type FilesAt, filesRoot, SnapshotFiles } from "./snapshot-files.tsx";

/** The files view at another place in the same snapshot. */
const filesView = (view: FilesView, at: FilesAt): SnapshotsView => {
	const { file: _file, path: _path, ...rest } = view;
	return {
		...rest,
		...(at.path === undefined ? {} : { path: at.path }),
		...(at.file === undefined ? {} : { file: at.file }),
	};
};

type FilesView = Extract<SnapshotsView, { name: "files" }>;

/** Where the page is: the saved snapshots, one sandbox's history, or the files in a snapshot. */
export type SnapshotsView =
	| { readonly name: "saved" }
	| { readonly name: "sandbox"; readonly sandboxId?: string }
	| {
			readonly name: "files";
			readonly snapshotId: string;
			/**
			 * The heading over the files: a saved snapshot's name, or a sandbox's and when it was taken. None where it isn't
			 * known (the page opened from a link to the files).
			 */
			readonly label?: string;
			/**
			 * The kind of sandbox it's of, which says where its files start (an isolate's at /workspace). Asked of the source
			 * where it isn't known (the page opened from a link to the files).
			 */
			readonly kind?: SandboxKind;
			/** The open folder from the filesystem's root ("" is /); where its files start when absent. */
			readonly path?: string;
			/** The file open in that folder's preview. */
			readonly file?: string;
			/** Where the back button goes; the saved snapshots when absent. */
			readonly back?: SnapshotsView;
	  };

export interface SnapshotsPageProps {
	readonly source: SnapshotsSource;
	/** The account's sandboxes, to pick whose history to show, and to fork one from it. */
	readonly sandboxes: Pick<SandboxesSource, "list" | "fork">;
	/** A sandbox's page, to link a fork's from its notice. */
	readonly sandboxHref?: ForkCalls["sandboxHref"];
	readonly account: ComputeAccount;
	/** A fixed time, for stories. */
	readonly now?: number;
	readonly view?: SnapshotsView;
	readonly onViewChange?: (view: SnapshotsView) => void;
	/** Where to start, when the page keeps its own view. */
	readonly initialView?: SnapshotsView;
	/** Starts a new sandbox from a saved snapshot; without it the menu doesn't offer one. */
	readonly onStartFrom?: (saved: SavedSnapshot) => void;
	/** The address of a view, so a snapshot's folders and files are links. */
	readonly viewHref?: (view: SnapshotsView) => string;
	/** A saved snapshot whose hosts show when the page opens: for a story. */
	readonly hostsOf?: string;
	/** What the saved snapshots are searched for when the page opens: for a story. */
	readonly initialSearch?: string;
	/** A phone. */
	readonly narrow?: boolean;
}

/**
 * The files of a snapshot whose kind of sandbox a link didn't say, once the source says: until then a line's skeleton,
 * and where it can't, the whole snapshot from its root.
 */
function KindOf({
	source,
	snapshotId,
	children,
}: {
	source: SnapshotsSource;
	snapshotId: string;
	children: (kind: SandboxKind | undefined) => ReactNode;
}) {
	const { state } = useLoad(() => source.kindOf?.(snapshotId) ?? Promise.resolve(undefined), [source, snapshotId]);
	if (state.status === "loading") return <Skeleton width="40%" />;
	return children(state.status === "ready" ? state.value : undefined);
}

const TABS: readonly { value: "saved" | "sandbox"; label: string }[] = [
	{ value: "saved", label: "Saved" },
	{ value: "sandbox", label: "By sandbox" },
];

const backLabel = (back: SnapshotsView): string =>
	back.name === "saved"
		? "Back to saved snapshots"
		: back.name === "sandbox"
			? "Back to history"
			: `Back to ${back.label ?? "the snapshot"}`;

export function SnapshotsPage({
	source,
	sandboxes,
	sandboxHref,
	account,
	now: fixedNow,
	view: controlled,
	onViewChange,
	initialView = { name: "saved" },
	onStartFrom,
	viewHref,
	hostsOf,
	initialSearch = "",
	narrow = false,
}: SnapshotsPageProps) {
	const [search, setSearch] = useState(initialSearch);
	const [own, setOwn] = useState<SnapshotsView>(initialView);
	const view = controlled ?? own;
	const go = useCallback(
		(next: SnapshotsView) => {
			setOwn(next);
			onViewChange?.(next);
		},
		[onViewChange],
	);
	const [notice, setNotice] = useState<SandboxNotice>();
	// Not the time of each render, which would redraw every memoised snapshot row on every search keystroke.
	const clock = useNow(30_000, fixedNow === undefined);
	const now = fixedNow ?? clock;

	if (view.name === "files") {
		const back = view.back ?? { name: "saved" };
		const files = (kind: SandboxKind | undefined) => (
			<SnapshotFiles
				key={view.snapshotId}
				source={source}
				snapshotId={view.snapshotId}
				root={filesRoot(kind)}
				{...(view.label === undefined ? {} : { label: view.label })}
				at={{
					...(view.path === undefined ? {} : { path: view.path }),
					...(view.file === undefined ? {} : { file: view.file }),
				}}
				now={now}
				backLabel={backLabel(back)}
				onBack={() => go(back)}
				onNavigate={(at) => go(filesView(view, at))}
				{...(viewHref === undefined ? {} : { href: (at: FilesAt) => viewHref(filesView(view, at)) })}
			/>
		);
		return (
			<div className={computePage}>
				{view.kind !== undefined || source.kindOf === undefined ? (
					files(view.kind)
				) : (
					<KindOf source={source} snapshotId={view.snapshotId}>
						{files}
					</KindOf>
				)}
			</div>
		);
	}

	const browse = (snapshotId: string, label: string, kind: SandboxKind) =>
		go({ name: "files", snapshotId, label, kind, back: view });
	return (
		<div className={computePage}>
			<PageHeader title="Snapshots" />
			{notice === undefined ? null : <ActionNotice notice={notice} onDismiss={() => setNotice(undefined)} />}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<SegmentedControl
					label="Show snapshots"
					options={TABS}
					value={view.name}
					onChange={(tab) => {
						setNotice(undefined);
						go(tab === "saved" ? { name: "saved" } : { name: "sandbox" });
					}}
				/>
			</div>
			{view.name === "saved" ? (
				<SavedList
					source={source}
					account={account}
					now={now}
					{...(onStartFrom === undefined ? {} : { onStartFrom })}
					{...(hostsOf === undefined ? {} : { hostsOf })}
					onBrowse={(saved) => browse(saved.id, saved.name, saved.kind)}
					say={(text) => setNotice({ level: "info", text })}
					search={search}
					onSearch={setSearch}
					narrow={narrow}
				/>
			) : (
				<BySandbox
					source={source}
					sandboxes={sandboxes}
					account={account}
					sandboxId={view.sandboxId}
					now={now}
					onPick={(sandboxId) => go({ name: "sandbox", sandboxId })}
					onBrowse={(box, snap) => browse(snap.id, `${box.name}, ${agoText(snap.takenAt, now)}`, box.kind)}
					fork={{ source: sandboxes, onNotice: setNotice, sandboxHref }}
				/>
			)}
		</div>
	);
}

function BySandbox({
	source,
	sandboxes,
	account,
	sandboxId,
	now,
	onPick,
	onBrowse,
	fork,
}: {
	source: SnapshotsSource;
	sandboxes: SnapshotsPageProps["sandboxes"];
	account: ComputeAccount;
	sandboxId: string | undefined;
	now: number;
	onPick: (sandboxId: string) => void;
	onBrowse: (box: Sandbox, snap: SandboxSnapshot) => void;
	fork: ForkCalls;
}) {
	const { state, reload } = useLoad<readonly Sandbox[]>(
		(show) => sandboxes.list(account.id, show),
		[sandboxes, account.id],
	);
	if (state.status === "error") {
		return <ReadFailed error={state.error} otherwise="Kantel couldn't read the sandboxes." onRetry={reload} />;
	}
	if (state.status === "loading") return <TableSkeleton rows={4} />;
	const list = state.value;
	const chosen = list.find((box) => box.id === sandboxId) ?? list.find((box) => box.snapshot !== undefined) ?? list[0];
	if (chosen === undefined) {
		return (
			<EmptyState title="No sandboxes yet">
				Each sandbox's own snapshots show here: Kantel takes one when it stops.
			</EmptyState>
		);
	}
	return (
		<>
			<div className="max-w-(--kt-card-width)">
				<SelectField
					label="Sandbox"
					hint={`${HISTORY_TAKEN}.`}
					value={chosen.id}
					onChange={(event) => onPick(event.currentTarget.value)}
					options={list.map((box) => ({
						value: box.id,
						label: box.snapshot === undefined ? `${box.name} (no snapshots)` : box.name,
					}))}
				/>
			</div>
			<SandboxHistory
				key={chosen.id}
				source={source}
				sandbox={chosen}
				now={now}
				fill
				onBrowse={(snap) => onBrowse(chosen, snap)}
				fork={fork}
			/>
		</>
	);
}

/**
 * The Snapshots page, with a snapshot's files in the address (`?snapshot=ssn_1&path=/home/user&file=notes.md`), so Back,
 * Forward and links reach them. The saved list and a sandbox's history are the page's own, under `/snapshots[/<id>]`.
 */
export function SnapshotsRoute({
	source,
	account,
	sandboxId,
	snapshot,
	at,
	href,
	sandboxHref,
	newFromHref,
	navigate,
	narrow,
	timing,
}: {
	source: ComputeSource;
	account: ComputeAccount;
	/** The sandbox whose history the address is of. */
	sandboxId: string | undefined;
	/** The snapshot whose files the address is of, and where in them; empty for none. */
	snapshot: string;
	at: FilesAt;
	/** The address of the saved list, or a sandbox's history, with a snapshot's files open over it when given. */
	href: (sandboxId: string | undefined, at: FilesAt, snapshot?: string) => string;
	sandboxHref: (sandboxId: string) => string;
	/** The address of New sandbox from a snapshot. */
	newFromHref: (snapshotId: string) => string;
	navigate: (path: string) => void;
	narrow: boolean;
	timing: { readonly now?: number };
}) {
	const listed: SnapshotsView = sandboxId === undefined ? { name: "saved" } : { name: "sandbox", sandboxId };
	const [list, setList] = useState<SnapshotsView>(listed);
	// What each snapshot was called where it was opened, for its heading; a link to its files has none.
	const [labels] = useState(() => new Map<string, string>());
	// And the kind of sandbox it's of, which says where its files start; the page asks for it where a link doesn't say.
	const [kinds] = useState(() => new Map<string, SandboxKind>());
	const label = labels.get(snapshot);
	const kind = kinds.get(snapshot);
	const view: SnapshotsView =
		snapshot === ""
			? list
			: {
					name: "files",
					snapshotId: snapshot,
					...(label === undefined ? {} : { label }),
					...(kind === undefined ? {} : { kind }),
					...(at.path === undefined ? {} : { path: at.path }),
					...(at.file === undefined ? {} : { file: at.file }),
					back: list,
				};
	const page = list.name === "sandbox" && list.sandboxId !== undefined ? list.sandboxId : undefined;
	const hrefOf = (next: SnapshotsView): string => {
		if (next.name !== "files") return href(page, {});
		const place = {
			...(next.path === undefined ? {} : { path: next.path }),
			...(next.file === undefined ? {} : { file: next.file }),
		};
		return href(page, place, next.snapshotId);
	};
	return (
		<SnapshotsPage
			source={source.snapshots}
			sandboxes={source.sandboxes}
			sandboxHref={sandboxHref}
			account={account}
			view={view}
			narrow={narrow}
			onViewChange={(next) => {
				if (next.name === "files") {
					if (next.label !== undefined) labels.set(next.snapshotId, next.label);
					if (next.kind !== undefined) kinds.set(next.snapshotId, next.kind);
					navigate(hrefOf(next));
					return;
				}
				setList(next);
				if (snapshot !== "") navigate(hrefOf(next));
			}}
			viewHref={hrefOf}
			onStartFrom={({ id }) => navigate(newFromHref(id))}
			{...timing}
		/>
	);
}
