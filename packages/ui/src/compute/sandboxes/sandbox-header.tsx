// The top of a sandbox's page: its name and state, what it was made from and when it stops, and what's wrong with it.

import type { ReactNode } from "react";
import { Button } from "../../primitives/button.tsx";
import { agoText } from "../../primitives/format.ts";
import { ClockIcon } from "../../primitives/icons.tsx";
import { useLoad } from "../../primitives/load.ts";
import { EnvironmentIcon, TemplateIcon } from "../../primitives/lucide.tsx";
import { Notice } from "../../primitives/surface.tsx";
import {
	autoStopText,
	HOST_UNREACHABLE_NOTICE,
	idleStopText,
	type Sandbox,
	type SavedSnapshot,
	type SnapshotsSource,
	stoppedByText,
} from "../compute-model.ts";
import { ACTING_STATES, SandboxStateLabel } from "../parts.tsx";
import { useStopClock } from "../stop-clock.ts";
import { type ForkCalls, forkIsLeft } from "./sandbox-fork.ts";
import { moveProgressText } from "./sandbox-move.tsx";
import { ForkFromSnapshot, lostText } from "./sandbox-row-failure.tsx";

/** Its environments, each a link to its page where there is one. */
function EnvironmentNames({
	sandbox: { environments = [] },
	href,
}: {
	sandbox: Sandbox;
	href: ((environmentId: string) => string) | undefined;
}) {
	if (environments.length === 0) return null;
	return (
		<span
			className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1"
			title="Its environments, in order: the later one wins"
		>
			<EnvironmentIcon size="sm" />
			{environments.map((env, at) => (
				<span key={env.id} className="min-w-0">
					{href === undefined ? (
						env.name
					) : (
						<a className="text-fg underline decoration-border-strong underline-offset-2" href={href(env.id)}>
							{env.name}
						</a>
					)}
					{at < environments.length - 1 ? "," : null}
				</span>
			))}
		</span>
	);
}

/** The template it was made from, and how. */
function TemplateName({
	template,
	href,
}: {
	template: Sandbox["template"];
	href: ((templateId: string) => string) | undefined;
}) {
	if (template === undefined) return null;
	return (
		<span
			className="inline-flex items-center gap-1.5"
			title={
				template.start === "snapshot"
					? "Started from the template's snapshot"
					: "Booted the template's image and ran its setup"
			}
		>
			<TemplateIcon size="sm" />
			{href === undefined ? (
				template.name
			) : (
				<a className="text-fg underline decoration-border-strong underline-offset-2" href={href(template.id)}>
					{template.name}
				</a>
			)}
			<span className="text-faint">v{template.version}</span>
		</span>
	);
}

export function SandboxHeader({
	sandbox,
	acting,
	nameField,
	now: pageNow,
	live,
	environmentHref,
	templateHref,
	children,
}: {
	sandbox: Sandbox;
	/** What it is being asked to do, which its state says meanwhile. */
	acting: keyof typeof ACTING_STATES | undefined;
	/** Its name as a field, while it's renamed. */
	nameField: ReactNode | undefined;
	now: number;
	/** The time moves, as it doesn't in a story. */
	live: boolean;
	environmentHref: ((environmentId: string) => string) | undefined;
	templateHref: ((templateId: string) => string) | undefined;
	/** Its controls, at the end of its name's line. */
	children: ReactNode;
}) {
	const now = useStopClock(sandbox, pageNow, live);
	const stops = autoStopText(sandbox, now);
	const idle = idleStopText(sandbox, now);
	const stoppedBy = stoppedByText(sandbox);
	return (
		<header className="kt-sandbox-header flex min-w-0 flex-col gap-3">
			<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-3">
				{nameField ?? (
					<h1 className="m-0 min-w-0 wrap-anywhere text-heading font-strong leading-tight text-fg">{sandbox.name}</h1>
				)}
				<SandboxStateLabel sandbox={acting === undefined ? sandbox : { state: ACTING_STATES[acting] }} />
				<div className="ml-auto flex items-center gap-2">{children}</div>
			</div>
			<div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1 text-sm text-muted">
				{sandbox.hostname === "" ? null : (
					<span className="min-w-0 wrap-anywhere font-mono text-code">{sandbox.hostname}</span>
				)}
				<EnvironmentNames sandbox={sandbox} href={environmentHref} />
				<TemplateName template={sandbox.template} href={templateHref} />
				{stops === undefined ? null : (
					<span className="inline-flex items-center gap-1.5">
						<ClockIcon size="sm" />
						{stops}
					</span>
				)}
				{idle === undefined ? null : (
					<span
						className="inline-flex items-center gap-1.5"
						title="Stops if nobody uses it: no commands, SSH, desktop, browser or port traffic"
					>
						<ClockIcon size="sm" />
						{idle}
					</span>
				)}
				{stoppedBy === undefined ? null : <span>{stoppedBy}</span>}
				{sandbox.state === "moving" ? (
					<span className="min-w-0 wrap-anywhere" data-move-phase={sandbox.move?.phase}>
						{moveProgressText(sandbox.move?.phase ?? "copying", sandbox.move?.hostName)}
					</span>
				) : null}
			</div>
		</header>
	);
}

