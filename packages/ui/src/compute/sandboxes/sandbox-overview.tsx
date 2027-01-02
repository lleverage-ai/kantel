// A sandbox's Overview: the ways in, its environments, how it's doing, and what it is.

import { CopyButton } from "../../primitives/controls.tsx";
import { agoText, compactAge } from "../../primitives/format.ts";
import { CheckIcon, MinusCircleIcon } from "../../primitives/icons.tsx";
import {
	costText,
	type Environment,
	type HostingMode,
	SANDBOX_KIND_LABELS,
	type Sandbox,
	type SandboxesSource,
	type SandboxFeature,
	type SandboxImage,
	sandboxScreen,
	sandboxSpec,
	sandboxStep,
	showsCpu,
	sizeText,
} from "../compute-model.ts";
import {
	gbBytes,
	lineOf,
	ofGb,
	seriesOf,
	USAGE_KEEP_MS,
	usageText,
	useLastReading,
	useLiveUsage,
} from "../live-usage.ts";
import { SectionHeading, UsageGraph } from "../parts.tsx";
import { BaseOutdatedBadge, behindText } from "../templates/base-outdated.tsx";
import type { SandboxNotice } from "./sandbox-actions.tsx";
import { SandboxEnvironments } from "./sandbox-environments.tsx";
import { SandboxMounts } from "./sandbox-mounts.tsx";
import { listsPorts, SandboxPorts } from "./sandbox-ports.tsx";
import { SandboxSsh } from "./sandbox-ssh.tsx";
import { hasWaysIn, isReachable } from "./sandbox-view.ts";

const dt = "text-muted";
const dd = "m-0 min-w-0 text-fg";

/** What it is: its ID, size, base, latest snapshot, who made it and where it runs. */
function Details({ sandbox, hosting, now }: { sandbox: Sandbox; hosting: HostingMode; now: number }) {
	const spec = sandboxSpec(sandbox);
	const created = compactAge(sandbox.createdAt, now);
	return (
		<section className="flex min-w-0 flex-col gap-3" aria-labelledby="sandbox-details">
			<SectionHeading id="sandbox-details" title="Details" />
			<dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-6 gap-y-2.5 text-sm">
				<dt className={dt}>ID</dt>
				<dd className={`${dd} flex items-center gap-1`}>
					<span className="truncate font-mono text-code">{sandbox.id}</span>
					<CopyButton text={sandbox.id} iconOnly size="xs" variant="ghost" label="Copy ID" />
				</dd>
				<dt className={dt}>Type</dt>
				<dd className={dd}>{SANDBOX_KIND_LABELS[sandbox.kind]}</dd>
				<dt className={dt}>Size</dt>
				<dd className={dd}>
					{sizeText(spec)}
					{spec?.diskGb !== undefined && spec.diskGb > 0 ? `, ${spec.diskGb} GB disk` : ""}
				</dd>
				{sandbox.base === undefined ? null : (
					<>
						<dt className={dt}>Base</dt>
						<dd className={`${dd} flex flex-wrap items-center gap-x-2 gap-y-1`}>
							<span className="truncate font-mono text-code" title={sandbox.base.image}>
								{sandbox.base.version ?? sandbox.base.image}
							</span>
							<BaseOutdatedBadge base={sandbox.base} now={now} />
							{sandbox.base.outdated && sandbox.base.behind !== undefined ? (
								<span className="text-muted">{behindText(sandbox.base.behind)}</span>
							) : null}
						</dd>
					</>
				)}
				{sandbox.snapshot === undefined ? null : (
					<>
						<dt className={dt}>Snapshot</dt>
						<dd className={dd}>
							{sandbox.snapshot.takenAt === undefined ? "Saved" : agoText(sandbox.snapshot.takenAt, now)}
						</dd>
					</>
				)}
				<dt className={dt}>Created</dt>
				<dd className={dd}>
					{created === "now" ? "Just now" : `${created} ago`}
					{sandbox.createdBy === "" ? "" : ` by ${sandbox.createdBy}`}
				</dd>
				{hosting === "hosted" && sandbox.costCents !== undefined ? (
					<>
						<dt className={dt}>Cost</dt>
						<dd className={dd}>{costText(sandbox.costCents)} this period</dd>
					</>
				) : null}
				{sandbox.hostId === undefined ? null : (
					<>
						<dt className={dt}>Host</dt>
						{sandbox.hostName === undefined ? (
							<dd className={`${dd} truncate font-mono text-code`}>{sandbox.hostId}</dd>
						) : (
							<dd className={`${dd} flex min-w-0 flex-wrap items-baseline gap-x-2`}>
								<span className="truncate">{sandbox.hostName}</span>
								<span className="truncate font-mono text-code text-muted">{sandbox.hostId}</span>
							</dd>
						)}
					</>
				)}
			</dl>
		</section>
	);
}

