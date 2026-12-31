// A sandbox's page (compute console): everything about one sandbox and every way into it. The header has its name and
// state, its one screen (Desktop, or Browser where there's no desktop; opened only by its own page) and Stop, and ⋯ for
// Fork, Save snapshot, Auto-stop and Delete; under it its address, its environments and when it stops. Five tabs
// follow. Overview: SSH (sandbox-ssh.tsx), its ports, its environments (sandbox-environments.tsx), its CPU and memory,
// its details and its read-only mounts, where it has any; no screen streams until Desktop or Browser opens it. Logs:
// commands and what happened to it, in one timeline. Egress: its egress log. Snapshots: its own history. Files: what's
// in it now, or in its latest snapshot while it's stopped. On a phone Stop goes (Stop is in ⋯) and the sections stack.
// Every call goes through the sources the host binds; stories bind them to fixtures.

import { type ReactNode, useEffect, useState } from "react";
import { Breadcrumbs } from "../primitives/breadcrumbs.tsx";
import { Button, buttonClass, buttonLabelClass } from "../primitives/button.tsx";
import { CopyButton } from "../primitives/controls.tsx";
import { keepingFocus } from "../primitives/focus.ts";
import { compactAge } from "../primitives/format.ts";
import { CheckIcon, ClockIcon, GlobeIcon, MinusCircleIcon, PlusIcon, StopIcon } from "../primitives/icons.tsx";
import { useLoad } from "../primitives/load.ts";
import {
	DesktopIcon,
	EllipsisIcon,
	EnvironmentIcon,
	PauseIcon,
	PlayIcon,
	ReconnectIcon,
	TemplateIcon,
} from "../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../primitives/menu.tsx";
import { PageTabs } from "../primitives/page-tabs.tsx";
import { Skeleton } from "../primitives/spinner.tsx";
import { EmptyState, Notice } from "../primitives/surface.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import { ActionNotice } from "./action-notice.tsx";
import { BaseOutdatedBadge, behindText } from "./base-outdated.tsx";
import {
	costText,
	type EgressSource,
	type Environment,
	HOST_UNREACHABLE_NOTICE,
	type HostingMode,
	idleStopText,
	imageLacks,
	movingPollMs,
	SANDBOX_KIND_LABELS,
	SANDBOX_VIEWS,
	type Sandbox,
	type SandboxesSource,
	type SandboxFeature,
	type SandboxImage,
	type SandboxScreen,
	type SandboxScreenView,
	type SandboxTab,
	type SandboxView,
	type SnapshotsSource,
	sandboxActions,
	sandboxesPollMs,
	sandboxMoving,
	sandboxScreen,
	sandboxSpec,
	showsCpu,
	sizeText,
	stoppedByText,
	stopsInText,
} from "./compute-model.ts";
import { EgressPage } from "./egress-page.tsx";
import { forgetSandbox, useFollowSandboxes } from "./live-sandboxes.ts";
import { gbBytes, gbText, lineOf, seriesOf, USAGE_KEEP_MS, useLiveUsage } from "./live-usage.ts";
import { type OpenAccount, OtherAccount } from "./other-account.tsx";
import {
	ACTING_STATES,
	computePage,
	messageOf,
	SandboxStateLabel,
	SectionHeading,
	STOP_ENDS,
	UsageGraph,
} from "./parts.tsx";
import { noteRunAsked } from "./run-requests.ts";
import { type SandboxNotice, useSandboxMenu } from "./sandbox-actions.tsx";
import { SandboxEnvironments } from "./sandbox-environments.tsx";
import { SandboxLogs } from "./sandbox-logs.tsx";
import { SandboxMounts } from "./sandbox-mounts.tsx";
import { moveProgressText } from "./sandbox-move.tsx";
import { listsPorts, SandboxPorts } from "./sandbox-ports.tsx";
import { SandboxViewer } from "./sandbox-screen.tsx";
import { SandboxSsh } from "./sandbox-ssh.tsx";
import { type FilesAt, filesRoot, SnapshotFiles } from "./snapshot-files.tsx";
import { agoText, SandboxHistory } from "./snapshots-page.tsx";

