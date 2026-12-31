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

import { useMemo, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { bytesText } from "../primitives/format.ts";
import { PlusIcon } from "../primitives/icons.tsx";
import { DownloadIcon } from "../primitives/lucide.tsx";
import { EmptyState, Notice } from "../primitives/surface.tsx";
import type { Host, HostingMode, HostsSource, Pool } from "./compute-model.ts";
import { AddHostDialog } from "./host-add.tsx";
import { RemoveDialog, SnapshotLimitDialog, UpdateDialog } from "./host-dialogs.tsx";
import { EvacuateDialog } from "./host-evacuation.tsx";
import {
	DeletePoolDialog,
	MoveHostDialog,
	oneAtATime,
	type PoolActions,
	type PoolGroup,
	PoolNameDialog,
	poolGroups,
} from "./host-pools.tsx";
import type { HostActions, HostRowProps } from "./host-row.tsx";
import { HostsList, HostsSkeleton } from "./hosts-list.tsx";
import { useHosts, usePools } from "./hosts-read.ts";
import { computePage, messageOf } from "./parts.tsx";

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

/** The dialog that's open: Add host, on the pool whose menu opened it, one over a host by ID, or a pool's. */
type HostsDialog =
	| { readonly kind: "add"; readonly pool?: string | undefined }
	| { readonly kind: "update" | "limit" | "move" | "evacuate"; readonly host: string }
	| { readonly kind: "remove"; readonly host: Host }
	| PoolDialogState;

/** The dialog a story, or an `?add` link, opens at once. */
function dialogAtFirst(props: HostsPageProps): HostsDialog | undefined {
	if (props.adding) return { kind: "add", pool: props.addingTo };
	if (props.confirmUpdate !== undefined) return { kind: "update", host: props.confirmUpdate };
	if (props.limiting !== undefined) return { kind: "limit", host: props.limiting };
	if (props.moving !== undefined) return { kind: "move", host: props.moving };
	if (props.evacuating !== undefined) return { kind: "evacuate", host: props.evacuating };
	return props.poolDialog;
}

/** What the page last did, over the list, and saying it: a change made, or why one couldn't be. */
function useSaid() {
	const [notice, setNotice] = useState<{ readonly level: "info" | "error"; readonly text: string }>();
	return {
		notice,
		dismiss: () => setNotice(undefined),
		say: (text: string) => setNotice({ level: "info", text }),
		sayFailed: (caught: unknown, otherwise: string) =>
			setNotice({ level: "error", text: messageOf(caught, otherwise) }),
	};
}

type Say = ReturnType<typeof useSaid>;

/** Check for updates: Kantel's latest release read again now, rather than within the hour. Absent where it can't be. */
function useUpdateCheck(check: HostsSource["checkForUpdates"], { say, sayFailed }: Say, reload: () => void) {
	const [checking, setChecking] = useState(false);
	if (check === undefined) return undefined;
	return {
		checking,
		run: async () => {
			setChecking(true);
			try {
				const { latestVersion } = await check();
				say(
					latestVersion === undefined
						? "Kantel couldn't find a kantel-host release."
						: `The latest kantel-host is ${latestVersion}. Hosts behind it show Update.`,
				);
				reload();
			} catch (caught) {
				sayFailed(caught, "Kantel couldn't check for updates. Try again.");
			} finally {
				setChecking(false);
			}
		},
	};
}

/**
 * Make default, one change at a time, from any pool's menu: Kantel makes the one it handles last the default, so two in
 * flight could land in either order. It is greyed out on every pool until the change settles.
 */
function useMakeDefault(source: HostsSource, { say, sayFailed }: Say, change: (id: string, pool: Pool) => void) {
	const [gate] = useState(oneAtATime);
	const [defaulting, setDefaulting] = useState(false);
	const makeDefault = (pool: Pool) =>
		gate.run(async () => {
			if (source.pools === undefined) return;
			setDefaulting(true);
			try {
				change(pool.id, await source.pools.makeDefault(pool.id));
				say(`${pool.name} is the default pool now. New hosts join it unless you choose another.`);
			} catch (caught) {
				sayFailed(caught, `Kantel couldn't make ${pool.name} the default. Try again.`);
			} finally {
				setDefaulting(false);
			}
		});
	return { defaulting, makeDefault };
}

export function HostsPage(props: HostsPageProps) {
	const { source, now: fixedNow, hosting, owner, narrow = false, poll = true, opened } = props;
	const read = useHosts(source, poll);
	const { hosts, change, reload } = read;
	const poolsRead = usePools(source, read.listed);
	const { pools } = poolsRead;
	const [dialog, setDialog] = useState(() => dialogAtFirst(props));
	// Rows asked to open (each time Move sandboxes off begins on one), by host ID.
	const [openings, setOpenings] = useState<ReadonlyMap<string, number>>(new Map());
	const said = useSaid();
	const { notice, say, sayFailed } = said;
	// The deployment's hosts only.
	const updates = useUpdateCheck(owner === undefined ? source.checkForUpdates : undefined, said, reload);
	const { defaulting, makeDefault } = useMakeDefault(source, said, poolsRead.change);
	const now = fixedNow ?? Date.now();

	// A super-admin's list has accounts' own hosts too, which are in their accounts' pools, not the deployment's: they
	// are listed after the deployment's pools, and aren't moved from here.
	const ofDeployment = (host: Host) => owner !== undefined || host.accountId === undefined;
	// Each host's name by its ID, which names an opened host's mesh peers.
	const names = useMemo(() => new Map((hosts ?? []).map((host) => [host.id, host.name])), [hosts]);

	const drain = async (host: Host, on: boolean) => {
		// Shown at once; the answer replaces it, and a failure puts it back.
		change(host.id, { ...host, state: on ? "draining" : "online" });
		try {
			change(host.id, await (on ? source.drain(host.id) : source.undrain(host.id)));
			say(
				on
					? `Draining ${host.name}. No new sandboxes land on it; the ones running keep running.`
					: `${host.name} takes new sandboxes again.`,
			);
		} catch (caught) {
			change(host.id, host);
			sayFailed(caught, `Kantel couldn't ${on ? "drain" : "undrain"} ${host.name}. Try again.`);
		}
	};
	// Move to pool, where the source moves hosts and there is another pool to move one to.
	const moves = source.move !== undefined && pools !== undefined && pools.length > 1;
	const hostActions = (host: Host): HostActions => ({
		onDrain: (on) => void drain(host, on),
		onRemove: () => setDialog({ kind: "remove", host }),
		...(source.update === undefined ? {} : { onUpdate: () => setDialog({ kind: "update", host: host.id }) }),
		...(source.setSnapshotLimit === undefined ? {} : { onLimit: () => setDialog({ kind: "limit", host: host.id }) }),
		...(moves && ofDeployment(host) ? { onMove: () => setDialog({ kind: "move", host: host.id }) } : {}),
		...(source.evacuate === undefined ? {} : { onEvacuate: () => setDialog({ kind: "evacuate", host: host.id }) }),
	});
	const row = (host: Host): HostRowProps => ({
		host,
		source,
		now,
		names,
		actions: hostActions(host),
		opened: host.id === opened,
		openings: openings.get(host.id) ?? 0,
		poll,
	});
	const poolActions = ({ pool }: PoolGroup): PoolActions => ({
		onAdd: () => setDialog({ kind: "add", pool: pool.id }),
		onRename: () => setDialog({ kind: "rename", pool: pool.id }),
		onMakeDefault: () => void makeDefault(pool),
		defaulting,
		onDelete: () => setDialog({ kind: "delete", pool: pool.id }),
	});
	const openAdd = () => setDialog({ kind: "add" });

	return (
		<div className={computePage}>
			{/* The title and Add on one line, on a phone too, as Sandboxes has them. */}
			<header className="kt-page-header flex min-h-(--kt-page-header-height) min-w-0 items-center justify-between gap-4 border-b border-border pb-3">
				<h1 className={`kt-page-header-title m-0 flex-none font-strong leading-tight text-fg text-heading`}>Hosts</h1>
				{/* The buttons wrap under one another before the title is cut short. */}
				<div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
					{updates === undefined ? null : (
						<Button
							size="md"
							icon={<DownloadIcon size="sm" />}
							busy={updates.checking}
							onClick={() => void updates.run()}
						>
							{narrow ? "Updates" : "Check for updates"}
						</Button>
					)}
					{source.pools === undefined || pools === undefined ? null : (
						<Button size="md" onClick={() => setDialog({ kind: "new" })}>
							New pool
						</Button>
					)}
					<Button variant="primary" size="md" icon={<PlusIcon size="sm" />} onClick={openAdd}>
						{narrow ? "Add" : "Add host"}
					</Button>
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
						<Button size="xs" variant="ghost" onClick={said.dismiss}>
							Dismiss
						</Button>
					}
				>
					{notice.text}
				</Notice>
			)}
			{poolsRead.failed === undefined ? null : (
				<Notice
					level="error"
					action={
						<Button size="sm" onClick={poolsRead.reload}>
							Try again
						</Button>
					}
				>
					{messageOf(poolsRead.failed.error, "Kantel couldn't read the pools, so the hosts aren't grouped by pool.")}
				</Notice>
			)}
			{read.failed !== undefined ? (
				<Notice
					level="error"
					action={
						<Button size="sm" onClick={reload}>
							Try again
						</Button>
					}
				>
					{messageOf(read.failed.error, "Kantel couldn't read the hosts.")}
				</Notice>
			) : hosts === undefined || poolsRead.loading ? (
				<HostsSkeleton />
			) : pools === undefined && hosts.length === 0 ? (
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
				<HostsList
					hosts={hosts}
					pools={pools && poolGroups(hosts.filter(ofDeployment), pools)}
					accountHosts={hosts.filter((host) => !ofDeployment(host))}
					poolActions={poolActions}
					usage={source.usage !== undefined}
					narrow={narrow}
					row={row}
				/>
			)}
			<HostsDialogs
				source={source}
				read={read}
				poolsRead={poolsRead}
				dialog={dialog}
				onClose={(kind) => setDialog((open) => (open?.kind === kind ? undefined : open))}
				onEvacuating={(host) =>
					setOpenings((current) => new Map(current).set(host.id, (current.get(host.id) ?? 0) + 1))
				}
				say={say}
				now={now}
				poll={poll}
			/>
		</div>
	);
}