/** Why there's no way in, when there isn't one. */
function noWayInText(sandbox: Sandbox): string | undefined {
	if (isReachable(sandbox)) return undefined;
	const screen = sandbox.kind === "isolate" ? undefined : sandboxScreen(sandbox);
	const ways = sandbox.kind === "isolate" ? "its shell" : screen === undefined ? "SSH" : `its ${screen} and SSH`;
	if (sandbox.hostUnreachable === true)
		return `${ways.replace("its", "Its")} ${screen === undefined ? "is" : "are"} back once its host reconnects.`;
	if (sandbox.state === "running") return `Recover it to use ${ways}.`;
	return sandboxStep(sandbox).first === "resume" ? `Resume it to use ${ways}.` : undefined;
}

export function Overview({
	source,
	sandbox,
	hosting,
	now,
	narrow,
	onNotice,
	onChanged,
	runHere,
	environmentHref,
	environments,
}: {
	source: SandboxesSource;
	sandbox: Sandbox;
	hosting: HostingMode;
	now: number;
	narrow: boolean;
	onNotice: (notice: SandboxNotice | undefined) => void;
	/** After a change to its environments: the sandbox is read again. */
	onChanged: () => void;
	/** The Run box in its Logs: its address, and going there. */
	runHere: { readonly href: string; readonly onOpen: () => void };
	environmentHref?: (environmentId: string) => string;
	/** Its account's environments, for Attach. */
	environments?: () => Promise<readonly Environment[]>;
}) {
	const windows = hasWaysIn(sandbox);
	const runs = source.runCommand !== undefined && sandbox.noCommands !== true;
	// No screen is shown here, so nothing streams until Desktop (or Browser) opens one in a tab of its own.
	const ssh = isReachable(sandbox) ? (
		<SandboxSsh source={source} sandbox={sandbox} now={now} runHere={runs ? runHere : undefined} />
	) : null;

	const usage = showsCpu(sandbox) ? <Usage source={source} sandbox={sandbox} /> : null;
	const image = sandbox.image === undefined ? null : <ImageSection image={sandbox.image} />;

	const envSection =
		// A lost one's can't be changed; the header names them.
		source.environments === undefined || sandbox.state === "lost" ? null : (
			<SandboxEnvironments
				source={source.environments}
				sandboxId={sandbox.id}
				state={sandbox.state}
				// Read again when it starts or stops (a start sets up what was pending), seen or missed, and when they change
				// elsewhere.
				refreshKey={`${sandbox.state} ${sandbox.startedAt} ${(sandbox.environments ?? []).map((env) => env.id).join(" ")}`}
				onChanged={onChanged}
				onNotice={onNotice}
				{...(environments === undefined ? {} : { available: environments })}
				{...(environmentHref === undefined ? {} : { environmentHref })}
			/>
		);

	// Its read-only mounts (experimental), only where it has any.
	const mounts =
		sandbox.mounts === undefined || sandbox.mounts.length === 0 ? null : <SandboxMounts mounts={sandbox.mounts} />;

	const portsSection =
		// A port's URL reaches a running microVM only.
		windows && listsPorts(source) ? <SandboxPorts source={source} sandboxId={sandbox.id} onNotice={onNotice} /> : null;

	const hint = noWayInText(sandbox);

	// A lost one has only its details: nothing for a second column.
	if (narrow || sandbox.state === "lost") {
		return (
			<div className="flex min-w-0 flex-col gap-8">
				{hint === undefined ? null : <p className="m-0 text-sm text-muted">{hint}</p>}
				{/* The way in first, as on a wide screen, then how it's doing. */}
				{ssh}
				{portsSection}
				{usage}
				{envSection}
				{image}
				<Details sandbox={sandbox} hosting={hosting} now={now} />
				{mounts}
			</div>
		);
	}
	return (
		<div className="grid min-w-0 items-start gap-10 xl:grid-cols-[minmax(0,1fr)_var(--kt-popover-width)]">
			<div className="flex min-w-0 flex-col gap-8">
				{ssh}
				{portsSection}
				{hint === undefined ? null : <p className="m-0 text-sm text-muted">{hint}</p>}
				{envSection}
			</div>
			<aside className="flex min-w-0 flex-col gap-8">
				{usage}
				{image}
				<Details sandbox={sandbox} hosting={hosting} now={now} />
				{mounts}
			</aside>
		</div>
	);
}