export { SANDBOX_VIEWS, type SandboxTab, type SandboxView };

const isScreen = (view: SandboxView): view is SandboxScreenView =>
	view === "desktop" || view === "watch" || view === "browser";

/**
 * The view the page shows for the one asked for. A screen goes to Overview where it has nothing to show (a known
 * sandbox without one: stopped, or an isolate), as does a tab it hasn't.
 */
export function sandboxViewShown(
	asked: SandboxView,
	{ windows, known, tabs }: { windows: boolean; known: boolean; tabs: readonly SandboxTab[] },
): SandboxView {
	if (isScreen(asked)) return !windows && known ? "overview" : asked;
	return tabs.includes(asked) ? asked : "overview";
}

/** A screen opened longer ago than this is opened again for a new connection: its token lasts ten minutes. */
const SCREEN_FRESH_MS = 5 * 60_000;

export interface SandboxPageProps {
	readonly source: SandboxesSource;
	readonly snapshots: SnapshotsSource;
	/** Its egress log; without it there's no Egress tab. */
	readonly egress?: EgressSource;
	readonly hosting: HostingMode;
	readonly sandboxId: string;
	/** The account the console has selected: a sandbox of another one says so. */
	readonly accountId?: string;
	/** Opens another of the viewer's accounts, for a link to a sandbox in one. */
	readonly openAccount?: OpenAccount;
	/** The view the address names; the page keeps its own when absent. */
	readonly view?: SandboxView;
	/** Where to start, when the page keeps its own view. */
	readonly initialView?: SandboxView;
	/** The address of each view of this sandbox. */
	readonly href: (view: SandboxView) => string;
	readonly sandboxesHref: string;
	/** An environment's page, from each of the sandbox's environments. */
	readonly environmentHref?: (environmentId: string) => string;
	/** The account's environments, which Overview's Attach offers. Absent: no Attach. */
	readonly environments?: (accountId: string) => Promise<readonly Environment[]>;
	/** A template's page, from the template the sandbox was made from. */
	readonly templateHref?: (templateId: string) => string;
	/** Another sandbox's page: a fork's. */
	readonly sandboxHref?: (sandboxId: string) => string;
	/** New sandbox, set as this one is: the menu's New like this. */
	readonly newLikeHref?: string;
	/** Goes to a path in the app; without it the page changes view in place. */
	readonly navigate?: (path: string) => void;
	/** Its name, once read and when it changes: for the window's title. */
	readonly onName?: (id: string, name: string) => void;
	/** A fixed time, for stories. */
	readonly now?: number;
	/** How often the sandbox is read again while it starts or stops, in milliseconds. Default 1000. */
	readonly pollMs?: number;
	/** A phone. */
	readonly narrow?: boolean;
	/** Open ⋯ on mount, for a story. */
	readonly menuOpen?: boolean;
	/** Where the Files tab is, as the address names it: its folder and open file. The page keeps its own when absent. */
	readonly filesAt?: FilesAt;
	/** The address of the Files tab at a folder and file; with `navigate`, the tab moves through the address. */
	readonly filesHref?: (at: FilesAt) => string;
}

/**
 * Opens a sandbox's screen while its page shows one (`view`), and again on asking. One already opened is never shown for
 * another view or a new attempt: its token may be spent.
 */
