// The Sandboxes page (compute console): an account's sandboxes, for finding one, seeing its state and getting into it. A
// condensed table on a wide screen, after boat.dev's (Tom, 5 Nov 2026), one line a sandbox and nothing said twice: the
// name (renamed in place), state, machine, when it was made and who by, a countdown to its auto-stop, its cost (hosted),
// its CPU, memory, disk and IO as one small chart, which opens its metrics, and its actions. What has no column at a
// width (its ID and latest snapshot under 1440px, and more as the window narrows: `data-from`, table.css) is in the
// name's tooltip, with its address, environments and host. A failed one says what went wrong under its row, whole, with
// Resume or Recover beside it. The search and filters over it are sandbox-toolbar.tsx's; `/` goes to the search, Enter
// in it to what it found, and `n` opens New sandbox. Rows on a phone; each row opens the sandbox's page. Copy SSH command and
// Desktop (or Browser) show on a running microVM's row under the pointer or in focus, Resume on a stopped one's, and ⋯
// has Stop, New like this and the sandbox menu's own. New makes a sandbox at once with the defaults (a medium microVM
// that stops after an hour); its caret opens New sandbox to choose. Either way the new row shows at once, starting, at
// the top, and the page follows it until it's running. Rows can be ticked (Select all is the table's head, or on a
// phone over the rows once one is) to stop or delete several at once. Every call goes through the `SandboxesSource` the
// host binds; stories bind it to fixtures.

import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { buttonClass, buttonLabelClass } from "../primitives/button.tsx";
import { PlusIcon } from "../primitives/icons.tsx";
import { useLoad } from "../primitives/load.ts";
import { useShortcuts } from "../primitives/shortcuts.ts";
import { SplitButton } from "../primitives/split-button.tsx";
import { EmptyState } from "../primitives/surface.tsx";
import { ActionNotice } from "./action-notice.tsx";
import {
	type ComputeAccount,
	type Environment,
	HOST_NEEDS,
	type HostingMode,
	movingPollMs,
	type Sandbox,
	type SandboxesSource,
	type SavedSnapshot,
	type SaveSnapshotOptions,
	type Template,
} from "./compute-model.ts";
import type { HostsToUse } from "./console-access.ts";
import { SandboxMetricsDialog } from "./metrics-dialog.tsx";
import { computePage, ReadFailed, TableSkeleton } from "./parts.tsx";
import type { SandboxNotice } from "./sandbox-actions.tsx";
import {
	creatorCount,
	creatorText,
	filtered,
	NO_FILTERS,
	type SandboxFilters,
	sandboxesShown,
} from "./sandbox-filters.ts";
import type { SandboxRowView } from "./sandbox-row-actions.tsx";
import { SandboxToolbar } from "./sandbox-toolbar.tsx";
import { SandboxList } from "./sandboxes-list.tsx";
import { NewSandbox, quickSandbox, useNewSandbox } from "./sandboxes-new.tsx";
import { useSandboxes } from "./sandboxes-read.ts";

export interface SandboxesPageProps {
	readonly source: SandboxesSource;
	readonly account: ComputeAccount;
	/** The signed-in person's ID: their sandboxes say "You", and Created by offers them first. */
	readonly viewerId?: string;
	readonly hosting: HostingMode;
	/** Saved snapshots a new sandbox can start from, and saving one from a sandbox. */
	readonly snapshots?: {
		saved(accountId: string): Promise<readonly SavedSnapshot[]>;
		save(sandboxId: string, name: string, options?: SaveSnapshotOptions): Promise<SavedSnapshot>;
	};
	/** The address of a sandbox's page, or of its desktop or browser there. Without it rows open nothing. */
	readonly sandboxHref?: (sandboxId: string, view?: SandboxRowView) => string;
	/** Goes to a path in the app; without it a row's link is followed. */
	readonly navigate?: (path: string) => void;
	/** The account's environments, which New sandbox offers to start from. */
	readonly environments?: (accountId: string) => Promise<readonly Environment[]>;
	/** The account's templates (experimental), which New sandbox offers to make the machine from. */
	readonly templates?: (accountId: string) => Promise<readonly Template[]>;
	/** The template New sandbox starts with picked: a template page's New sandbox. */
	readonly template?: string;
	/** The pool New sandbox starts with picked, by ID, where the account has it; absent, the default. */
	readonly pool?: string;
	/** The saved snapshot New sandbox starts from, by ID: a snapshot's Start. */
	readonly from?: string;
	/** Opens New sandbox set as one of its sandboxes is, by ID, once they're read: a sandbox page's New like this. */
	readonly like?: string;
	/** The sandboxes ticked at first, by ID, for a story. */
	readonly initialTicked?: readonly string[];
	/** A fixed time, for stories. */
	readonly now?: number;
	/** How often the list is read again while a sandbox is starting or stopping. Default `movingPollMs`. */
	readonly pollMs?: number;
	/** Open New sandbox when the page opens, for a story or a `?new` link. */
	readonly creating?: boolean;
	/** The filters and search, where the app keeps them (the address), and how it's told of a change. */
	readonly filters?: SandboxFilters;
	readonly onFilters?: (filters: SandboxFilters) => void;
	/** The filters and search it opens with where the page keeps them itself, for a story. */
	readonly initialFilters?: SandboxFilters;
	/** The sandbox whose metrics it opens with, by ID, for a story. */
	readonly metricsOf?: string;
	/** A phone: rows rather than the table. */
	readonly narrow?: boolean;
	/**
	 * Whether there is a host a new sandbox could go on; absent, there is. With none, or until that is read, there is no
	 * New: nothing could run it.
	 */
	readonly hosts?: HostsToUse;
	/** With no host, where the person may add one (the Hosts page's Add a host). Absent: they may not. */
	readonly addHostHref?: string;
	/**
	 * The person's account has no host of its own yet, and may add one. The deployment may still have shared hosts the
	 * account can use, so with no sandboxes New stays the action, with a link here to add a host beside it.
	 */
	readonly ownHostHref?: string;
	/**
	 * With no host, what the page shows in place of its list while there are no sandboxes: the first run, which adds the
	 * host right here. Without it, a link to `addHostHref`.
	 */
	readonly firstRun?: ReactNode;
}

