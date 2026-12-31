// A sandbox's Snapshots and Files tabs: its own history, and the files in a snapshot or in it now.

import { useState } from "react";
import { agoText } from "../primitives/format.ts";
import type { Sandbox, SandboxesSource, SnapshotsSource } from "./compute-model.ts";
import type { SandboxNotice } from "./sandbox-actions.tsx";
import { SandboxHistory } from "./sandbox-history.tsx";
import { type FilesAt, filesRoot, SnapshotFiles } from "./snapshot-files.tsx";

/** Its own history, and the files in one of its snapshots in place. */
export function SnapshotsTab({
	source,
	sandbox,
	now,
	onNotice,
}: {
	source: SnapshotsSource;
	sandbox: Sandbox;
	now: number;
	onNotice: (notice: SandboxNotice | undefined) => void;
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
			<SandboxHistory
				source={source}
				sandbox={sandbox}
				now={now}
				onBrowse={(snap) => setBrowsing({ snapshotId: snap.id, at: {} })}
				say={(text) => onNotice({ level: "info", text })}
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
	onNavigate,
	href,
}: {
	source: SandboxesSource;
	snapshots: SnapshotsSource;
	sandbox: Sandbox;
	now: number;
	at: FilesAt;
	onNavigate: (at: FilesAt) => void;
	href?: (at: FilesAt) => string;
}) {
	const shown = filesShown(sandbox, source);
	const files = source.files;
	// An isolate's files are its /workspace only; a microVM's open at /home/user and go up to /.
	const browse = { at, now, onNavigate, root: filesRoot(sandbox.kind), ...(href === undefined ? {} : { href }) };
	if (shown === "live" && files !== undefined) {
		return (
			<div className="flex min-w-0 flex-col gap-3">
				<SnapshotFiles source={files} snapshotId={sandbox.id} {...browse} />
			</div>
		);
	}
	if (sandbox.snapshot === undefined) {
		return <p className="m-0 text-sm text-muted">No files yet: they show here once it's running.</p>;
	}
	return (
		<div className="flex min-w-0 flex-col gap-3">
			<p className="m-0 text-sm text-muted">
				{sandbox.snapshot.takenAt === undefined
					? "From its snapshot."
					: `From its snapshot ${agoText(sandbox.snapshot.takenAt, now)}.`}
			</p>
			<SnapshotFiles source={snapshots} snapshotId={sandbox.snapshot.id} {...browse} />
		</div>
	);
}