/** The dialogs over the page, each making its change, showing it in the list at once and saying what it did. */
function HostsDialogs({
	source,
	read: { hosts, change, reload },
	poolsRead,
	dialog,
	onClose,
	onEvacuating,
	say,
	now,
	poll,
}: {
	source: HostsSource;
	read: ReturnType<typeof useHosts>;
	poolsRead: ReturnType<typeof usePools>;
	dialog: HostsDialog | undefined;
	/** Closes the dialog that is done with. A change that settles once another is open leaves that one be. */
	onClose: (kind: HostsDialog["kind"]) => void;
	/** A host's sandboxes began moving off it. */
	onEvacuating: (host: Host) => void;
	say: (text: string) => void;
	now: number;
	poll: boolean;
}) {
	const { pools } = poolsRead;
	// As last read, so a dialog's host is up to date.
	const hostIn = (kind: "update" | "limit" | "move" | "evacuate") =>
		dialog?.kind === kind ? hosts?.find((host) => host.id === dialog.host) : undefined;
	return (
		<>
			<AddHostDialog
				open={dialog?.kind === "add"}
				source={source}
				{...(pools === undefined ? {} : { pools })}
				{...(dialog?.kind !== "add" || dialog.pool === undefined ? {} : { pool: dialog.pool })}
				poolsLoading={poolsRead.loading}
				poolsFailed={poolsRead.failed !== undefined}
				now={now}
				poll={poll}
				onJoined={(host) => {
					onClose("add");
					say(`${host.name} joined. It shows as Online once its agent checks in.`);
					reload();
				}}
				onClose={() => {
					onClose("add");
					// A host that ran its command shows up as Joining on the next read.
					reload();
				}}
			/>
			<UpdateDialog
				host={hostIn("update")}
				onClose={() => onClose("update")}
				onConfirm={async (host) => {
					if (source.update === undefined) return;
					const updated = await source.update(host.id);
					change(host.id, updated);
					say(
						`Updating ${host.name} to ${updated.updating?.version ?? host.updateAvailable}. It's back in a few seconds; its sandboxes keep running.`,
					);
				}}
			/>
			<SnapshotLimitDialog
				host={hostIn("limit")}
				onClose={() => onClose("limit")}
				onSet={async (host, bytes) => {
					if (source.setSnapshotLimit === undefined) return;
					change(host.id, await source.setSnapshotLimit(host.id, bytes));
					say(
						bytes === null
							? `No limit on saved snapshots on ${host.name} now.`
							: `Each account may keep ${bytesText(bytes)} of saved snapshots on ${host.name} now.`,
					);
				}}
			/>
			<RemoveDialog
				host={dialog?.kind === "remove" ? dialog.host : undefined}
				onClose={() => onClose("remove")}
				onConfirm={async (host) => {
					await source.remove(host.id);
					change(host.id, null);
					say(`Removed ${host.name}. Its credential no longer works.`);
				}}
			/>
			<EvacuateDialog
				host={hostIn("evacuate")}
				onClose={() => onClose("evacuate")}
				onStart={async (host) => {
					if (source.evacuate === undefined) return;
					const begun = await source.evacuate(host.id);
					const { sandboxes: _sandboxes, ...progress } = begun;
					change(host.id, { ...host, state: "draining", evacuation: progress });
					onEvacuating(host);
					say(
						begun.remaining === 0
							? `${host.name} is drained. None of its sandboxes can move: its row says why.`
							: `Moving ${begun.remaining.toLocaleString("en-GB")} ${begun.remaining === 1 ? "sandbox" : "sandboxes"} off ${host.name}, two at a time. Its row shows each one.`,
					);
				}}
			/>
			{pools === undefined ? null : (
				<MoveHostDialog
					host={hostIn("move")}
					pools={pools}
					onClose={() => onClose("move")}
					onDrain={async (host) => {
						change(host.id, await source.drain(host.id));
					}}
					onMove={async (host, pool) => {
						if (source.move === undefined) return;
						change(host.id, await source.move(host.id, pool.id));
						poolsRead.reload();
						say(`Moved ${host.name} to ${pool.name}. It's still drained: undrain it when it should take sandboxes.`);
					}}
				/>
			)}
			{source.pools === undefined ? null : (
				<PoolDialogs
					source={source.pools}
					pools={pools}
					dialog={dialog}
					onClose={onClose}
					change={poolsRead.change}
					say={say}
				/>
			)}
		</>
	);
}