/** The time, moving on every 30 seconds rather than with every render, which would draw every row again. */
function useSlowClock(fixed: number | undefined): number {
	const [clock, setClock] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setClock(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);
	return fixed ?? clock;
}

/** What the filters call the account's pools and hosts, by ID. */
function usePlaceNames(source: SandboxesSource, accountId: string) {
	// The account's pools, only to name them in the Pool filter: without them it goes by ID.
	const { state } = useLoad(() => source.pools?.(accountId) ?? Promise.resolve([]), [source, accountId]);
	const poolNames = useMemo(
		() => new Map(state.status === "ready" ? state.value.map((each) => [each.id, each.name]) : []),
		[state],
	);
	// Every host name the list has said, so a chosen host keeps its name once no sandbox is on it.
	const hostNames = useRef(new Map<string, string>()).current;
	return { poolNames, hostNames };
}

export function SandboxesPage(props: SandboxesPageProps) {
	const {
		source,
		account,
		viewerId,
		hosting,
		snapshots,
		sandboxHref,
		navigate,
		like: likeId,
		initialTicked,
		now: fixedNow,
		pollMs = movingPollMs(source),
		creating = false,
		filters: givenFilters,
		onFilters,
		initialFilters,
		metricsOf,
		narrow = false,
		hosts = "some",
	} = props;
	const [ownFilters, setOwnFilters] = useState<SandboxFilters>(initialFilters ?? NO_FILTERS);
	const filters = givenFilters ?? ownFilters;
	const setFilters = onFilters ?? setOwnFilters;
	const [notice, setNotice] = useState<SandboxNotice>();
	const now = useSlowClock(fixedNow);
	const read = useSandboxes(source, account.id, { pollMs, fixed: fixedNow !== undefined });
	const { sandboxes, partial, change, asked, reload } = read;
	// With no host to use, nothing could run a new sandbox: no New until there is one.
	const canMake = hosts === "some";
	const making = useNewSandbox(source, read, {
		creating,
		likeId,
		viewerId,
		// The new row is at the top, so show it whatever was filtered.
		onCreate: () => setFilters(NO_FILTERS),
		onNotice: setNotice,
	});
	const { openNew } = making;
	const placeNames = usePlaceNames(source, account.id);
	const searchRef = useRef<HTMLInputElement>(null);
	const shortcutsOn = useShortcuts({
		"/": () => searchRef.current?.focus(),
		...(canMake ? { n: () => openNew() } : {}),
	});

	const shown = useMemo(
		() => (sandboxes === undefined ? undefined : sandboxesShown(sandboxes, filters, now)),
		[sandboxes, filters, now],
	);
	// Who made each one tells apart only where others can make them too.
	const saysCreator = sandboxes !== undefined && (account.kind === "organisation" || creatorCount(sandboxes) > 1);
	const creatorOf = useMemo(
		() => (saysCreator ? (box: Sandbox) => creatorText(box, viewerId) : undefined),
		[saysCreator, viewerId],
	);
	// The sandbox whose metrics are open, by ID, so the dialog follows it as the list is read again.
	const [metricsId, setMetricsId] = useState(metricsOf);
	const metricsBox = metricsId === undefined ? undefined : sandboxes?.find((box) => box.id === metricsId);

	// Enter in the search opens the one sandbox it found, or goes to the first of several, where Up and Down take over.
	const page = useRef<HTMLDivElement>(null);
	const toFound = () => {
		const rows = page.current?.querySelectorAll("[data-sandbox]") ?? [];
		const first = rows[0]?.querySelector<HTMLElement>("a[href]:not([tabindex='-1'])");
		if (rows.length === 1 && !partial) first?.click();
		else first?.focus();
	};

	return (
		<div ref={page} className={computePage}>
			{/* The title and New on one line, on a phone too, where PageHeader would put New under the title. */}
			<header className="kt-page-header flex min-h-(--kt-page-header-height) min-w-0 items-center justify-between gap-4 border-b border-border pb-3">
				<h1 className={`kt-page-header-title m-0 truncate font-strong leading-tight text-fg text-heading`}>
					Sandboxes
				</h1>
				{canMake ? (
					<SplitButton
						label="New"
						icon={<PlusIcon size="sm" />}
						onClick={() => void making.create(quickSandbox(account.id))}
						hint="Stops after an hour"
						moreLabel="New sandbox with options"
						onMore={() => openNew()}
						{...(shortcutsOn ? { moreShortcut: "n" } : {})}
					/>
				) : null}
			</header>
			{notice === undefined ? null : <ActionNotice notice={notice} onDismiss={() => setNotice(undefined)} />}
			{read.failed !== undefined ? (
				<ReadFailed error={read.failed.error} otherwise="Kantel couldn't read the sandboxes." onRetry={reload} />
			) : sandboxes === undefined || (sandboxes.length === 0 && hosts === "unread") ? (
				<TableSkeleton rows={4} />
			) : sandboxes.length === 0 ? (
				<NoSandboxes {...props} />
			) : (
				<SandboxList
					toolbar={(selection) => (
						<SandboxToolbar
							sandboxes={sandboxes}
							filters={filters}
							viewerId={viewerId}
							{...placeNames}
							now={now}
							narrow={narrow}
							left={shown?.length ?? 0}
							searchRef={searchRef}
							onEnter={toFound}
							selection={selection}
							onChange={setFilters}
						/>
					)}
					sandboxes={shown ?? []}
					creatorOf={creatorOf}
					hosting={hosting}
					now={now}
					fixedNow={fixedNow !== undefined}
					narrow={narrow}
					filtered={filtered(filters)}
					onClearFilters={() => setFilters(NO_FILTERS)}
					onMetrics={setMetricsId}
					initialTicked={initialTicked}
					onLike={canMake ? openNew : undefined}
					source={source}
					save={snapshots?.save}
					sandboxHref={sandboxHref}
					navigate={navigate}
					onChange={change}
					asked={asked}
					onNotice={setNotice}
				/>
			)}
			{partial ? (
				<p role="status" className="m-0 text-sm text-muted">
					Loading more
				</p>
			) : null}
			{/* A link to it (`?new`) opens it once there is a host to use. */}
			<NewSandbox {...props} making={{ ...making, open: making.open && canMake }} now={now} />
			{metricsBox === undefined ? null : (
				<SandboxMetricsDialog sandbox={metricsBox} source={source} onClose={() => setMetricsId(undefined)} />
			)}
		</div>
	);
}

