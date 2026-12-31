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
import { Button } from "../primitives/button.tsx";
import { useLoad } from "../primitives/load.ts";
import { PageTabs } from "../primitives/page-tabs.tsx";
import { Skeleton } from "../primitives/spinner.tsx";
import { EmptyState, Notice } from "../primitives/surface.tsx";
import { ActionNotice } from "./action-notice.tsx";
import {
	type EgressSource,
	type Environment,
	type HostingMode,
	imageLacks,
	isScreen,
	movingPollMs,
	SANDBOX_VIEWS,
	type Sandbox,
	type SandboxesSource,
	type SandboxTab,
	type SandboxView,
	type SnapshotsSource,
	sandboxesPollMs,
	sandboxMoving,
} from "./compute-model.ts";
import { EgressPage } from "./egress-page.tsx";
import { forgetSandbox, useFollowSandboxes, useReadOnTimer } from "./live-sandboxes.ts";
import { type OpenAccount, OtherAccount } from "./other-account.tsx";
import { computePage, messageOf } from "./parts.tsx";
import { type SandboxNotice, useSandboxMenu } from "./sandbox-actions.tsx";
import { SandboxControls, useActing } from "./sandbox-controls.tsx";
import { FilesTab, SnapshotsTab } from "./sandbox-files.tsx";
import { SandboxHeader, SandboxNotices } from "./sandbox-header.tsx";
import { SandboxLogs } from "./sandbox-logs.tsx";
import { Overview } from "./sandbox-overview.tsx";
import { SandboxViewer } from "./sandbox-screen.tsx";
import { hasWaysIn, sandboxTabs, useSandboxPlace, useScreen } from "./sandbox-view.ts";
import type { FilesAt } from "./snapshot-files.tsx";

export { SANDBOX_VIEWS, type SandboxTab, type SandboxView };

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
	/** New sandbox from a saved snapshot, by ID: a lost sandbox's offer. */
	readonly newFromHref?: (snapshotId: string) => string;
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

/** The sandbox as last read, or as this page last changed it, kept up to date while it's on screen. */
function useSandbox(source: SandboxesSource, sandboxId: string, pollMs: number, timeFixed: boolean) {
	const { state, reload } = useLoad(() => source.get(sandboxId), [source, sandboxId]);
	// What this page changed, ahead of the next read.
	const [local, setLocal] = useState<Sandbox>();
	const [deleted, setDeleted] = useState(false);

	const read = state.status === "ready" ? state.value : undefined;
	// Each read (a new `state`, even when the source answers with the same record) replaces what this page changed.
	useEffect(() => {
		if (state.status === "ready") setLocal(undefined);
	}, [state]);
	const sandbox = local ?? read;
	// Read again on a timer, the backstop to the live feed.
	useReadOnTimer(source, sandbox?.accountId, reload, {
		wait: sandbox === undefined ? undefined : sandboxesPollMs([sandbox], pollMs, timeFixed),
		read: state,
		answered: local !== undefined && sandboxMoving(local.state),
	});
	// And at once when it changes elsewhere: the CLI, the API, its auto-stop, its host going or coming back.
	useFollowSandboxes(source, sandbox?.accountId, () => reload(), { id: sandboxId, onDeleted: () => setDeleted(true) });

	return {
		sandbox,
		failed: state.status === "error" ? state : undefined,
		// Deleted while this page watched, or found deleted by a read (one after the feed reconnected, which missed it).
		deleted: deleted || sandbox?.deleted === true,
		reload,
		changed: setLocal,
		gone: () => setDeleted(true),
	};
}

/** The page of a sandbox that can't be shown, under its place in the console: `children` says why. */
function Unshown({
	name,
	sandboxesHref,
	padded,
	children,
}: {
	name: string;
	sandboxesHref: string;
	padded: boolean;
	children: ReactNode;
}) {
	return (
		<div className={padded ? `${computePage} p-gutter` : computePage}>
			<Crumbs name={name} sandboxesHref={sandboxesHref} />
			{children}
		</div>
	);
}

const Crumbs = ({ name, sandboxesHref }: { name: string; sandboxesHref: string }) => (
	<Breadcrumbs
		label="Sandbox"
		parents={[{ key: "sandboxes", label: "Sandboxes", href: sandboxesHref }]}
		current={<span>{name}</span>}
	/>
);

const TAB_LABELS: Readonly<Record<SandboxTab, string>> = {
	overview: "Overview",
	logs: "Logs",
	egress: "Egress",
	snapshots: "Snapshots",
	files: "Files",
};