function useScreen(source: SandboxesSource, sandboxId: string, view: SandboxScreenView | undefined) {
	const [attempt, setAttempt] = useState(0);
	const [held, setHeld] = useState<{ key: string; value: SandboxScreen | Error; at: number }>();
	const key = `${sandboxId} ${view} ${attempt}`;
	useEffect(() => {
		if (view === undefined) return;
		let live = true;
		const hold = (value: SandboxScreen | Error) => {
			if (live) setHeld({ key, value, at: Date.now() });
		};
		source.screen(sandboxId, view).then(hold, (caught: unknown) => {
			hold(caught instanceof Error ? caught : new Error(String(caught)));
		});
		return () => {
			live = false;
		};
	}, [source, sandboxId, view, key]);
	const current = held?.key === key ? held : undefined;
	const reopen = () => setAttempt((count) => count + 1);
	return {
		screen: current?.value ?? ("loading" as const),
		reopen,
		/** The page is shown again after its stream was let go: an old screen is opened again. */
		wake: () => {
			if (current !== undefined && Date.now() - current.at > SCREEN_FRESH_MS) reopen();
		},
	};
}

/** The live graphs' edges: they span the last ten minutes. */
const GRAPH_ENDS = ["10m ago", "Now"] as const;

export function SandboxPage({
	source,
	snapshots,
	egress,
	hosting,
	sandboxId,
	accountId,
	view: controlled,
	initialView = "overview",
	href,
	sandboxesHref,
	environmentHref,
	environments,
	templateHref,
	sandboxHref,
	newLikeHref,
	navigate,
	onName,
	now: fixedNow,
	pollMs = movingPollMs(source),
	narrow = false,
	menuOpen = false,
	filesAt,
	filesHref,
	openAccount,
}: SandboxPageProps) {
	const { state, reload } = useLoad(() => source.get(sandboxId), [source, sandboxId]);
	const [own, setOwn] = useState<SandboxView>(initialView);
	const [ownFiles, setOwnFiles] = useState<FilesAt>(filesAt ?? {});
	const routed = navigate !== undefined && filesHref !== undefined;
	const files = routed ? (filesAt ?? {}) : ownFiles;
	const goFiles = (at: FilesAt) => {
		if (routed) navigate(filesHref(at));
		else setOwnFiles(at);
	};
	const asked = controlled ?? own;
	// What this page changed, ahead of the next read.
	const [local, setLocal] = useState<Sandbox>();
	const [deleted, setDeleted] = useState(false);
	const [notice, setNotice] = useState<SandboxNotice>();
	const now = fixedNow ?? Date.now();

	const read = state.status === "ready" ? state.value : undefined;
	// Each read (a new `state`, even when the source answers with the same record) replaces what this page changed.
	useEffect(() => {
		if (state.status === "ready") setLocal(undefined);
	}, [state]);
	const sandbox = local ?? read;
	const name = sandbox?.name;
	useEffect(() => {
		if (name !== undefined) onName?.(sandboxId, name);
	}, [onName, sandboxId, name]);

	// Read again while it moves between states; while it runs or its host isn't connected, every 15 seconds, for its CPU
	// and as the backstop to the live feed's word of its host (`HOST_CHECK_POLL_MS`).
	const moving = sandbox !== undefined && sandboxMoving(sandbox.state);
	const running = sandbox?.state === "running";
	const away = sandbox?.hostUnreachable === true;
	// biome-ignore lint/correctness/useExhaustiveDependencies: each read schedules the next.
	useEffect(() => {
		const wait = sandbox === undefined ? undefined : sandboxesPollMs([sandbox], pollMs, fixedNow !== undefined);
		if (wait === undefined) return;
		const timer = setTimeout(reload, wait);
		return () => clearTimeout(timer);
	}, [moving, running, away, pollMs, fixedNow, reload, state]);
	// And at once when it changes elsewhere: the CLI, the API, its auto-stop, its host going or coming back.
	useFollowSandboxes(source, sandbox?.accountId, () => reload(), { id: sandboxId, onDeleted: () => setDeleted(true) });

	// No way in to one whose guest agent doesn't answer, or whose host isn't connected: its SSH, screens and ports would
	// be refused.
	const windows = running && !away && sandbox?.unresponsive === undefined && sandbox?.kind === "microvm";

	// A lost one's files went with its host; what Kantel kept of it, its commands, egress and snapshots, is still here.
	const lost = sandbox?.state === "lost";
	const tabsShown: readonly SandboxTab[] = [
		"overview",
		"logs",
		...(egress === undefined ? [] : ["egress" as const]),
		"snapshots",
		...(lost ? [] : ["files" as const]),
	];
	// A screen its image lacks (no desktop in it, say) is never opened: its address shows Overview, which says so.
	const lacked =
		sandbox !== undefined && isScreen(asked)
			? imageLacks(sandbox, asked === "browser" ? "browser" : "desktop") !== undefined
			: false;
	const view = lacked
		? "overview"
		: sandboxViewShown(asked, { windows, known: sandbox !== undefined, tabs: tabsShown });
	const shownScreen = windows && isScreen(view) ? view : undefined;
	const { screen, reopen, wake } = useScreen(source, sandboxId, shownScreen);
	const go = (next: SandboxView) => {
		if (navigate === undefined) setOwn(next);
		else navigate(href(next));
	};
	// A screen's page for a sandbox that can't show one (stopped, an isolate, an image without it) goes to its Overview,
	// in the console, rather than a bare page with nothing on it.
	const fellBack = isScreen(asked) && !isScreen(view);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only falling back moves the address.
	useEffect(() => {
		if (fellBack) navigate?.(href(view));
	}, [fellBack]);

	const menu = useSandboxMenu(sandbox, {
		source,
		save: snapshots.save,
		onChange: (box, id) => {
			if (id !== sandboxId) return;
			if (box === null) {
				if (sandbox !== undefined) forgetSandbox(source, sandbox);
				setDeleted(true);
				navigate?.(sandboxesHref);
			} else setLocal(box);
		},
		onNotice: setNotice,
		...(sandboxHref === undefined ? {} : { sandboxHref }),
	});

	// The one of these on its way. While it is, the state says what it does, and none can be pressed again.
	const [acting, setActing] = useState<keyof typeof ACTING_STATES>();
	const act = (what: keyof typeof ACTING_STATES, call: () => Promise<Sandbox>) => {
		if (sandbox === undefined || acting !== undefined) return;
		setActing(what);
		setNotice(undefined);
		noteRunAsked(sandbox.id);
		call().then(
			(box) => {
				// The button that was pressed goes with the state it was for.
				keepingFocus(() => {
					setActing(undefined);
					setLocal(box);
				});
				reload();
			},
			(caught: unknown) => {
				setActing(undefined);
				setNotice({ level: "error", text: messageOf(caught, `Kantel couldn't ${what} ${sandbox.name}. Try again.`) });
			},
		);
	};

	const crumbs = (current: ReactNode) => (
		<Breadcrumbs
			label="Sandbox"
			parents={[{ key: "sandboxes", label: "Sandboxes", href: sandboxesHref }]}
			current={current}
		/>
	);
	// A screen's page has no console around it, so no padding either: these states bring their own.
	const early = isScreen(asked) ? `${computePage} p-gutter` : computePage;

	// Deleted while this page watched, or found deleted by a read (one after the feed reconnected, which missed it).
	if (deleted || sandbox?.deleted === true) {
		return (
			<div className={early}>
				{crumbs(<span>{sandbox?.name ?? sandboxId}</span>)}
				<EmptyState title="Deleted">{notice?.text}</EmptyState>
			</div>
		);
	}
	if (sandbox === undefined) {
		return (
			<div className={early}>
				{crumbs(<span>{sandboxId}</span>)}
				{state.status === "error" ? (
					<Notice
						level="error"
						action={
							<Button size="sm" onClick={reload}>
								Try again
							</Button>
						}
					>
						{messageOf(state.error, "Kantel couldn't read the sandbox.")}
					</Notice>
				) : (
					<Skeleton lines={4} />
				)}
			</div>
		);
	}
	if (accountId !== undefined && sandbox.accountId !== accountId) {
		return (
			<div className={early}>
				{crumbs(<span>{sandbox.name}</span>)}
				<OtherAccount thing="sandbox" accountId={sandbox.accountId} openAccount={openAccount} />
			</div>
		);
	}

	if (isScreen(view)) {
		return (
			<SandboxViewer
				name={sandbox.name}
				view={view}
				screen={screen}
				desktop={imageLacks(sandbox, "desktop") === undefined}
				sandboxesHref={sandboxesHref}
				sandboxHref={href("overview")}
				viewHref={href}
				onView={go}
				onRetry={reopen}
				onWake={wake}
				narrow={narrow}
			/>
		);
	}

	const can = sandboxActions(sandbox.state, sandbox.unresponsive !== undefined, sandbox.hostUnreachable === true);
	const stop = () => act("stop", () => source.stop(sandbox.id));
	const halts: readonly MenuEntry[] = [
		...(narrow && can.stop
			? [
					{
						kind: "item" as const,
						id: "stop",
						label: "Stop",
						icon: <StopIcon size="sm" />,
						disabled: acting !== undefined,
						onSelect: stop,
					},
				]
			: []),
		...(sandbox.pausable === true
			? [
					{
						kind: "item" as const,
						id: "pause",
						label: "Pause",
						icon: <PauseIcon size="sm" />,
						disabled: !can.pause || acting !== undefined,
						onSelect: () => act("pause", () => source.pause(sandbox.id)),
					},
				]
			: []),
	];
	const entries: readonly MenuEntry[] = [
		...halts,
		...(halts.length === 0 ? [] : [{ kind: "separator" as const, id: "sep-stop" }]),
		...(newLikeHref === undefined || navigate === undefined
			? []
			: [
					{
						kind: "item" as const,
						id: "like",
						label: "New like this",
						icon: <PlusIcon size="sm" />,
						onSelect: () => navigate(newLikeHref),
					},
				]),
		...menu.entries,
	];
	// A page of its own in a new tab, its address to share.
	const screenLink = (to: SandboxScreenView, label: string, icon: ReactNode) => (
		<a
			className={`${buttonClass("secondary", narrow ? "md" : "sm")} no-underline ${narrow ? "min-w-0 flex-1" : ""}`}
			href={href(to)}
			target="_blank"
			rel="noopener"
		>
			{icon}
			<span className={buttonLabelClass}>{label}</span>
		</a>
	);
	// One screen: the browser runs on the desktop, so where there's a desktop, Browser would show the same picture.
	const offered = sandboxScreen(sandbox);
	const actions = (
		<>
			{!windows || offered === undefined
				? null
				: offered === "desktop"
					? screenLink("desktop", "Desktop", <DesktopIcon size="sm" />)
					: screenLink("browser", "Browser", <GlobeIcon size="sm" />)}
			{can.recover ? (
				<Button
					size={narrow ? "md" : "sm"}
					icon={<ReconnectIcon size="sm" />}
					busy={acting === "recover"}
					disabled={acting === "resume"}
					onClick={() => act("recover", () => source.recover(sandbox.id))}
				>
					Recover
				</Button>
			) : null}
			{can.resume ? (
				<Button
					size={narrow ? "md" : "sm"}
					variant={can.recover ? "secondary" : "primary"}
					icon={<PlayIcon size="sm" />}
					busy={acting === "resume"}
					disabled={acting === "recover"}
					onClick={() => act("resume", () => source.resume(sandbox.id))}
				>
					Resume
				</Button>
			) : null}
			{can.stop && !narrow ? (
				<Tooltip content={STOP_ENDS}>
					<Button
						size="sm"
						icon={<StopIcon size="sm" />}
						busy={acting === "stop"}
						disabled={acting === "pause"}
						onClick={stop}
					>
						Stop
					</Button>
				</Tooltip>
			) : null}
			<Menu
				label={`Actions for ${sandbox.name}`}
				icon={<EllipsisIcon />}
				entries={entries}
				align="end"
				size={narrow ? "sm" : "xs"}
				defaultOpen={menuOpen}
			/>
			{menu.dialogs}
		</>
	);
	const stops = stopsInText(sandbox, now);
	const idle = idleStopText(sandbox, now);
	const stoppedBy = stoppedByText(sandbox);
	const labels: Readonly<Record<SandboxTab, string>> = {
		overview: "Overview",
		logs: "Logs",
		egress: "Egress",
		snapshots: "Snapshots",
		files: "Files",
	};

	return (
		<div className={computePage}>
			{crumbs(<span>{sandbox.name}</span>)}
			<header className="kt-sandbox-header flex min-w-0 flex-col gap-3">
				<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-3">
					<h1 className="m-0 min-w-0 wrap-anywhere text-heading font-strong leading-tight text-fg">{sandbox.name}</h1>
					<SandboxStateLabel sandbox={acting === undefined ? sandbox : { state: ACTING_STATES[acting] }} />
					<div className="ml-auto flex items-center gap-2">{actions}</div>
				</div>
				<div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1 text-sm text-muted">
					{sandbox.hostname === "" ? null : (
						<span className="min-w-0 wrap-anywhere font-mono text-code">{sandbox.hostname}</span>
					)}
					{sandbox.environments === undefined || sandbox.environments.length === 0 ? null : (
						<span
							className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1"
							title="Its environments, in order: the later one wins"
						>
							<EnvironmentIcon size="sm" />
							{sandbox.environments.map((env, at) => (
								<span key={env.id} className="min-w-0">
									{environmentHref === undefined ? (
										env.name
									) : (
										<a
											className="text-fg underline decoration-border-strong underline-offset-2"
											href={environmentHref(env.id)}
										>
											{env.name}
										</a>
									)}
									{at < (sandbox.environments?.length ?? 0) - 1 ? "," : null}
								</span>
							))}
						</span>
					)}
					{sandbox.template === undefined ? null : (
						<span
							className="inline-flex items-center gap-1.5"
							title={
								sandbox.template.start === "snapshot"
									? "Started from the template's snapshot"
									: "Booted the template's image and ran its setup"
							}
						>
							<TemplateIcon size="sm" />
							{templateHref === undefined ? (
								sandbox.template.name
							) : (
								<a
									className="text-fg underline decoration-border-strong underline-offset-2"
									href={templateHref(sandbox.template.id)}
								>
									{sandbox.template.name}
								</a>
							)}
							<span className="text-faint">v{sandbox.template.version}</span>
						</span>
					)}
					{stops === "–" ? null : (
						<span className="inline-flex items-center gap-1.5">
							<ClockIcon size="sm" />
							{/^\d/.test(stops) ? `Stops in ${stops}` : stops === "Now" ? "Stopping now" : stops}
						</span>
					)}
					{idle === undefined ? null : (
						<span
							className="inline-flex items-center gap-1.5"
							title="Stops sooner if nobody uses it: no commands, SSH, desktop, browser or port traffic"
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
			{sandbox.state === "error" && sandbox.error !== undefined ? <Notice level="error">{sandbox.error}</Notice> : null}
			{lost ? (
				<Notice
					level="error"
					{...(newLikeHref === undefined || navigate === undefined
						? {}
						: {
								action: (
									<Button size="xs" onClick={() => navigate(newLikeHref)}>
										New like this
									</Button>
								),
							})}
				>
					{sandbox.error ?? "Its host was lost, and it went with it."}
				</Notice>
			) : null}
			{sandbox.hostUnreachable === true ? (
				<Notice level="warning">{HOST_UNREACHABLE_NOTICE}</Notice>
			) : sandbox.state === "running" && sandbox.unresponsive !== undefined ? (
				<Notice level="error">{sandbox.unresponsive}</Notice>
			) : null}
			{sandbox.base?.outdated === true ? (
				<Notice
					level="warning"
					{...(menu.restartOnLatest === undefined
						? {}
						: {
								action: (
									<Button size="xs" onClick={menu.restartOnLatest}>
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
			{notice === undefined ? null : <ActionNotice notice={notice} onDismiss={() => setNotice(undefined)} />}
			<PageTabs
				label={sandbox.name}
				tabs={tabsShown.map((tab) => ({ id: tab, label: labels[tab], href: href(tab), selected: tab === view }))}
				onSelect={(id) => go(id as SandboxView)}
			/>
			{view === "overview" ? (
				<Overview
					source={source}
					sandbox={sandbox}
					hosting={hosting}
					now={now}
					narrow={narrow}
					windows={windows}
					onNotice={setNotice}
					onChanged={reload}
					{...(environmentHref === undefined ? {} : { environmentHref })}
					{...(environments === undefined ? {} : { environments: () => environments(sandbox.accountId) })}
				/>
			) : view === "logs" ? (
				<SandboxLogs
					key={sandbox.id}
					source={source}
					snapshots={snapshots}
					sandbox={sandbox}
					now={now}
					narrow={narrow}
				/>
			) : view === "egress" && egress !== undefined ? (
				<EgressPage
					source={egress}
					sandboxId={sandbox.id}
					running={sandbox.state === "running"}
					sandboxesHref={sandboxesHref}
					{...(accountId === undefined ? {} : { accountId })}
					embedded
				/>
			) : view === "snapshots" ? (
				<SnapshotsTab source={snapshots} sandbox={sandbox} now={now} onNotice={setNotice} />
			) : (
				<FilesTab
					source={source}
					snapshots={snapshots}
					sandbox={sandbox}
					now={now}
					at={files}
					onNavigate={goFiles}
					{...(filesHref === undefined ? {} : { href: filesHref })}
				/>
			)}
		</div>
	);
}

const dt = "text-muted";
const dd = "m-0 min-w-0 text-fg";

function Overview({
	source,
	sandbox,
	hosting,
	now,
	narrow,
	windows,
	onNotice,
	onChanged,
	environmentHref,
	environments,
}: {
	source: SandboxesSource;
	sandbox: Sandbox;
	hosting: HostingMode;
	now: number;
	narrow: boolean;
	windows: boolean;
	onNotice: (notice: SandboxNotice | undefined) => void;
	/** After a change to its environments: the sandbox is read again. */
	onChanged: () => void;
	environmentHref?: (environmentId: string) => string;
	/** Its account's environments, for Attach. */
	environments?: () => Promise<readonly Environment[]>;
}) {
	const spec = sandboxSpec(sandbox);
	// No screen is shown here, so nothing streams until Desktop (or Browser) opens one in a tab of its own.
	const screen = sandboxScreen(sandbox);

	const ssh = !windows ? null : <SandboxSsh source={source} sandboxId={sandbox.id} now={now} />;

	const usage = showsCpu(sandbox) ? <Usage source={source} sandbox={sandbox} /> : null;
	const image = sandbox.image === undefined ? null : <ImageSection image={sandbox.image} />;

	const created = compactAge(sandbox.createdAt, now);
	const details = (
		<section className="flex min-w-0 flex-col gap-3" aria-labelledby="sandbox-details">
			<SectionHeading id="sandbox-details" title="Details" />
			<dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2.5 text-sm">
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

	const envSection =
		// A lost one's can't be changed; the header names them.
		source.environments === undefined || sandbox.state === "lost" ? null : (
			<SandboxEnvironments
				source={source.environments}
				sandboxId={sandbox.id}
				state={sandbox.state}
				// Read again when it starts or stops (a start sets up what was pending) and when they change elsewhere.
				refreshKey={`${sandbox.state} ${(sandbox.environments ?? []).map((env) => env.id).join(" ")}`}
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

	// Why there's no way in, when there isn't one.
	const hint =
		sandbox.kind === "isolate"
			? "An isolate has no desktop, browser or SSH."
			: sandbox.hostUnreachable === true
				? screen === undefined
					? "SSH is back once its host reconnects."
					: `Its ${screen} and SSH are back once its host reconnects.`
				: sandbox.state === "running" && sandbox.unresponsive !== undefined
					? screen === undefined
						? "Recover it to use SSH."
						: `Recover it to use its ${screen} and SSH.`
					: sandboxActions(sandbox.state).resume
						? screen === undefined
							? "Resume it to use SSH."
							: `Resume it to use its ${screen} and SSH.`
						: undefined;

	// A lost one has only its details: nothing for a second column.
	if (narrow || sandbox.state === "lost") {
		return (
			<div className="flex min-w-0 flex-col gap-8">
				{windows || hint === undefined ? null : <p className="m-0 text-sm text-muted">{hint}</p>}
				{/* The way in first, as on a wide screen, then how it's doing. */}
				{ssh}
				{portsSection}
				{usage}
				{envSection}
				{image}
				{details}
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
				{details}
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
			<dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2.5 text-sm">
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

/**
 * Its CPU and its memory against its limit as live graphs over the last 10 minutes, read again every few seconds while
 * the page is visible, and its disk where the host says. Without a live source, the CPU line is its recent CPU as
 * listed.
 */
function Usage({ source, sandbox }: { source: SandboxesSource; sandbox: Sandbox }) {
	const live = useLiveUsage(sandbox.state === "error" ? undefined : source.usageSeries, sandbox.id);
	const series = seriesOf(live);
	const loading = live.status === "loading";
	const spec = sandboxSpec(sandbox);
	const liveCpu = lineOf(series, (point) => point.cpu, USAGE_KEEP_MS);
	const liveMemory = lineOf(series, (point) => point.memUsedBytes, USAGE_KEEP_MS);
	// Without a live source, its recent CPU as listed, untimed.
	const cpu = series !== undefined ? liveCpu.values : live.status === "off" ? sandbox.usage : [];
	const memory = liveMemory.values;
	// Its memory as its machine says, else what it was given; neither while it starts with no shape known.
	const limit = series?.memLimitBytes ?? (spec === undefined ? undefined : gbBytes(spec.memoryGb));
	const ofLimit = limit === undefined ? "" : ` of ${gbText(limit)}`;
	const latestCpu = cpu.at(-1);
	const latestMemory = memory.at(-1);
	const peak = Math.round(Math.max(0, ...cpu) * 100);
	const span = series === undefined ? "lately" : "over the last 10 minutes";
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
				actions={<span className="text-xs text-muted">{live.status === "off" ? "Recent" : "Last 10 minutes"}</span>}
			/>
			<div className="flex flex-col gap-4 text-sm">
				<UsageGraph
					title="CPU"
					{...(latestCpu === undefined ? {} : { value: `${Math.round(latestCpu * 100)}%` })}
					values={cpu}
					{...(series === undefined ? { slots: cpu.length } : { timed: liveCpu.timed })}
					tone="cpu"
					loading={loading}
					{...(series === undefined ? {} : { ends: GRAPH_ENDS })}
					label={cpu.length === 0 ? "No CPU readings yet" : `CPU ${span}, peak ${peak}%`}
				/>
				{live.status === "off" ? null : (
					<UsageGraph
						title="Memory"
						{...(latestMemory === undefined ? {} : { value: `${gbText(latestMemory)}${ofLimit} GB` })}
						values={memory}
						max={limit ?? Math.max(1, ...memory)}
						timed={liveMemory.timed}
						tone="memory"
						loading={loading}
						ends={GRAPH_ENDS}
						label={
							latestMemory === undefined
								? "No memory readings yet"
								: `Memory over the last 10 minutes, ${gbText(latestMemory)}${ofLimit} GB now`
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

/** Its own history, and the files in one of its snapshots in place. */
function SnapshotsTab({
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
				onNotice={onNotice}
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
function FilesTab({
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