/** One feature's row: a check and what was found, or a dash and why it's missing. */
function FeatureRow({ label, feature }: { label: string; feature: SandboxFeature }) {
	return (
		<li className="flex min-w-0 items-start gap-2">
			<span className={`mt-0.5 flex-none ${feature.available ? "text-success" : "text-faint"}`} aria-hidden="true">
				{feature.available ? <CheckIcon size="sm" /> : <MinusCircleIcon size="sm" />}
			</span>
			<span className="flex min-w-0 flex-col">
				<span className={feature.available ? "text-fg" : "text-muted"}>
					{label}
					<span className="kt-sr-only">{feature.available ? ": yes" : ": no"}</span>
				</span>
				{feature.available ? (
					feature.detail === undefined ? null : (
						<span className="truncate text-muted text-xs" title={feature.detail}>
							{feature.detail}
						</span>
					)
				) : (
					<span className="text-muted text-xs">{feature.reason}</span>
				)}
			</span>
		</li>
	);
}

const LIBC_LABELS: Readonly<Record<SandboxImage["libc"], string>> = {
	glibc: "glibc",
	musl: "musl",
	none: "None (static)",
};

/**
 * What its image has, as its guest agent found it: the OS, and the desktop, browser, Docker and nested virtualisation,
 * each there or plainly missing, so nothing the image lacks is offered as a button that fails.
 */
export function ImageSection({ image }: { image: SandboxImage }) {
	const kvm: SandboxFeature = image.kvm
		? { available: true, detail: "/dev/kvm" }
		: { available: false, reason: "Not on this host" };
	return (
		<section className="flex min-w-0 flex-col gap-3" aria-labelledby="sandbox-image">
			<SectionHeading id="sandbox-image" title="Image" />
			<dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-6 gap-y-2.5 text-sm">
				<dt className={dt}>OS</dt>
				<dd className={`${dd} truncate`} title={image.os}>
					{image.os}
				</dd>
				<dt className={dt}>Architecture</dt>
				<dd className={`${dd} font-mono text-code`}>{image.arch}</dd>
				<dt className={dt}>C library</dt>
				<dd className={dd}>{LIBC_LABELS[image.libc]}</dd>
				<dt className={dt}>Agent</dt>
				<dd className={dd}>
					{image.injected ? "Added by Kantel" : "In the image"}
					<span className="text-muted">, {image.agentVersion}</span>
				</dd>
			</dl>
			<ul className="m-0 flex list-none flex-col gap-2.5 p-0 text-sm" aria-label="What the image has">
				<FeatureRow label="Desktop" feature={image.desktop} />
				<FeatureRow label="Browser" feature={image.browser} />
				<FeatureRow label="Docker" feature={image.docker} />
				<FeatureRow label="Nested virtualisation" feature={kvm} />
			</ul>
		</section>
	);
}

/** The live graphs' edges: they span the last ten minutes. */
const GRAPH_ENDS = ["10m ago", "Now"] as const;

/**
 * Its CPU and its memory against its limit as live graphs over the last 10 minutes, read again every few seconds while
 * the page is visible, and its disk where the host says. Once its readings stop (its host is away), the graphs say
 * when the last one was. Without a live source, the CPU line is its recent CPU as listed.
 */