/** What the page shows in place of its list while there are no sandboxes. */
function NoSandboxes({
	account,
	hosts,
	addHostHref,
	ownHostHref,
	firstRun,
}: Pick<SandboxesPageProps, "account" | "hosts" | "addHostHref" | "ownHostHref" | "firstRun">) {
	if (hosts === "none" && firstRun !== undefined) return firstRun;
	if (hosts === "none" && addHostHref === undefined) {
		return (
			<EmptyState title="No host to run sandboxes on yet">
				An owner or admin of {account.name} can add one, under Hosts in Settings.
			</EmptyState>
		);
	}
	if (hosts === "none") {
		return (
			<EmptyState
				title="Add a host to run sandboxes on"
				action={
					<a className={`${buttonClass("primary", "sm")} no-underline`} href={addHostHref}>
						<PlusIcon size="sm" />
						<span className={buttonLabelClass}>Add host</span>
					</a>
				}
			>
				{HOST_NEEDS}
			</EmptyState>
		);
	}
	return (
		<EmptyState
			title="No sandboxes yet"
			action={
				ownHostHref === undefined ? undefined : (
					<a className="text-sm text-accent-text" href={ownHostHref}>
						Add a host of your own
					</a>
				)
			}
		>
			A Linux machine for an agent: an isolate that starts in milliseconds, or a microVM with root, Docker and its own
			kernel. Press New, or run kantel new.
		</EmptyState>
	);
}
