// The Hosts page (compute console, experimental): for a super-admin the deployment's hosts, in Admin, and for anyone
// else, where the deployment allows it, the account's own (`owner`), in Settings, which run only its sandboxes. The
// machines that run sandboxes, each with its state, platform, live CPU and memory, disk in use, the sandboxes on it and
// its host agent's version, flagged when it's out of date; opening a row shows its CPU, memory and disk as graphs over
// the last 10 minutes. Where the source has pools, the hosts are grouped by the pool they are in, each pool with its
// menu, and a host's menu moves it to another (host-pools.tsx). A host can be drained, so no new sandboxes land on it,
// have every sandbox moved off it to other hosts in its pool, its progress in its opened row (host-evacuation.tsx),
// updated to the version it should run (where the source offers it; the page reads again every few seconds until it's
// back on it), or removed, which revokes its credential. Add host makes a one-time join command to run on the new machine and waits for it to join; the host
// agent dials out, so a host needs no inbound ports. Every call goes through the `HostsSource` the host binds; stories
// bind it to fixtures.

import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { Disclosure, TextField } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { bytesText, compactAge } from "../primitives/format.ts";
import { AlertIcon, ChevronDownIcon, ChevronRightIcon, PlusIcon } from "../primitives/icons.tsx";
import { useLoad, useReloadOn } from "../primitives/load.ts";
import {
	DownloadIcon,
	EllipsisIcon,
	MoveHostIcon,
	MoveIcon,
	PauseIcon,
	PlayIcon,
	SettingsIcon,
	TrashIcon,
} from "../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../primitives/menu.tsx";
import { SideScroll } from "../primitives/side-scroll.tsx";
import { Skeleton, Spinner } from "../primitives/spinner.tsx";
import { StatusLabel } from "../primitives/status.tsx";
import { EmptyState, Notice } from "../primitives/surface.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import {
	HOST_STATE_LABELS,
	HOST_STATE_STATUS,
	type Host,
	type HostingMode,
	type HostsSource,
	type Pool,
	usedShare,
} from "./compute-model.ts";
import { HostDiskUsage } from "./host-disk.tsx";
import { EvacuateDialog, evacuationRowText, HostEvacuationSection } from "./host-evacuation.tsx";
import { HostJoinCommand, type HostJoinInput, JoinWaiting } from "./host-join.tsx";
import { HostMemoryUsage } from "./host-memory.tsx";
import { HostPeers } from "./host-peers.tsx";
import {
	AccountHostsHeading,
	DeletePoolDialog,
	EmptyPool,
	hostsConnected,
	MoveHostDialog,
	oneAtATime,
	type PoolActions,
	type PoolGroup,
	PoolHeading,
	PoolNameDialog,
	PoolPicker,
	poolGroups,
} from "./host-pools.tsx";
import { HostCpu, HostGraphs, HostMemory, useHostUsage } from "./host-usage.tsx";
import { lineOf, ROW_SPAN_MS, seriesOf } from "./live-usage.ts";
import { computePage, messageOf, Sparkline, table, tableFrame } from "./parts.tsx";

export interface HostsPageProps {
	readonly source: HostsSource;
	/** A fixed time, for stories. */
	readonly now?: number;
	readonly hosting: HostingMode;
	/** Open Add host at once, for a story or an `?add` link. */
	readonly adding?: boolean;
	/** The pool Add host starts on when it opens at once, for a story; absent, the default. */
	readonly addingTo?: string;
	/** The account whose own hosts these are; absent, they are the deployment's, for a super-admin. */
	readonly owner?: { readonly name: string; readonly kind: "personal" | "organisation" };
	/** A phone: a row per host instead of the table. */
	readonly narrow?: boolean;
	/** Stops Add host reading the hosts while it waits, for a story. */
	readonly poll?: boolean;
	/** The host whose graphs show at first, for a story. */
	readonly opened?: string;
	/** The host whose Update dialog is open at first, for a story. */
	readonly confirmUpdate?: string;
	/** The host whose saved snapshot limit dialog is open at first, for a story. */
	readonly limiting?: string;
	/** The host whose Move to pool dialog is open at first, for a story. */
	readonly moving?: string;
	/** A pool dialog open at first, for a story: New pool, or Rename or Delete of the pool with this ID. */
	readonly poolDialog?: PoolDialogState;
	/** The host whose Move sandboxes off dialog is open at first, for a story. */
	readonly evacuating?: string;
}

type PoolDialogState =
	| { readonly kind: "new" }
	| { readonly kind: "rename"; readonly pool: string }
	| { readonly kind: "delete"; readonly pool: string };

type NoticeState = { level: "info" | "error"; text: string };

const count = (value: number, one: string, many: string): string =>
	`${value.toLocaleString("en-GB")} ${value === 1 ? one : many}`;

const number = (value: number): string => value.toLocaleString("en-GB");

/** "112 isolates, 14 microVMs", "1 isolate", "None". */
export function sandboxesText(sandboxes: Host["sandboxes"]): string {
	const parts = [
		...(sandboxes.isolates > 0 ? [count(sandboxes.isolates, "isolate", "isolates")] : []),
		...(sandboxes.microvms > 0 ? [count(sandboxes.microvms, "microVM", "microVMs")] : []),
	];
	return parts.length === 0 ? "None" : parts.join(", ");
}

const running = (host: Host): number => host.sandboxes.isolates + host.sandboxes.microvms;

/** Labels typed as `key=value, key=value`: the pairs, or what's wrong with the first bad one. */
export function parseLabels(text: string): { readonly labels: Record<string, string>; readonly error?: string } {
	const labels: Record<string, string> = {};
	for (const raw of text.split(",")) {
		const pair = raw.trim();
		if (pair === "") continue;
		const match = /^([a-z0-9][a-z0-9._-]*)=([^\s=,]+)$/i.exec(pair);
		if (match === null) return { labels, error: `Write ${pair} as key=value, such as site=fsn1.` };
		labels[match[1] as string] = match[2] as string;
	}
	return { labels };
}

/** How long after a read the page reads the hosts again while one is updating, and otherwise. */
const UPDATE_POLL_MS = 5000;
const REFRESH_MS = 60_000;

const head = "h-control-md border-b border-border px-2 py-0 label-caps whitespace-nowrap text-muted";
const cell = "border-b border-border px-2 py-2.5 align-middle whitespace-nowrap";
/** An opened row's cell: its graphs under it carry the hairline. */
const cellOpen = "px-2 py-2.5 align-middle whitespace-nowrap";

