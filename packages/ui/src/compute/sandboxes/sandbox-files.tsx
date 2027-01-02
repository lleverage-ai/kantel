// A sandbox's Snapshots and Files tabs: its own history, and the files in a snapshot or in it now.

import { useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { agoText } from "../../primitives/format.ts";
import { SnapshotIcon } from "../../primitives/lucide.tsx";
import type { Sandbox, SandboxesSource, SnapshotsSource } from "../compute-model.ts";
import { type FilesAt, filesRoot, SnapshotFiles } from "../snapshots/snapshot-files.tsx";
import { FileUploads, useUploadChanges } from "./file-uploads.tsx";
import type { ForkCalls } from "./sandbox-fork.ts";
import { SandboxHistory } from "./sandbox-history.tsx";
import type { Uploads } from "./uploads.ts";

/** Its own history, and the files in one of its snapshots in place. `onSave` opens Save snapshot, where one can be saved. */
export function SnapshotsTab({
	source,
	sandbox,
	now,
	fork,
	onSave,
}: {
	source: SnapshotsSource;
	sandbox: Sandbox;
	now: number;
	fork: ForkCalls;
	onSave?: (() => void) | undefined;
}) {
	const [browsing, setBrowsing] = useState<{ snapshotId: string; at: FilesAt }>();
	if (browsing !== undefined) {
		return (
			<div className="flex min-w-0 flex-col gap-4">
				<SnapshotFiles
					key={browsing.snapshotId}
					source={source}
					snapshotId={browsing.snapshotId}
					root={filesRoot(sandbox.kind)}
					at={browsing.at}
					now={now}
					backLabel="Back to snapshots"
					onBack={() => setBrowsing(undefined)}
					onNavigate={(at) => setBrowsing({ ...browsing, at })}
				/>
			</div>
		);
	}
	return (
		<div className="flex min-w-0 flex-col gap-4">
			{onSave === undefined ? null : (
				<div className="flex justify-end">
					<Button icon={<SnapshotIcon />} onClick={onSave}>
						Save snapshot
					</Button>
				</div>
			)}
			<SandboxHistory
				source={source}
				sandbox={sandbox}
				now={now}
				onBrowse={(snap) => setBrowsing({ snapshotId: snap.id, at: {} })}
				fork={fork}
			/>
		</div>
	);
}

/**
 * What the Files tab shows: what's in it now while it runs, read from its host; its latest snapshot's files while it's
 * stopped, or nothing before it has one.
 */
export function filesShown(
	sandbox: Pick<Sandbox, "state" | "snapshot" | "unresponsive" | "hostUnreachable">,
	source: Pick<SandboxesSource, "files">,
): "live" | "snapshot" | "none" {
	// One whose guest agent doesn't answer, or whose host isn't connected, can't be read now: its latest snapshot's, as
	// when it's stopped.
	if (
		sandbox.state === "running" &&
		sandbox.unresponsive === undefined &&
		sandbox.hostUnreachable !== true &&
		source.files !== undefined
	) {
		return "live";
	}
	return sandbox.snapshot === undefined ? "none" : "snapshot";
}

/** What's in it now, while it runs; its latest snapshot's files while it's stopped. */
export function FilesTab({
	source,
	snapshots,
	sandbox,
	now,
	at,
	uploads,
	onNavigate,
	href,
}: {
	source: SandboxesSource;
	snapshots: SnapshotsSource;
	sandbox: Sandbox;
	now: number;
	at: FilesAt;
	/** What is on its way into it, which the page keeps. Absent: nothing can be put in it. */
	uploads?: Uploads | undefined;
	onNavigate: (at: FilesAt) => void;
	href?: (at: FilesAt) => string;
}) {
	const shown = filesShown(sandbox, source);
	const files = source.files;
	const changes = useUploadChanges(uploads);
	// An isolate's files are its /workspace only; a microVM's open at /home/user and go up to /.
	const browse = { at, now, onNavigate, root: filesRoot(sandbox.kind), ...(href === undefined ? {} : { href }) };
	// Whatever shows: one that stopped with some on their way says what became of them.
	const coming = uploads === undefined ? null : <FileUploads uploads={uploads} sandboxId={sandbox.id} />;
	if (shown === "live" && files !== undefined) {
		return (
			<div className="flex min-w-0 flex-col gap-between">
				{coming}
				<SnapshotFiles
					source={files}
					snapshotId={sandbox.id}
					live
					onUpload={uploads?.add}
					changed={changes}
					onRead={uploads?.wasRead}
					{...browse}
				/>
			</div>
		);
	}
	if (sandbox.snapshot === undefined) {
		return (
			<div className="flex min-w-0 flex-col gap-3">
				{coming}
				<p className="m-0 text-sm text-muted">Its files show here once it's running.</p>
			</div>
		);
	}
	return (
		<div className="flex min-w-0 flex-col gap-3">
			{coming}
			<p className="m-0 text-sm text-muted">
				{sandbox.snapshot.takenAt === undefined
					? "From its snapshot."
					: `From its snapshot ${agoText(sandbox.snapshot.takenAt, now)}.`}
			</p>
			<SnapshotFiles source={snapshots} snapshotId={sandbox.snapshot.id} {...browse} />
		</div>
	);
}
