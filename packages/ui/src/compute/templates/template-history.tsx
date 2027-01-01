// What was built of a template, and each version it has had.

import { agoText, bytesText } from "../../primitives/format.ts";
import { StatusLabel } from "../../primitives/status.tsx";
import { EmptyState, Panel } from "../../primitives/surface.tsx";
import type { Status } from "../../tokens/tokens.ts";
import {
	startsNewSandboxes,
	type Template,
	type TemplateSnapshot,
	type TemplateSnapshotState,
	type TemplateVersion,
} from "../compute-model.ts";
import { cellMono, cellSub, SectionHeading, TableFrame, table, td, th } from "../parts.tsx";
import { resourcesText, waitsForImage } from "./template-summary.ts";
import { bootsText, shortDigest } from "./template-words.ts";

const SNAPSHOT_STATUS: Readonly<Record<TemplateSnapshotState, { status: Status; label: string }>> = {
	queued: { status: "idle", label: "Queued" },
	building: { status: "working", label: "Building" },
	ready: { status: "done", label: "Ready" },
	stale: { status: "approval", label: "Stale, in use" },
	failed: { status: "error", label: "Failed" },
	discarded: { status: "idle", label: "Discarded" },
};

/** A stale entry of an older version: kept in the cache, but no new sandbox starts from it. */
const STALE_UNUSED: { status: Status; label: string } = { status: "idle", label: "Stale, not used" };

/** The snapshots its new sandboxes start from, or have, without those discarded. */
export function SnapshotCache({
	template,
	snapshots,
	now,
}: {
	template: Template;
	snapshots: readonly TemplateSnapshot[];
	now: number;
}) {
	const live = snapshots.filter((entry) => entry.state !== "discarded");
	return (
		<section className="flex flex-col gap-3" aria-labelledby="template-snapshots">
			<SectionHeading id="template-snapshots" title="Snapshot cache" />
			<p className="m-0 max-w-content text-sm text-muted">
				Rebuilt when the version, size, base image or host changes.
			</p>
			{live.length === 0 ? (
				<Panel>
					<EmptyState title="Nothing built">
						{waitsForImage(template)
							? "New sandboxes can't start from it until its image is built."
							: "New sandboxes boot the image fresh until a snapshot is ready."}
					</EmptyState>
				</Panel>
			) : (
				<SnapshotTable template={template} snapshots={live} now={now} />
			)}
		</section>
	);
}

function SnapshotTable({
	template,
	snapshots,
	now,
}: {
	template: Pick<Template, "version">;
	snapshots: readonly TemplateSnapshot[];
	now: number;
}) {
	return (
		<TableFrame>
			<table className={table}>
				<thead>
					<tr>
						<th className={th} scope="col">
							State
						</th>
						<th className={th} scope="col">
							Version
						</th>
						<th className={th} scope="col">
							Image
						</th>
						<th className={th} scope="col">
							Kernel, Firecracker
						</th>
						<th className={th} scope="col">
							vCPUs
						</th>
						<th className={th} scope="col">
							Host
						</th>
						<th className={th} scope="col">
							Built
						</th>
					</tr>
				</thead>
				<tbody>
					{snapshots.map((entry) => {
						const { status, label } =
							entry.state === "stale" && !startsNewSandboxes(template, entry)
								? STALE_UNUSED
								: SNAPSHOT_STATUS[entry.state];
						return (
							<tr key={entry.id} data-template-snapshot={entry.id}>
								<td className={td}>
									<StatusLabel status={status}>{label}</StatusLabel>
									<span className={`${cellSub} font-mono`} title={entry.keyHash}>
										{entry.id}
									</span>
								</td>
								<td className={`${td} tabular-nums`}>v{entry.version}</td>
								<td className={td}>{snapshotImageCell(entry)}</td>
								<td className={td}>
									<span className={cellMono}>
										{entry.key.kernel}, {entry.key.firecracker}
									</span>
								</td>
								<td className={`${td} tabular-nums`}>{entry.key.vcpus}</td>
								<td className={td}>
									<span className={cellMono}>{entry.hostId ?? "–"}</span>
								</td>
								<td className={td}>
									{entry.readyAt === undefined ? (
										<span className="text-muted">
											{entry.state === "failed" ? "Failed" : "Started"} {agoText(entry.startedAt, now)}
										</span>
									) : (
										<span>{agoText(entry.readyAt, now)}</span>
									)}
									{entry.sizeBytes === undefined ? null : <span className={cellSub}>{bytesText(entry.sizeBytes)}</span>}
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</TableFrame>
	);
}

/** A cache entry's image: its base's digest and channel, or its custom image's built digest and where it came from. */
function snapshotImageCell(entry: TemplateSnapshot) {
	const from = entry.builtFrom;
	if (from.source === "dockerfile" || from.source === "image") {
		const digest = entry.key.imageDigest ?? from.imageDigest;
		return (
			<>
				<span className={cellMono}>{digest === undefined ? "Not built yet" : shortDigest(digest)}</span>
				<span className={`${cellSub} max-w-(--kt-card-width) truncate`}>
					{from.source === "dockerfile"
						? `Dockerfile ${shortDigest(from.dockerfileDigest ?? "")}`
						: (from.imageRef ?? "Image reference")}
				</span>
			</>
		);
	}
	return (
		<>
			<span className={cellMono}>{shortDigest(entry.key.baseDigest)}</span>
			<span className={cellSub}>{from.pinned ? "pinned" : `${from.channel ?? ""} channel`}</span>
		</>
	);
}

export function VersionTable({ versions, now }: { versions: readonly TemplateVersion[]; now: number }) {
	return (
		<TableFrame>
			<table className={table}>
				<thead>
					<tr>
						<th className={th} scope="col">
							Version
						</th>
						<th className={th} scope="col">
							Image
						</th>
						<th className={th} scope="col">
							Size
						</th>
						<th className={th} scope="col">
							Made
						</th>
					</tr>
				</thead>
				<tbody>
					{versions.map((entry) => (
						<tr key={entry.version}>
							<td className={`${td} tabular-nums`}>v{entry.version}</td>
							<td className={td}>
								<span className="block max-w-(--kt-card-width) truncate font-mono text-code">
									{bootsText(entry.spec)}
								</span>
								{entry.spec.image.kind === "dockerfile" ? (
									<span className={cellSub}>Dockerfile on its base</span>
								) : null}
							</td>
							<td className={`${td} tabular-nums`}>{resourcesText(entry.spec)}</td>
							<td className={td}>
								{agoText(entry.createdAt, now)}
								{entry.by === undefined ? null : <span className={cellSub}>by {entry.by}</span>}
							</td>
						</tr>
					))}
				</tbody>
			</table>
		</TableFrame>
	);
}