/**
 * One lost with its host: why, that its files went with it, and a new one from the newest snapshot saved from it that
 * another host holds, else one set as it was. A read that fails says only the first two.
 */
function LostNotice({
	sandbox,
	snapshots,
	now,
	newLike,
	newFrom,
}: {
	sandbox: Sandbox;
	snapshots: Pick<SnapshotsSource, "survivor">;
	now: number;
	newLike: (() => void) | undefined;
	newFrom: ((snapshotId: string) => void) | undefined;
}) {
	const { id, accountId, hostId } = sandbox;
	const { state, reload } = useLoad<SavedSnapshot | undefined>(
		(_show, signal) => snapshots.survivor({ id, accountId, hostId }, signal),
		[snapshots, id, accountId, hostId],
	);
	const left = state.status === "ready" ? state.value : undefined;
	const from = left === undefined || newFrom === undefined ? undefined : () => newFrom(left.id);
	const failed = state.status === "error";
	return (
		<Notice
			level="error"
			{...(newLike === undefined && from === undefined && !failed
				? {}
				: {
						action: (
							<span className="flex flex-wrap gap-2">
								{from === undefined ? null : (
									<Button size="xs" onClick={from}>
										New from snapshot
									</Button>
								)}
								{failed ? (
									<Button size="xs" onClick={reload}>
										Check again
									</Button>
								) : null}
								{newLike === undefined ? null : (
									<Button size="xs" onClick={newLike}>
										New like this
									</Button>
								)}
							</span>
						),
					})}
		>
			{lostText(sandbox)}
			{left === undefined ? null : ` ${left.name}, saved from it ${agoText(left.createdAt, now)}, is on another host.`}
			{failed ? " Its saved snapshots couldn't be checked." : null}
		</Notice>
	);
}

/** What's wrong with it, and what there is to do about that. */
export function SandboxNotices({
	sandbox,
	snapshots,
	now,
	newLike,
	newFrom,
	fork,
	restartOnLatest,
}: {
	sandbox: Sandbox;
	snapshots: Pick<SnapshotsSource, "survivor">;
	now: number;
	/** Opens New sandbox, set as this one is. */
	newLike: (() => void) | undefined;
	/** Opens New sandbox from a saved snapshot, by ID. */
	newFrom: ((snapshotId: string) => void) | undefined;
	/** Forks it, where its snapshot is what is left. */
	fork: ForkCalls;
	restartOnLatest: (() => void) | undefined;
}) {
	return (
		<>
			{sandbox.state === "error" && sandbox.error !== undefined ? (
				<Notice
					level="error"
					{...(forkIsLeft(sandbox) ? { action: <ForkFromSnapshot sandbox={sandbox} calls={fork} /> } : {})}
				>
					{sandbox.error}
				</Notice>
			) : null}
			{sandbox.state === "lost" ? (
				<LostNotice sandbox={sandbox} snapshots={snapshots} now={now} newLike={newLike} newFrom={newFrom} />
			) : null}
			{sandbox.hostUnreachable === true ? (
				<Notice level="warning">{HOST_UNREACHABLE_NOTICE}</Notice>
			) : sandbox.state === "running" && sandbox.unresponsive !== undefined ? (
				<Notice level="error">{sandbox.unresponsive}</Notice>
			) : null}
			{sandbox.base?.outdated === true ? (
				<Notice
					level="warning"
					{...(restartOnLatest === undefined
						? {}
						: {
								action: (
									<Button size="xs" onClick={restartOnLatest}>
										Restart on latest
									</Button>
								),
							})}
				>
					{sandbox.base.security === true
						? "Base image outdated, with security fixes waiting."
						: "Base image outdated."}
				</Notice>
			) : null}
		</>
	);
}