export function HostsPage({
	source,
	now: fixedNow,
	hosting,
	adding = false,
	addingTo,
	owner,
	narrow = false,
	poll = true,
	opened,
	confirmUpdate,
	limiting: limitingAtFirst,
	moving: movingAtFirst,
	poolDialog: poolDialogAtFirst,
	evacuating: evacuatingAtFirst,
}: HostsPageProps) {
	const { state, reload, pending } = useLoad(() => source.list(), [source]);
	// Hosts changed here, ahead of the next read: a drain shows at once; null is a removed host.
	const [local, setLocal] = useState<ReadonlyMap<string, Host | null>>(new Map());
	const [addOpen, setAddOpen] = useState(adding);
	// The pool Add host starts on, when it was opened from a pool's menu.
	const [addPool, setAddPool] = useState(addingTo);
	const [removing, setRemoving] = useState<Host>();
	// By ID, so the dialog shows the host as last read.
	const [updatingId, setUpdatingId] = useState(confirmUpdate);
	const [limitingId, setLimitingId] = useState(limitingAtFirst);
	const [movingId, setMovingId] = useState(movingAtFirst);
	const [evacuatingId, setEvacuatingId] = useState(evacuatingAtFirst);
	// Rows asked to open (each time Move sandboxes off begins on one), by host ID.
	const [openings, setOpenings] = useState<ReadonlyMap<string, number>>(new Map());
	const [poolDialog, setPoolDialog] = useState<PoolDialogState | undefined>(poolDialogAtFirst);
	const [notice, setNotice] = useState<NoticeState>();
	const now = fixedNow ?? Date.now();

	const listed = state.status === "ready" ? state.value : undefined;
	const hosts = useMemo(() => {
		if (listed === undefined) return undefined;
		const byId = new Map(listed.map((host) => [host.id, host]));
		for (const [id, host] of local) {
			if (host === null) byId.delete(id);
			else byId.set(id, host);
		}
		return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
	}, [listed, local]);
	// Each host's name by its ID, which names an opened host's mesh peers.
	const names = useMemo(() => new Map((hosts ?? []).map((host) => [host.id, host.name])), [hosts]);

	// Read again a while after each read settles: every few seconds while a host is updating, so it shows its new version
	// once it's back, or has its sandboxes moving off, so its row's count moves on, and otherwise every minute, so a host
	// that falls out of date (or a release the control plane read after this page's first read) shows without a reload.
	// Never while a read is under way, so a slow one isn't dropped.
	const awaiting = hosts?.some((host) => host.updating !== undefined || host.evacuation?.state === "running") ?? false;
	useEffect(() => {
		if (!poll || pending || state.status !== "ready") return;
		const timer = setTimeout(reload, awaiting ? UPDATE_POLL_MS : REFRESH_MS);
		return () => clearTimeout(timer);
	}, [awaiting, poll, pending, reload, state]);

	// Once a read has what this page changed, the page forgets its own copy.
	useEffect(() => {
		if (listed === undefined) return;
		setLocal((current) => (current.size === 0 ? current : new Map()));
	}, [listed]);

	const change = useCallback((id: string, host: Host | null) => {
		setLocal((current) => new Map(current).set(id, host));
	}, []);

	// The pools, where the source has them: read once, and again after each change here. Until a read has a change, the
	// page shows its own copy, as with the hosts.
	const poolsRead = useLoad(
		() => (source.pools === undefined ? Promise.resolve(undefined) : source.pools.list()),
		[source],
	);
	const [poolsLocal, setPoolsLocal] = useState<ReadonlyMap<string, Pool | null>>(new Map());
	// The last pools read: a later read that fails keeps them, so a pool chosen in Add host never quietly goes.
	const [lastPools, setLastPools] = useState<readonly Pool[]>();
	useEffect(() => {
		if (poolsRead.state.status === "ready") setLastPools(poolsRead.state.value);
	}, [poolsRead.state]);
	const listedPools = poolsRead.state.status === "ready" ? poolsRead.state.value : lastPools;
	// The source has pools, but none could be read: the hosts are listed ungrouped, and Add host says so.
	const poolsFailed = source.pools !== undefined && poolsRead.state.status === "error" && listedPools === undefined;
	const pools = useMemo(() => {
		if (listedPools === undefined) return undefined;
		const byId = new Map(listedPools.map((pool) => [pool.id, pool]));
		for (const [id, pool] of poolsLocal) {
			if (pool === null) byId.delete(id);
			else byId.set(id, pool);
		}
		// One default: the pool last made the default here ends the one before.
		const chosen = [...poolsLocal.values()].findLast((pool) => pool?.default === true);
		return [...byId.values()].map((pool) =>
			chosen !== undefined && chosen !== null && pool.id !== chosen.id && pool.default
				? { ...pool, default: false }
				: pool,
		);
	}, [listedPools, poolsLocal]);
	useEffect(() => {
		if (listedPools === undefined) return;
		setPoolsLocal((current) => (current.size === 0 ? current : new Map()));
	}, [listedPools]);
	// Last in the map, so the pool changed last wins.
	const changePool = (id: string, pool: Pool | null) => {
		setPoolsLocal((current) => {
			const next = new Map(current);
			next.delete(id);
			return next.set(id, pool);
		});
		poolsRead.reload();
	};
	// Read with every read of the hosts, so a pool made or a host moved elsewhere shows in its place.
	useReloadOn(listed, poolsRead.reload);
	// A super-admin's list has accounts' own hosts too, which are in their accounts' pools, not the deployment's: they
	// are listed after the deployment's pools, and aren't moved from here.
	const accountHosts = owner === undefined ? (hosts?.filter((host) => host.accountId !== undefined) ?? []) : [];
	const pooledHosts = owner === undefined ? hosts?.filter((host) => host.accountId === undefined) : hosts;
	const groups = pooledHosts === undefined || pools === undefined ? undefined : poolGroups(pooledHosts, pools);
	const poolsSource = source.pools;
	const poolActions = (group: PoolGroup): PoolActions => ({
		onAdd: () => {
			setAddPool(group.pool.id);
			setAddOpen(true);
		},
		onRename: () => setPoolDialog({ kind: "rename", pool: group.pool.id }),
		onMakeDefault: () => void makeDefault(group.pool),
		defaulting,
		onDelete: () => setPoolDialog({ kind: "delete", pool: group.pool.id }),
	});
	// One change of default at a time, from any pool's menu: Kantel makes the one it handles last the default, so two in
	// flight could land in either order. Make default is greyed out on every pool until the change settles.
	const [defaultGate] = useState(oneAtATime);
	const [defaulting, setDefaulting] = useState(false);
	const makeDefault = (pool: Pool) =>
		defaultGate.run(async () => {
			if (poolsSource === undefined) return;
			setDefaulting(true);
			try {
				changePool(pool.id, await poolsSource.makeDefault(pool.id));
				setNotice({
					level: "info",
					text: `${pool.name} is the default pool now. New hosts join it unless you choose another.`,
				});
			} catch (caught) {
				setNotice({
					level: "error",
					text: messageOf(caught, `Kantel couldn't make ${pool.name} the default. Try again.`),
				});
			} finally {
				setDefaulting(false);
			}
		});
	const shownPool = (id: string) => pools?.find((pool) => pool.id === id);

	const drain = async (host: Host, on: boolean) => {
		// Shown at once; the answer replaces it, and a failure puts it back.
		change(host.id, { ...host, state: on ? "draining" : "online" });
		try {
			change(host.id, await (on ? source.drain(host.id) : source.undrain(host.id)));
			setNotice({
				level: "info",
				text: on
					? `Draining ${host.name}. No new sandboxes land on it; the ones running keep running.`
					: `${host.name} takes new sandboxes again.`,
			});
		} catch (caught) {
			change(host.id, host);
			setNotice({
				level: "error",
				text: messageOf(caught, `Kantel couldn't ${on ? "drain" : "undrain"} ${host.name}. Try again.`),
			});
		}
	};

	const openAdd = () => {
		setAddPool(undefined);
		setAddOpen(true);
	};
	const addButton = (
		<Button variant="primary" size="md" icon={<PlusIcon size="sm" />} onClick={openAdd}>
			{narrow ? "Add" : "Add host"}
		</Button>
	);

	// The deployment's hosts only: Kantel's latest release read again now, rather than within the hour.
	const [checking, setChecking] = useState(false);
	const check = owner === undefined ? source.checkForUpdates : undefined;
	const checkForUpdates = async () => {
		if (check === undefined) return;
		setChecking(true);
		try {
			const found = await check();
			setNotice({
				level: "info",
				text:
					found.latestVersion === undefined
						? "Kantel couldn't find a kantel-host release."
						: `The latest kantel-host is ${found.latestVersion}. Hosts behind it show Update.`,
			});
			reload();
		} catch (caught) {
			setNotice({ level: "error", text: messageOf(caught, "Kantel couldn't check for updates. Try again.") });
		} finally {
			setChecking(false);
		}
	};
	// Move to pool, where the source moves hosts and there is another pool to move one to.
	const moves = source.move !== undefined && pools !== undefined && pools.length > 1;
	const rows = (host: Host) => ({
		host,
		source,
		now,
		names,
		onDrain: (on: boolean) => void drain(host, on),
		onRemove: () => setRemoving(host),
		...(source.update === undefined ? {} : { onUpdate: () => setUpdatingId(host.id) }),
		...(source.setSnapshotLimit === undefined ? {} : { onLimit: () => setLimitingId(host.id) }),
		...(moves && (owner !== undefined || host.accountId === undefined) ? { onMove: () => setMovingId(host.id) } : {}),
		...(source.evacuate === undefined ? {} : { onEvacuate: () => setEvacuatingId(host.id) }),
		opened: host.id === opened,
		openings: openings.get(host.id) ?? 0,
		poll,
	});
	const newPoolButton =
		poolsSource === undefined || pools === undefined ? null : (
			<Button size="md" onClick={() => setPoolDialog({ kind: "new" })}>
				New pool
			</Button>
		);
	const headRow = (
		<tr>
			<th className={head} scope="col">
				Name
			</th>
			<th className={head} scope="col">
				State
			</th>
			<th className={head} scope="col" data-from="page">
				Machine
			</th>
			<th className={head} scope="col">
				{source.usage === undefined ? "CPU (vCPU)" : "CPU"}
			</th>
			<th className={head} scope="col">
				Memory (GB)
			</th>
			<th className={head} scope="col" data-from="page">
				Disk (GB)
			</th>
			<th className={`${head} text-right`} scope="col">
				Sandboxes
			</th>
			<th className={head} scope="col" data-from="wide">
				Agent
			</th>
			<th className={head} scope="col">
				<span className="kt-sr-only">Actions</span>
			</th>
		</tr>
	);

	return (
		<div className={computePage}>
			{/* The title and Add on one line, on a phone too, as Sandboxes has them. */}
			<header className="kt-page-header flex min-h-(--kt-page-header-height) min-w-0 items-center justify-between gap-4 border-b border-border pb-3">
				<h1 className={`kt-page-header-title m-0 flex-none font-strong leading-tight text-fg text-heading`}>Hosts</h1>
				{/* The buttons wrap under one another before the title is cut short. */}
				<div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
					{check === undefined ? null : (
						<Button size="md" icon={<DownloadIcon size="sm" />} busy={checking} onClick={() => void checkForUpdates()}>
							{narrow ? "Updates" : "Check for updates"}
						</Button>
					)}
					{newPoolButton}
					{addButton}
				</div>
			</header>
			{owner === undefined ? null : (
				<p className="m-0 max-w-[60ch] text-muted">
					{`Machines that run only ${owner.kind === "personal" ? "your" : `${owner.name}'s`} sandboxes.`}
					{hosting === "hosted" ? " At home or behind NAT is fine." : null}
				</p>
			)}
			{notice === undefined ? null : (
				<Notice
					level={notice.level}
					action={
						<Button size="xs" variant="ghost" onClick={() => setNotice(undefined)}>
							Dismiss
						</Button>
					}
				>
					{notice.text}
				</Notice>
			)}
			{poolsFailed && poolsRead.state.status === "error" ? (
				<Notice
					level="error"
					action={
						<Button size="sm" onClick={poolsRead.reload}>
							Try again
						</Button>
					}
				>
					{messageOf(poolsRead.state.error, "Kantel couldn't read the pools, so the hosts aren't grouped by pool.")}
				</Notice>
			) : null}
			{state.status === "error" && hosts === undefined ? (
				<Notice
					level="error"
					action={
						<Button size="sm" onClick={reload}>
							Try again
						</Button>
					}
				>
					{messageOf(state.error, "Kantel couldn't read the hosts.")}
				</Notice>
			) : hosts === undefined || (source.pools !== undefined && poolsRead.state.status === "loading") ? (
				<HostsSkeleton />
			) : groups !== undefined ? (
				// Grouped by pool once the pools are read, each pool shown even with no hosts, so it can be renamed.
				<>
					{hosts.length === 0 ? null : <HostsSummary hosts={hosts} />}
					{narrow ? (
						<div className="flex min-w-0 flex-col gap-6">
							{groups.map((group) => (
								<section
									key={group.pool.id}
									className="kt-pool flex min-w-0 flex-col"
									aria-label={`Pool ${group.pool.name}`}
								>
									<div className="border-b border-border pb-2">
										<PoolHeading group={group} actions={poolActions(group)} />
									</div>
									{group.hosts.length === 0 ? (
										<div className="py-3">
											<EmptyPool onAdd={poolActions(group).onAdd} />
										</div>
									) : (
										<ul className="kt-host-rows m-0 flex list-none flex-col p-0">
											{group.hosts.map((host) => (
												<HostPhoneRow key={host.id} {...rows(host)} />
											))}
										</ul>
									)}
								</section>
							))}
							{accountHosts.length === 0 ? null : (
								<section className="kt-pool flex min-w-0 flex-col" aria-label="Accounts' own hosts">
									<div className="border-b border-border pb-2">
										<AccountHostsHeading hosts={accountHosts} />
									</div>
									<ul className="kt-host-rows m-0 flex list-none flex-col p-0">
										{accountHosts.map((host) => (
											<HostPhoneRow key={host.id} {...rows(host)} />
										))}
									</ul>
								</section>
							)}
						</div>
					) : (
						<div className="kt-table-fit min-w-0">
							<SideScroll className={tableFrame}>
								<table className={table}>
									<thead>{headRow}</thead>
									{groups.map((group, index) => (
										<tbody key={group.pool.id} className="kt-pool">
											<tr>
												{/* A hairline over every pool but the first: the frame drops the line under each tbody's last row. */}
												<th
													className={`${cell} bg-panel text-left font-regular ${index === 0 ? "" : "border-t"}`}
													colSpan={COLUMNS}
													scope="rowgroup"
												>
													<PoolHeading group={group} actions={poolActions(group)} />
												</th>
											</tr>
											{group.hosts.length === 0 ? (
												<tr>
													<td className={`${cell} pl-8`} colSpan={COLUMNS}>
														<EmptyPool onAdd={poolActions(group).onAdd} />
													</td>
												</tr>
											) : (
												group.hosts.map((host) => <HostRow key={host.id} {...rows(host)} />)
											)}
										</tbody>
									))}
									{accountHosts.length === 0 ? null : (
										<tbody className="kt-pool">
											<tr>
												<th
													className={`${cell} border-t bg-panel text-left font-regular`}
													colSpan={COLUMNS}
													scope="rowgroup"
												>
													<AccountHostsHeading hosts={accountHosts} />
												</th>
											</tr>
											{accountHosts.map((host) => (
												<HostRow key={host.id} {...rows(host)} />
											))}
										</tbody>
									)}
								</table>
							</SideScroll>
						</div>
					)}
				</>
			) : hosts.length === 0 ? (
				<EmptyState
					title="No hosts yet"
					action={
						<Button variant="primary" icon={<PlusIcon size="sm" />} onClick={openAdd}>
							Add host
						</Button>
					}
				>
					Any Linux machine with outbound HTTPS. It dials out, so it needs no open ports.
				</EmptyState>
			) : (
				<>
					<HostsSummary hosts={hosts} />
					{narrow ? (
						<ul className="kt-host-rows m-0 flex list-none flex-col p-0">
							{hosts.map((host) => (
								<HostPhoneRow key={host.id} {...rows(host)} />
							))}
						</ul>
					) : (
						<div className="kt-table-fit min-w-0">
							<SideScroll className={tableFrame}>
								<table className={table}>
									<thead>{headRow}</thead>
									<tbody>
										{hosts.map((host) => (
											<HostRow key={host.id} {...rows(host)} />
										))}
									</tbody>
								</table>
							</SideScroll>
						</div>
					)}
				</>
			)}
			<AddHostDialog
				open={addOpen}
				source={source}
				{...(pools === undefined ? {} : { pools })}
				{...(addPool === undefined ? {} : { pool: addPool })}
				poolsLoading={source.pools !== undefined && poolsRead.state.status === "loading"}
				poolsFailed={poolsFailed}
				now={now}
				poll={poll}
				onJoined={(host) => {
					setAddOpen(false);
					setNotice({ level: "info", text: `${host.name} joined. It shows as Online once its agent checks in.` });
					reload();
				}}
				onClose={() => {
					setAddOpen(false);
					// A host that ran its command shows up as Joining on the next read.
					reload();
				}}
			/>
			<UpdateDialog
				host={hosts?.find((host) => host.id === updatingId)}
				onClose={() => setUpdatingId(undefined)}
				onUpdate={async (host) => {
					if (source.update === undefined) return;
					const updated = await source.update(host.id);
					change(host.id, updated);
					setNotice({
						level: "info",
						text: `Updating ${host.name} to ${updated.updating?.version ?? host.updateAvailable}. It's back in a few seconds; its sandboxes keep running.`,
					});
				}}
			/>
			<SnapshotLimitDialog
				host={hosts?.find((host) => host.id === limitingId)}
				onClose={() => setLimitingId(undefined)}
				onSet={async (host, bytes) => {
					if (source.setSnapshotLimit === undefined) return;
					change(host.id, await source.setSnapshotLimit(host.id, bytes));
					setNotice({
						level: "info",
						text:
							bytes === null
								? `No limit on saved snapshots on ${host.name} now.`
								: `Each account may keep ${bytesText(bytes)} of saved snapshots on ${host.name} now.`,
					});
				}}
			/>
			<RemoveDialog
				host={removing}
				onClose={() => setRemoving(undefined)}
				onRemove={async (host) => {
					await source.remove(host.id);
					change(host.id, null);
					setNotice({ level: "info", text: `Removed ${host.name}. Its credential no longer works.` });
				}}
			/>
			<EvacuateDialog
				host={hosts?.find((host) => host.id === evacuatingId)}
				onClose={() => setEvacuatingId(undefined)}
				onStart={async (host) => {
					if (source.evacuate === undefined) return;
					const begun = await source.evacuate(host.id);
					const { sandboxes: _sandboxes, ...progress } = begun;
					change(host.id, { ...host, state: "draining", evacuation: progress });
					setOpenings((current) => new Map(current).set(host.id, (current.get(host.id) ?? 0) + 1));
					setNotice({
						level: "info",
						text:
							begun.remaining === 0
								? `${host.name} is drained. None of its sandboxes can move: its row says why.`
								: `Moving ${begun.remaining.toLocaleString("en-GB")} ${begun.remaining === 1 ? "sandbox" : "sandboxes"} off ${host.name}, two at a time. Its row shows each one.`,
					});
				}}
			/>
			{pools === undefined ? null : (
				<MoveHostDialog
					host={hosts?.find((host) => host.id === movingId)}
					pools={pools}
					onClose={() => setMovingId(undefined)}
					onDrain={async (host) => {
						change(host.id, await source.drain(host.id));
					}}
					onMove={async (host, pool) => {
						if (source.move === undefined) return;
						change(host.id, await source.move(host.id, pool.id));
						poolsRead.reload();
						setNotice({
							level: "info",
							text: `Moved ${host.name} to ${pool.name}. It's still drained: undrain it when it should take sandboxes.`,
						});
					}}
				/>
			)}
			{poolsSource === undefined ? null : (
				<>
					<PoolNameDialog
						open={
							poolDialog?.kind === "new" || (poolDialog?.kind === "rename" && shownPool(poolDialog.pool) !== undefined)
						}
						{...(poolDialog?.kind === "rename" && shownPool(poolDialog.pool) !== undefined
							? { pool: shownPool(poolDialog.pool) as Pool }
							: {})}
						onClose={() => setPoolDialog(undefined)}
						onSave={async (name) => {
							if (poolDialog?.kind === "rename") {
								const before = shownPool(poolDialog.pool);
								changePool(poolDialog.pool, await poolsSource.rename(poolDialog.pool, name));
								setNotice({ level: "info", text: `Renamed ${before?.name ?? "the pool"} to ${name}.` });
								return;
							}
							const made = await poolsSource.create(name);
							changePool(made.id, made);
							setNotice({ level: "info", text: `Made ${made.name}. Add hosts to it, or move drained ones in.` });
						}}
					/>
					<DeletePoolDialog
						pool={poolDialog?.kind === "delete" ? shownPool(poolDialog.pool) : undefined}
						onClose={() => setPoolDialog(undefined)}
						onDelete={async (pool) => {
							await poolsSource.remove(pool.id);
							changePool(pool.id, null);
							setNotice({ level: "info", text: `Deleted ${pool.name}.` });
						}}
					/>
				</>
			)}
		</div>
	);
}

function HostsSkeleton() {
	return (
		<div className="flex flex-col gap-3 py-2" aria-busy="true">
			{[0, 1, 2].map((row) => (
				<Skeleton key={row} lines={2} />
			))}
		</div>
	);
}

/** Hosts connected and, where some of those are draining, how many take new sandboxes; vCPU in use of the total, sandboxes running, and any out of date, in a line over the table. */
function HostsSummary({ hosts }: { hosts: readonly Host[] }) {
	const { connected, taking } = hostsConnected(hosts);
	const behind = hosts.filter((host) => host.updateAvailable !== undefined && host.updating === undefined).length;
	const vcpus = hosts.reduce((sum, host) => sum + host.vcpus, 0);
	const used = hosts.reduce((sum, host) => sum + host.used.vcpus, 0);
	const sandboxes = hosts.reduce((sum, host) => sum + running(host), 0);
	const stats = [
		{ value: `${number(connected)} of ${number(hosts.length)}`, label: "connected" },
		...(taking === connected ? [] : [{ value: number(taking), label: "taking new sandboxes" }]),
		{ value: `${number(used)} of ${number(vcpus)}`, label: "vCPU in use" },
		{ value: number(sandboxes), label: sandboxes === 1 ? "sandbox running" : "sandboxes running" },
		...(behind === 0 ? [] : [{ value: number(behind), label: "out of date" }]),
	];
	return (
		<dl className="kt-host-summary m-0 flex min-w-0 flex-wrap gap-x-5 gap-y-1 text-sm">
			{stats.map((stat) => (
				<div key={stat.label} className="flex min-w-0 flex-row-reverse items-baseline gap-1.5 whitespace-nowrap">
					<dt className="text-muted">{stat.label}</dt>
					<dd className="m-0 font-medium text-fg tabular-nums">{stat.value}</dd>
				</div>
			))}
		</dl>
	);
}

/** A host's state, how long since an offline one was last seen, and its sandboxes moving off, while they are. */
function HostState({ host, now }: { host: Host; now: number }) {
	const label = (
		<StatusLabel status={HOST_STATE_STATUS[host.state]}>
			{HOST_STATE_LABELS[host.state]}
			{host.state === "offline" ? (
				<span className="text-muted" title={new Date(host.lastSeenAt).toLocaleString("en-GB")}>
					{" "}
					{compactAge(host.lastSeenAt, now)}
				</span>
			) : null}
		</StatusLabel>
	);
	if (host.evacuation?.state !== "running") return label;
	return (
		<span className="flex flex-col items-start gap-1">
			{label}
			<span className="text-sm text-muted">{evacuationRowText(host.evacuation)}</span>
		</span>
	);
}

/** Update when it's out of date, drain or undrain, Move sandboxes off, then Remove: a host's ⋯. */
function hostMenu(
	host: Host,
	onDrain: (on: boolean) => void,
	onRemove: () => void,
	onUpdate?: () => void,
	onLimit?: () => void,
	onMove?: () => void,
	onEvacuate?: () => void,
) {
	const update: MenuEntry[] =
		onUpdate === undefined || host.updateAvailable === undefined || host.updating !== undefined
			? []
			: [
					{
						kind: "item",
						id: "update",
						label: `Update to ${host.updateAvailable}`,
						icon: <DownloadIcon />,
						// It updates over its connection: an offline host is updated once it's back.
						disabled: host.state === "offline" || host.state === "joining",
						onSelect: onUpdate,
					},
				];
	const entries: MenuEntry[] = [
		...update,
		host.state === "draining"
			? { kind: "item", id: "undrain", label: "Undrain", icon: <PlayIcon />, onSelect: () => onDrain(false) }
			: {
					kind: "item",
					id: "drain",
					label: "Drain",
					icon: <PauseIcon />,
					disabled: host.state !== "online",
					onSelect: () => onDrain(true),
				},
		...(onEvacuate === undefined
			? []
			: [
					{
						kind: "item" as const,
						id: "evacuate",
						label: "Move sandboxes off",
						icon: <MoveHostIcon />,
						// Over its connection: a host away moves them once it's back; one moving them already shows it in its row.
						disabled: host.state === "offline" || host.state === "joining" || host.evacuation?.state === "running",
						onSelect: onEvacuate,
					},
				]),
		...(onMove === undefined
			? []
			: [{ kind: "item" as const, id: "move", label: "Move to pool", icon: <MoveIcon />, onSelect: onMove }]),
		...(onLimit === undefined
			? []
			: [
					{
						kind: "item" as const,
						id: "snapshot-limit",
						label: "Saved snapshot limit",
						icon: <SettingsIcon />,
						onSelect: onLimit,
					},
				]),
		{ kind: "separator", id: "sep-remove" },
		{ kind: "item", id: "remove", label: "Remove", icon: <TrashIcon />, danger: true, onSelect: onRemove },
	];
	return <Menu label={`Actions for ${host.name}`} icon={<EllipsisIcon />} entries={entries} align="end" />;
}

/** Used of total, the used figure in the text colour, with a bar under it. */
function Capacity({ used, total, unit }: { used: number; total: number; unit?: string }) {
	const share = usedShare(used, total);
	const tone = share >= 0.9 ? "bg-status-error" : share >= 0.75 ? "bg-status-approval" : "bg-muted";
	return (
		<span className="kt-capacity flex w-24 min-w-0 flex-col gap-1">
			<span className="text-muted tabular-nums">
				<span className="text-fg">{number(used)}</span> of {number(total)}
				{unit === undefined ? null : ` ${unit}`}
			</span>
			<span className="block h-1 w-full overflow-hidden rounded-mark bg-active" aria-hidden="true">
				<span className={`block h-full rounded-mark ${tone}`} style={{ width: `${Math.round(share * 100)}%` }} />
			</span>
		</span>
	);
}

/** Beside a host's state, a mark while its agent updates, couldn't, or is out of date: the versions are in its tooltip. */
function AgentMark({ host }: { host: Host }) {
	if (host.updating !== undefined)
		return (
			<Tooltip content={`Updating its agent from ${host.version} to ${host.updating.version}`}>
				<span className="flex-none text-muted">
					<Spinner size="sm" />
					<span className="kt-sr-only">Updating</span>
				</span>
			</Tooltip>
		);
	if (host.updateFailed !== undefined)
		return (
			<Tooltip content={`Updating its agent to ${host.updateFailed.version} failed. Open the host to see why.`}>
				<span className="flex-none text-status-error">
					<AlertIcon size="sm" />
					<span className="kt-sr-only">Update failed</span>
				</span>
			</Tooltip>
		);
	if (host.updateAvailable === undefined) return null;
	return (
		<Tooltip
			content={`Agent out of date: on ${host.version}, and should run ${host.updateAvailable}. Update it from ⋯.`}
		>
			<span className="flex-none text-status-approval">
				<AlertIcon size="sm" />
				<span className="kt-sr-only">Agent out of date</span>
			</span>
		</Tooltip>
	);
}

/** In an opened host, why its agent's last update failed. */
function UpdateFailure({ host, now }: { host: Host; now: number }) {
	if (host.updateFailed === undefined) return null;
	const { version, reason, at } = host.updateFailed;
	const age = compactAge(at, now);
	return (
		<Notice level="error" announce={false}>
			Updating to {version} failed {age === "now" ? "just now" : `${age} ago`}, so it's still on {host.version}. The
			host said: {reason}
		</Notice>
	);
}

/** In an opened host, that its VMs aren't confined or it hasn't said, what that keeps off it, and where to see why. */
function UnconfinedVms({ host }: { host: Host }) {
	if (host.vmsConfined !== false && host.refusesNewMicrovms !== true) return null;
	return (
		<Notice level="warning" announce={false}>
			{host.vmsConfined === false
				? "VMs on this host aren't confined: their processes share the host agent's own user."
				: "This host hasn't said whether its VMs are confined. Update its host agent so that it does."}
			{host.refusesNewMicrovms === true
				? " New microVMs go only on shared hosts that confine them, so none are placed here. Those already here carry on."
				: null}
			{host.vmsConfined === false ? " Run sudo kantel-host doctor on the machine to see why." : null}
		</Notice>
	);
}

/** In a host's row, what `UnconfinedVms` says once it's opened: that it takes no new microVMs, or that VMs aren't confined. */
function vmsNote(host: Host): string | undefined {
	if (host.refusesNewMicrovms === true) return "No new microVMs";
	return host.vmsConfined === false ? "VMs not confined" : undefined;
}

/** "Ubuntu 24.04 x86_64", when it has no /dev/kvm, that it runs isolates only, and what there is to say of its VMs (`vmsNote`). */
function Machine({ host }: { host: Host }) {
	const note = vmsNote(host);
	return (
		<span className="flex flex-col">
			<span className="text-fg">
				{host.os}{" "}
				<span className="text-muted" data-from="wide">
					{host.arch}
				</span>
			</span>
			{host.kvm ? null : <span className="text-sm text-muted">No KVM, isolates only</span>}
			{note === undefined ? null : <span className="text-sm text-status-approval">{note}</span>}
		</span>
	);
}

type RowProps = {
	host: Host;
	source: HostsSource;
	now: number;
	/** Each host's name by its ID, to name its mesh peers. */
	names: ReadonlyMap<string, string>;
	onDrain: (on: boolean) => void;
	onRemove: () => void;
	/** Absent: hosts aren't updated from here. */
	onUpdate?: () => void;
	/** Absent: the saved snapshot limit isn't set from here. */
	onLimit?: () => void;
	/** Absent: hosts aren't moved between pools from here. */
	onMove?: () => void;
	/** Absent: sandboxes aren't moved off hosts from here. */
	onEvacuate?: () => void;
	/** Its graphs show at first. */
	opened: boolean;
	/** Moves on each time it should open (Move sandboxes off began on it). */
	openings: number;
	/** Reads its sandboxes' moves off again while they run; off for stories. */
	poll: boolean;
};

/** The columns a host's row has, for its opened graphs' one cell. */
const COLUMNS = 9;

/** A row's chevron: right when it's closed, down when it's open. */
const Chevron = ({ open }: { open: boolean }) => (
	<span className="flex-none text-faint" aria-hidden="true">
		{open ? <ChevronDownIcon size="sm" /> : <ChevronRightIcon size="sm" />}
	</span>
);

function HostRow({
	host,
	source,
	now,
	names,
	onDrain,
	onRemove,
	onUpdate,
	onLimit,
	onMove,
	onEvacuate,
	opened,
	openings,
	poll,
}: RowProps) {
	const [open, setOpen] = useState(opened);
	useEffect(() => {
		if (openings > 0) setOpen(true);
	}, [openings]);
	const live = useHostUsage(source, host);
	const graphsId = `host-graphs-${host.id}`;
	const shows = source.usage !== undefined && live.status !== "off";
	return (
		<>
			<tr className={`kt-host-row hover:bg-hover ${open ? "bg-hover" : ""}`} data-host={host.id}>
				<td className={`${open ? cellOpen : cell} w-full min-w-44 max-w-0`}>
					<button
						type="button"
						className="kt-focusable -ml-1 flex min-w-0 max-w-full items-start gap-1 rounded-control px-1 text-left"
						aria-expanded={open}
						aria-controls={graphsId}
						onClick={() => setOpen(!open)}
					>
						<span className="flex h-5 items-center">
							<Chevron open={open} />
						</span>
						<span className="flex min-w-0 flex-col">
							<span className="block truncate font-medium text-fg">{host.name}</span>
							<HostLabels host={host} />
						</span>
					</button>
				</td>
				<td className={open ? cellOpen : cell}>
					<span className="flex items-center gap-2">
						<HostState host={host} now={now} />
						<AgentMark host={host} />
					</span>
				</td>
				<td className={open ? cellOpen : cell} data-from="page">
					<Machine host={host} />
				</td>
				<td className={open ? cellOpen : cell}>
					{shows ? (
						<HostCpu host={host} live={live} />
					) : (
						// The heading has the unit where every host shows this; among live percentages this one says its own.
						<Capacity
							used={host.used.vcpus}
							total={host.vcpus}
							{...(source.usage === undefined ? {} : { unit: "vCPU" })}
						/>
					)}
				</td>
				<td className={open ? cellOpen : cell}>
					{shows ? (
						<HostMemory host={host} live={live} />
					) : (
						<Capacity used={host.used.memoryGb} total={host.memoryGb} />
					)}
				</td>
				<td className={open ? cellOpen : cell} data-from="page">
					<Capacity used={host.used.diskGb} total={host.diskGb} />
				</td>
				<td className={`${open ? cellOpen : cell} text-right tabular-nums`} title={sandboxesText(host.sandboxes)}>
					{number(running(host))}
				</td>
				<td className={open ? cellOpen : cell} data-from="wide">
					<span className="font-mono text-code text-muted">{host.version}</span>
				</td>
				<td className={`${open ? cellOpen : cell} w-0 text-right`}>
					{hostMenu(host, onDrain, onRemove, onUpdate, onLimit, onMove, onEvacuate)}
				</td>
			</tr>
			{open ? (
				<tr className="kt-host-graphs bg-hover" id={graphsId}>
					<td className={`${cell} max-w-0 pt-1 pb-4 pl-8 whitespace-normal!`} colSpan={COLUMNS}>
						<div className="flex min-w-0 flex-col gap-6">
							<UpdateFailure host={host} now={now} />
							<UnconfinedVms host={host} />
							<HostEvacuationSection
								host={host}
								source={source}
								names={names}
								poll={poll}
								{...(onEvacuate === undefined ? {} : { onStart: onEvacuate })}
							/>
							<HostGraphs host={host} live={live} />
							<HostMemoryUsage host={host} />
							<HostDiskUsage host={host} now={now} />
							<HostPeers host={host} names={names} now={now} />
						</div>
					</td>
				</tr>
			) : null}
		</>
	);
}

/** A host's labels, as `key=value`, in order; nothing where it has none. */
function HostLabels({ host }: { host: Host }) {
	const labels = Object.entries(host.labels).sort(([a], [b]) => a.localeCompare(b));
	if (labels.length === 0) return null;
	return (
		<span className="block font-mono text-code wrap-anywhere whitespace-normal text-muted">
			{labels.map(([key, value]) => `${key}=${value}`).join(" ")}
		</span>
	);
}

/**
 * A phone's row: the name with its CPU line and state beside it, then the machine, its vCPU and sandboxes, its labels,
 * and ⋯. Tapping it opens its graphs under it, as its chevron says.
 */
function HostPhoneRow({
	host,
	source,
	now,
	names,
	onDrain,
	onRemove,
	onUpdate,
	onLimit,
	onMove,
	onEvacuate,
	opened,
	openings,
	poll,
}: RowProps) {
	const [open, setOpen] = useState(opened);
	useEffect(() => {
		if (openings > 0) setOpen(true);
	}, [openings]);
	const live = useHostUsage(source, host);
	const graphsId = `host-graphs-${host.id}`;
	return (
		<li className="kt-host-row flex min-w-0 flex-col gap-3 border-b border-border py-3" data-host={host.id}>
			<div className="flex min-w-0 items-center gap-2">
				<button
					type="button"
					className="kt-focusable flex min-w-0 flex-1 items-start gap-1 rounded-control text-left"
					aria-expanded={open}
					aria-controls={graphsId}
					onClick={() => setOpen(!open)}
				>
					<span className="flex h-6 items-center">
						<Chevron open={open} />
					</span>
					<span className="flex min-w-0 flex-1 flex-col gap-1">
						<span className="flex min-w-0 items-center gap-3">
							<span className="min-w-0 flex-1 truncate text-md font-medium text-fg">{host.name}</span>
							{source.usage !== undefined && live.status !== "off" ? (
								<Sparkline
									{...lineOf(seriesOf(live), (point) => point.cpu, ROW_SPAN_MS)}
									tone="cpu"
									loading={live.status === "loading"}
									label={`${host.name}'s CPU over the last 2 minutes`}
								/>
							) : null}
							<HostState host={host} now={now} />
						</span>
						<span className="flex min-w-0 flex-wrap gap-x-3 text-sm text-muted">
							<span>
								{host.os}, {host.arch}
							</span>
							<span>
								{number(host.used.vcpus)} of {number(host.vcpus)} vCPU
							</span>
							<span>{count(running(host), "sandbox", "sandboxes")}</span>
							{host.updating !== undefined ? (
								<span>Updating to {host.updating.version}</span>
							) : host.updateFailed !== undefined ? (
								<span className="text-status-error">Update failed</span>
							) : host.updateAvailable === undefined ? null : (
								<span className="text-status-approval">Out of date</span>
							)}
							{vmsNote(host) === undefined ? null : <span className="text-status-approval">{vmsNote(host)}</span>}
						</span>
						<HostLabels host={host} />
					</span>
				</button>
				{hostMenu(host, onDrain, onRemove, onUpdate, onLimit, onMove, onEvacuate)}
			</div>
			{open ? (
				<div id={graphsId} className="flex min-w-0 flex-col gap-6">
					<UpdateFailure host={host} now={now} />
					<UnconfinedVms host={host} />
					<HostEvacuationSection
						host={host}
						source={source}
						names={names}
						narrow
						poll={poll}
						{...(onEvacuate === undefined ? {} : { onStart: onEvacuate })}
					/>
					<HostGraphs host={host} live={live} narrow />
					<HostMemoryUsage host={host} narrow />
					<HostDiskUsage host={host} now={now} narrow />
					<HostPeers host={host} names={names} now={now} narrow />
				</div>
			) : null}
		</li>
	);
}

/**
 * Add host: the join command, made as it opens, the loopback warning where it needs one, the new host's name and
 * labels folded away, and a wait for the host that closes the dialog once it joins.
 */
function AddHostDialog({
	open,
	source,
	pools,
	pool,
	poolsLoading = false,
	poolsFailed = false,
	now,
	poll,
	onJoined,
	onClose,
}: {
	open: boolean;
	source: HostsSource;
	/** The pools a host may join: with more than one, a picker. */
	pools?: readonly Pool[];
	/** The pool chosen at first; absent, the default. */
	pool?: string;
	/** The pools are still being read: the command waits for them, so it isn't made twice. */
	poolsLoading?: boolean;
	/** The pools couldn't be read: the host joins the default, and the dialog says so. */
	poolsFailed?: boolean;
	now: number;
	poll: boolean;
	onJoined: (host: Host) => void;
	onClose: () => void;
}) {
	return (
		<Dialog
			open={open}
			title="Add host"
			onClose={onClose}
			actions={
				<>
					<span className="mr-auto flex items-center">{poll ? <JoinWaiting /> : null}</span>
					<Button onClick={onClose}>Done</Button>
				</>
			}
		>
			{open && poolsLoading ? (
				<div aria-busy="true">
					<Skeleton lines={2} />
				</div>
			) : open ? (
				<AddHostBody
					poolsFailed={poolsFailed}
					source={source}
					{...(pools === undefined ? {} : { pools })}
					{...(pool === undefined ? {} : { pool })}
					now={now}
					poll={poll}
					onJoined={onJoined}
				/>
			) : null}
		</Dialog>
	);
}

function AddHostBody({
	source,
	pools,
	pool: poolAtFirst,
	poolsFailed = false,
	now,
	poll,
	onJoined,
}: {
	source: HostsSource;
	pools?: readonly Pool[];
	pool?: string;
	poolsFailed?: boolean;
	now: number;
	poll: boolean;
	onJoined: (host: Host) => void;
}) {
	// The pool to join, chosen only where there is more than one: else the token names none and the host joins the
	// default. It goes with the token at once, so a change makes the command again.
	const choosing = pools !== undefined && pools.length > 1;
	const [chosen, setChosen] = useState(poolAtFirst);
	const pool = choosing
		? (pools.find((each) => each.id === chosen) ?? pools.find((each) => each.default) ?? pools[0])?.id
		: undefined;
	const [name, setName] = useState("");
	const [labelsText, setLabelsText] = useState("");
	const [input, setInput] = useState<HostJoinInput>({});
	const { labels, error: labelsError } = parseLabels(labelsText);
	const pending: HostJoinInput = {
		...(name.trim() === "" ? {} : { name: name.trim() }),
		...(Object.keys(labels).length === 0 ? {} : { labels }),
	};
	const changed = JSON.stringify(pending) !== JSON.stringify(input);
	const joining: HostJoinInput = { ...input, ...(choosing && pool !== undefined ? { pool } : {}) };
	return (
		<div className="flex min-w-0 flex-col gap-3 pt-1 text-fg">
			{choosing && pool !== undefined ? <PoolPicker pools={pools} value={pool} onChange={setChosen} /> : null}
			{poolsFailed ? (
				<Notice level="warning">Kantel couldn't read the pools, so this host joins the default pool.</Notice>
			) : null}
			<span className="text-sm font-medium">Run this on the host</span>
			<HostJoinCommand source={source} input={joining} now={now} onJoined={onJoined} poll={poll} />
			<Disclosure summary="Name and labels">
				<div className="flex min-w-0 flex-col gap-3">
					<TextField
						label="Name"
						hint="Optional. Empty uses the machine's hostname."
						value={name}
						onChange={(event) => setName(event.currentTarget.value)}
						placeholder="hetzner-fsn1-03"
						mono
						spellCheck={false}
					/>
					<TextField
						label="Labels"
						hint="Optional. Comma-separated key=value pairs."
						value={labelsText}
						onChange={(event) => setLabelsText(event.currentTarget.value)}
						placeholder="site=fsn1, tier=microvm"
						mono
						spellCheck={false}
						{...(labelsError === undefined ? {} : { error: labelsError })}
					/>
					<div>
						<Button disabled={!changed || labelsError !== undefined} onClick={() => setInput(pending)}>
							Make the command again
						</Button>
					</div>
				</div>
			</Disclosure>
		</div>
	);
}

/**
 * A limit's bytes as GB to edit, unrounded, so that reading it back (`limitBytes`) gives the same bytes: the shortest
 * decimal that does, never in exponent form.
 */
export function limitText(bytes: number): string {
	const gb = bytes / 1024 ** 3;
	for (let places = 0; places <= 12; places += 1) {
		const text = gb.toFixed(places);
		if (limitBytes(text) === bytes) return text;
	}
	return gb.toFixed(12);
}

/** The bytes a limit in GB as typed is: a whole or decimal number of GB. Undefined when it isn't one. */
export function limitBytes(text: string): number | undefined {
	const trimmed = text.trim();
	if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
	const bytes = Math.round(Number(trimmed) * 1024 ** 3);
	return bytes > 0 ? bytes : undefined;
}

/** Saved snapshot limit: how many GB of saved snapshots each account may keep on the host, or none. */
function SnapshotLimitDialog({
	host,
	onClose,
	onSet,
}: {
	host: Host | undefined;
	onClose: () => void;
	onSet: (host: Host, bytes: number | null) => Promise<void>;
}) {
	const [text, setText] = useState<string>();
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const shown = text ?? (host?.savedSnapshotLimitBytes === undefined ? "" : limitText(host.savedSnapshotLimitBytes));
	const close = () => {
		setText(undefined);
		setFailure(undefined);
		onClose();
	};
	const set = (bytes: number | null) => {
		if (host === undefined) return;
		setBusy(true);
		onSet(host, bytes).then(
			() => {
				setBusy(false);
				close();
			},
			(caught: unknown) => {
				setBusy(false);
				setFailure(messageOf(caught, "Kantel couldn't set the limit. Try again."));
			},
		);
	};
	const submit = () => {
		// Unchanged: the limit it has, byte for byte.
		const bytes =
			text === undefined && host?.savedSnapshotLimitBytes !== undefined
				? host.savedSnapshotLimitBytes
				: limitBytes(shown);
		if (bytes === undefined) {
			setFailure("Enter a number of GB, such as 50.");
			return;
		}
		set(bytes);
	};
	return (
		<Dialog
			open={host !== undefined}
			title="Saved snapshot limit"
			onClose={close}
			onSubmit={submit}
			actions={
				<>
					{host?.savedSnapshotLimitBytes === undefined ? null : (
						<Button busy={busy} onClick={() => set(null)}>
							Remove limit
						</Button>
					)}
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={shown.trim() === ""}>
						Set limit
					</Button>
				</>
			}
		>
			<p>
				How much each account may keep in saved snapshots on <strong>{host?.name}</strong>. Saving past it is refused,
				with what the account has saved here. Snapshots already saved stay.
			</p>
			<div className="pt-2">
				<TextField
					label="Limit per account (GB)"
					value={shown}
					onChange={(event) => setText(event.currentTarget.value)}
					placeholder="50"
					inputMode="decimal"
				/>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

function UpdateDialog({
	host,
	onClose,
	onUpdate,
}: {
	host: Host | undefined;
	onClose: () => void;
	onUpdate: (host: Host) => Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const close = () => {
		setFailure(undefined);
		onClose();
	};
	return (
		<Dialog
			open={host !== undefined}
			title="Update this host?"
			onClose={close}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button
						variant="primary"
						busy={busy}
						onClick={() => {
							if (host === undefined) return;
							setBusy(true);
							onUpdate(host).then(
								() => {
									setBusy(false);
									close();
								},
								(caught: unknown) => {
									setBusy(false);
									setFailure(messageOf(caught, "Kantel couldn't update it. Try again."));
								},
							);
						}}
					>
						Update
					</Button>
				</>
			}
		>
			<p>
				<strong>{host?.name}</strong> fetches kantel-host {host?.updateAvailable}, checks it against the release's
				checksums and restarts on it. Its sandboxes keep running, but SSH sessions, terminals and port connections to
				them drop for the few seconds it takes to reconnect.
			</p>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

function RemoveDialog({
	host,
	onClose,
	onRemove,
}: {
	host: Host | undefined;
	onClose: () => void;
	onRemove: (host: Host) => Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<string>();
	const close = () => {
		setFailure(undefined);
		onClose();
	};
	return (
		<Dialog
			open={host !== undefined}
			title="Remove this host?"
			onClose={close}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button
						variant="danger"
						busy={busy}
						onClick={() => {
							if (host === undefined) return;
							setBusy(true);
							onRemove(host).then(
								() => {
									setBusy(false);
									close();
								},
								(caught: unknown) => {
									setBusy(false);
									setFailure(messageOf(caught, "Kantel couldn't remove it. Try again."));
								},
							);
						}}
					>
						Remove
					</Button>
				</>
			}
		>
			<p>
				This revokes <strong>{host?.name}</strong>'s credential, so it's cut off at once. Its sandboxes can't be reached
				until it joins again.
			</p>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}
