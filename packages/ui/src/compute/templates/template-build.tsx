// A template's build: how it is, and what new sandboxes start from now.

import { agoText, plural } from "../../primitives/format.ts";
import { Badge } from "../../primitives/status.tsx";
import { Field, FieldList, Notice, Panel } from "../../primitives/surface.tsx";
import { startingSnapshot, type Template } from "../compute-model.ts";
import { cellMono } from "../parts.tsx";
import { BuildStatus } from "./template-status.tsx";
import { waitsForImage } from "./template-summary.ts";
import { behindText, builtFromText, freshnessText, shortDigest } from "./template-words.ts";

export function BuildPanel({ template, now }: { template: Template; now: number }) {
	const { spec, build } = template;
	const start = startingSnapshot(template);
	const behind = behindText(template);
	return (
		<Panel header={<span className="font-medium text-fg">Build</span>} footer={freshnessText(template, now)}>
			<FieldList>
				<Field label="Status" extra={behind === undefined ? undefined : <Badge tone="approval">{behind}</Badge>}>
					<BuildStatus build={build} />
				</Field>
				<Field label="New sandboxes">
					{start === undefined
						? waitsForImage(template)
							? "None yet: they wait for its image to build"
							: "Boot the image and run its setup (a fresh boot)"
						: `Restore v${start.version}'s snapshot on ${start.hostId ?? "its host"}`}
				</Field>
				{start === undefined ? null : (
					<Field label="Built from">
						<span className={cellMono}>{builtFromText(start)}</span>
						<span className="text-muted">
							{" "}
							with kernel {start.key.kernel} and Firecracker {start.key.firecracker}
						</span>
					</Field>
				)}
				{build.building === undefined || build.state === "failed" ? null : (
					<Field label="Building">
						v{build.building.version}, started {agoText(build.building.startedAt, now)}
					</Field>
				)}
			</FieldList>
			{build.behind === undefined || build.behind.releases === 0 ? null : (
				<Notice announce={false} level="warning">
					The base is pinned to {shortDigest(spec.base.digest ?? "")}. Its channel has published{" "}
					{plural(build.behind.releases, "release")} since, the first {agoText(build.behind.since, now)}; the latest is{" "}
					{shortDigest(build.behind.latestDigest)}. Edit the template to follow the channel or pin the new digest.
				</Notice>
			)}
			{build.state !== "failed" ? null : (
				<Notice announce={false} level="error">
					<span className="block">The build of v{build.building?.version ?? template.version} failed.</span>
					{build.error === undefined ? null : (
						<pre className="m-0 mt-1 overflow-x-auto font-mono text-code leading-normal whitespace-pre-wrap text-muted">
							{build.error}
						</pre>
					)}
				</Notice>
			)}
		</Panel>
	);
}