/** New pool, and Rename and Delete of one. */
function PoolDialogs({
	source,
	pools,
	dialog,
	onClose,
	change,
	say,
}: {
	source: NonNullable<HostsSource["pools"]>;
	pools: readonly Pool[] | undefined;
	dialog: HostsDialog | undefined;
	onClose: (kind: HostsDialog["kind"]) => void;
	change: (id: string, pool: Pool | null) => void;
	say: (text: string) => void;
}) {
	const poolIn = (kind: "rename" | "delete") =>
		dialog?.kind === kind ? pools?.find((pool) => pool.id === dialog.pool) : undefined;
	const renaming = poolIn("rename");
	return (
		<>
			<PoolNameDialog
				open={dialog?.kind === "new" || renaming !== undefined}
				{...(renaming === undefined ? {} : { pool: renaming })}
				onClose={() => onClose(renaming === undefined ? "new" : "rename")}
				onSave={async (name) => {
					if (renaming !== undefined) {
						change(renaming.id, await source.rename(renaming.id, name));
						say(`Renamed ${renaming.name} to ${name}.`);
						return;
					}
					const made = await source.create(name);
					change(made.id, made);
					say(`Made ${made.name}. Add hosts to it, or move drained ones in.`);
				}}
			/>
			<DeletePoolDialog
				pool={poolIn("delete")}
				onClose={() => onClose("delete")}
				onDelete={async (pool) => {
					await source.remove(pool.id);
					change(pool.id, null);
					say(`Deleted ${pool.name}.`);
				}}
			/>
		</>
	);
}