export function SandboxPage(props: SandboxPageProps) {
	const { source, snapshots, egress, hosting, sandboxId, accountId, openAccount, navigate, onName } = props;
	const { href, sandboxesHref, sandboxHref, environmentHref, templateHref, newLikeHref, newFromHref, filesHref } =
		props;
	const { now: fixedNow, pollMs = movingPollMs(source), narrow = false, menuOpen = false, environments } = props;
	const read = useSandbox(source, sandboxId, pollMs, fixedNow !== undefined);
	const { sandbox, reload } = read;
	const [notice, setNotice] = useState<SandboxNotice>();
	const now = fixedNow ?? Date.now();

	const name = sandbox?.name;
	useEffect(() => {
		if (name !== undefined) onName?.(sandboxId, name);
	}, [onName, sandboxId, name]);

	const tabs = sandboxTabs(sandbox, egress !== undefined);
	const { asked, view, go, files, goFiles } = useSandboxPlace(props, sandbox, tabs);
	const { screen, reopen, wake } = useScreen(
		source,
		sandboxId,
		hasWaysIn(sandbox) && isScreen(view) ? view : undefined,
	);
	const menu = useSandboxMenu(sandbox, {
		source,
		save: snapshots.save,
		onChange: (box, id) => {
			if (id !== sandboxId) return;
			if (box === null) {
				if (sandbox !== undefined) forgetSandbox(source, sandbox);
				read.gone();
				navigate?.(sandboxesHref);
			} else read.changed(box);
		},
		onNotice: setNotice,
		...(sandboxHref === undefined ? {} : { sandboxHref }),
	});

	const { acting, act } = useActing(read, setNotice);
	const newLike = newLikeHref === undefined || navigate === undefined ? undefined : () => navigate(newLikeHref);
	const newFrom =
		newFromHref === undefined || navigate === undefined ? undefined : (id: string) => navigate(newFromHref(id));

	// A screen's page has no console around it, so no padding either: these states bring their own.
	const frame = { sandboxesHref, padded: isScreen(asked) };
	if (read.deleted) {
		return (
			<Unshown name={sandbox?.name ?? sandboxId} {...frame}>
				<EmptyState title="Deleted">{notice?.text}</EmptyState>
			</Unshown>
		);
	}
	if (sandbox === undefined) {
		return (
			<Unshown name={sandboxId} {...frame}>
				{read.failed !== undefined ? (
					<Notice
						level="error"
						action={
							<Button size="sm" onClick={reload}>
								Try again
							</Button>
						}
					>
						{messageOf(read.failed.error, "Kantel couldn't read the sandbox.")}
					</Notice>
				) : (
					<Skeleton lines={4} />
				)}
			</Unshown>
		);
	}
	if (accountId !== undefined && sandbox.accountId !== accountId) {
		return (
			<Unshown name={sandbox.name} {...frame}>
				<OtherAccount thing="sandbox" accountId={sandbox.accountId} openAccount={openAccount} />
			</Unshown>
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

	return (
		<div className={computePage}>
			<Crumbs name={sandbox.name} sandboxesHref={sandboxesHref} />
			<SandboxHeader
				sandbox={sandbox}
				acting={acting}
				now={now}
				environmentHref={environmentHref}
				templateHref={templateHref}
			>
				<SandboxControls
					source={source}
					sandbox={sandbox}
					acting={acting}
					act={act}
					href={href}
					newLike={newLike}
					menuEntries={menu.entries}
					menuOpen={menuOpen}
					narrow={narrow}
				/>
				{menu.dialogs}
			</SandboxHeader>
			<SandboxNotices
				sandbox={sandbox}
				snapshots={snapshots}
				now={now}
				newLike={newLike}
				newFrom={newFrom}
				restartOnLatest={menu.restartOnLatest}
			/>
			{notice === undefined ? null : <ActionNotice notice={notice} onDismiss={() => setNotice(undefined)} />}
			<PageTabs
				label={sandbox.name}
				tabs={tabs.map((tab) => ({ id: tab, label: TAB_LABELS[tab], href: href(tab), selected: tab === view }))}
				onSelect={(id) => go(id as SandboxView)}
			/>
			{view === "overview" ? (
				<Overview
					source={source}
					sandbox={sandbox}
					hosting={hosting}
					now={now}
					narrow={narrow}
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
				<SnapshotsTab
					source={snapshots}
					sandbox={sandbox}
					now={now}
					fork={{ source, onNotice: setNotice, sandboxHref }}
					onSave={menu.saveSnapshot}
				/>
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