function Usage({ source, sandbox }: { source: SandboxesSource; sandbox: Sandbox }) {
	const live = useLiveUsage(sandbox.state === "error" ? undefined : source.usageSeries, sandbox.id, {
		accountId: sandbox.accountId,
	});
	const series = seriesOf(live);
	const loading = live.status === "loading";
	const last = useLastReading(series);
	const ends = last === undefined ? GRAPH_ENDS : ([last.from, last.at] as const);
	const spec = sandboxSpec(sandbox);
	const liveCpu = lineOf(series, (point) => point.cpu, USAGE_KEEP_MS);
	const liveMemory = lineOf(series, (point) => point.memUsedBytes, USAGE_KEEP_MS);
	// Without a live source, its recent CPU as listed, untimed.
	const cpu = series !== undefined ? liveCpu.values : live.status === "off" ? sandbox.usage : [];
	const memory = liveMemory.values;
	// Its memory as its machine says, else what it was given; neither while it starts with no shape known.
	const limit = series?.memLimitBytes ?? (spec === undefined ? undefined : gbBytes(spec.memoryGb));
	const latestCpu = cpu.at(-1);
	const latestMemory = memory.at(-1);
	const memoryNow =
		latestMemory === undefined ? undefined : limit === undefined ? usageText(latestMemory) : ofGb(latestMemory, limit);
	const peak = Math.round(Math.max(0, ...cpu) * 100);
	const span =
		series === undefined
			? "lately"
			: last === undefined
				? "over the last 10 minutes"
				: `over the 10 minutes to its last reading, ${last.at}`;
	const diskBytes = lineOf(series, (point) => point.diskUsedBytes, USAGE_KEEP_MS).values.at(-1);
	const diskGb = diskBytes === undefined ? undefined : Math.round((diskBytes / gbBytes(1)) * 10) / 10;
	const meter = (label: string, used: number, total: number) => (
		<div className="flex flex-col gap-1.5">
			<div className="flex justify-between gap-3">
				<span className="text-muted">{label}</span>
				<span className="tabular-nums">
					{used} of {total} GB
				</span>
			</div>
			<span className="block h-1 overflow-hidden rounded-mark bg-active" aria-hidden="true">
				<span
					className="block h-full rounded-mark bg-muted"
					style={{ width: `${Math.min(100, Math.round((used / Math.max(total, 1)) * 100))}%` }}
				/>
			</span>
		</div>
	);
	return (
		<section className="flex min-w-0 flex-col gap-3" aria-labelledby="sandbox-usage">
			<SectionHeading
				id="sandbox-usage"
				title="Usage"
				actions={
					<span className="text-xs text-muted">
						{live.status === "off" ? "Recent" : last === undefined ? "Last 10 minutes" : `Last reading ${last.at}`}
					</span>
				}
			/>
			<div className="flex flex-col gap-4 text-sm">
				<UsageGraph
					title="CPU"
					{...(latestCpu === undefined ? {} : { value: `${Math.round(latestCpu * 100)}%` })}
					values={cpu}
					{...(series === undefined ? { slots: cpu.length } : { timed: liveCpu.timed })}
					tone="cpu"
					loading={loading}
					{...(series === undefined ? {} : { ends })}
					label={cpu.length === 0 ? "No CPU readings yet" : `CPU ${span}, peak ${peak}%`}
				/>
				{live.status === "off" ? null : (
					<UsageGraph
						title="Memory"
						{...(memoryNow === undefined ? {} : { value: memoryNow })}
						values={memory}
						max={limit ?? Math.max(1, ...memory)}
						timed={liveMemory.timed}
						tone="memory"
						loading={loading}
						ends={ends}
						label={
							memoryNow === undefined
								? "No memory readings yet"
								: `Memory ${span}, ${memoryNow}${last === undefined ? " now" : ""}`
						}
					/>
				)}
				{/* No disk of its own (an isolate's is 0), or none its host has said yet: nothing to measure against, as Details says. */}
				{diskGb === undefined || spec?.diskGb === undefined || spec.diskGb <= 0
					? null
					: meter("Disk", diskGb, spec.diskGb)}
			</div>
		</section>
	);
}
