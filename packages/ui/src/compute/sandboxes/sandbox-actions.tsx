// A sandbox's ⋯ menu, on its page and on its row in the list: Stop, Pause, Recover, New like this, Rename, Fork, Save
// snapshot, Auto-stop, Idle stop, Upgrade to microVM (for an isolate), Move to host (for a microVM), Restart on latest
// base (for one on an outdated base) and Delete, and the dialogs they open. The ways in (Browser, Desktop, SSH), its
// logs, egress and snapshots are on its page, not here.

import { type ReactNode, useState } from "react";
import { ClockIcon, ForkIcon, PencilIcon, PlusIcon, StopIcon } from "../../primitives/icons.tsx";
import {
	MoveHostIcon,
	PauseIcon,
	ReconnectIcon,
	ReplayIcon,
	ServerIcon,
	SnapshotIcon,
	TrashIcon,
} from "../../primitives/lucide.tsx";
import type { MenuEntry } from "../../primitives/menu.tsx";
import {
	HOST_UNREACHABLE_LABEL,
	mayStart,
	SANDBOX_STATE_LABELS,
	type Sandbox,
	type SandboxesSource,
	type SavedSnapshot,
	type SaveSnapshotOptions,
	sandboxActions,
	sandboxMoving,
	sandboxStep,
	UNRESPONSIVE_LABEL,
	whyNoMove,
} from "../compute-model.ts";
import { ACTING_STATES } from "../parts.tsx";
import { noteRunAsked } from "../run-requests.ts";
import type { Acting } from "./sandbox-acting.ts";
import { DeleteDialog, RestartOnLatestDialog, SaveSnapshotDialog, UpgradeDialog } from "./sandbox-dialogs.tsx";
import { forkSandbox, NO_SNAPSHOT, unless, useForking, whyNoFork } from "./sandbox-fork.ts";
import { MoveDialog } from "./sandbox-move.tsx";
import { AutoStopDialog, IdleStopDialog, setAutoStop, setIdleStop } from "./sandbox-stops.tsx";

/** What an action came to, for the page to say (`ActionNotice`). */
export interface SandboxNotice {
	readonly level: "info" | "error";
	readonly text: string;
	/** The sandbox it made, to open. */
	readonly link?: { readonly name: string; readonly href: string };
	/** It's still on its way: this stays until it answers. */
	readonly busy?: true;
}

export interface SandboxMenuCalls {
	readonly source: SandboxesSource;
	/** Saves a sandbox's latest snapshot under a name; without it there's no Save snapshot. */
	readonly save?:
		| ((sandboxId: string, name: string, options?: SaveSnapshotOptions) => Promise<SavedSnapshot>)
		| undefined;
	/** Opens New sandbox set as this one is; without it there's no New like this. */
	readonly onLike?: ((box: Sandbox) => void) | undefined;
	/**
	 * A sandbox changed or was made (a fork); `null` when it was deleted. `asked`, where given, is what `asked` read as the
	 * call was made: the answer is dropped if the sandbox changed since (a Stop or a Delete that answered first).
	 */
	readonly onChange: (box: Sandbox | null, id: string, asked?: number) => void;
	/** Where a sandbox's changes have got to, as the list or its page counts them (`ChangeCounter`). */
	readonly asked: (id: string) => number;
	/** What an action came to; undefined as one starts, which takes the last one's away. */
	readonly onNotice: (notice: SandboxNotice | undefined) => void;
	/** A sandbox's page, to link a fork's from its notice. */
	readonly sandboxHref?: ((sandboxId: string) => string) | undefined;
}

/**
 * Whether a sandbox can be restarted on the latest base now: it's on an outdated one, running, stopped or failed in a way
 * it may start from, and its host is connected (its disk is there).
 */
export const canRestartOnLatest = (
	sandbox: Pick<Sandbox, "state" | "base" | "hostUnreachable" | "nextStep">,
): boolean =>
	sandbox.base?.outdated === true &&
	mayStart(sandbox) &&
	sandbox.hostUnreachable !== true &&
	(sandbox.state === "running" || sandbox.state === "stopped" || sandbox.state === "error");

/** Why an isolate can't be upgraded to a microVM now, undefined where it can: running or stopped, its host (its files) connected. */
export function whyNoUpgrade({
	state,
	hostUnreachable,
}: Pick<Sandbox, "state" | "hostUnreachable">): string | undefined {
	if (hostUnreachable === true) return HOST_UNREACHABLE_LABEL;
	return state === "running" || state === "stopped" ? undefined : SANDBOX_STATE_LABELS[state];
}

/** What keeps something that needs it running and answering from being done, undefined where nothing does. */
function whyNotRunning({
	state,
	unresponsive,
	hostUnreachable,
}: Pick<Sandbox, "state" | "unresponsive" | "hostUnreachable">): string | undefined {
	if (state !== "running") return sandboxMoving(state) ? SANDBOX_STATE_LABELS[state] : "Not running";
	if (hostUnreachable === true) return HOST_UNREACHABLE_LABEL;
	return unresponsive === undefined ? undefined : UNRESPONSIVE_LABEL;
}

/**
 * Why a snapshot of a sandbox can't be saved now, undefined where it can: a running one's disk is saved as it is then,
 * any other's latest snapshot, and either is on its host.
 */
export function whyNoSave(sandbox: Pick<Sandbox, "state" | "snapshot" | "hostUnreachable">): string | undefined {
	if (sandbox.hostUnreachable === true) return HOST_UNREACHABLE_LABEL;
	return sandbox.state === "running" || sandbox.snapshot !== undefined ? undefined : NO_SNAPSHOT;
}

/** A dialog the menu opens. */
type MenuDialog = "delete" | "save" | "auto-stop" | "idle-stop" | "restart" | "upgrade" | "move";

/** Whether Stop is in the menu, where it isn't a button beside it: `able`, only while it can be stopped. */
export type StopInMenu = "always" | "able" | "never";

const item = (
	id: string,
	label: string,
	icon: ReactNode,
	onSelect: () => void,
	more: { readonly disabled?: boolean; readonly detail?: string; readonly danger?: true } = {},
): Extract<MenuEntry, { kind: "item" }> => ({ kind: "item", id, label, icon, ...more, onSelect });

/**
 * The menu's items. Each is there whatever the state, disabled with why when it can't be done now, so the menu doesn't change
 * shape under the pointer; Recover and Restart on latest base are there only while they can be done. A lost one, which
 * nothing brings back, has New like this and Delete alone.
 */
function menuEntries(
	sandbox: Sandbox,
	calls: SandboxMenuCalls,
	{ act, busy, rename }: Pick<Acting, "act" | "busy" | "rename">,
	{ stop, forking, open }: { stop: StopInMenu; forking: boolean; open: (dialog: MenuDialog) => void },
): readonly MenuEntry[] {
	const { source, save, onLike } = calls;
	const like =
		onLike === undefined ? [] : [item("like", "New like this", <PlusIcon size="sm" />, () => onLike(sandbox))];
	const remove = item("delete", "Delete", <TrashIcon />, () => open("delete"), { danger: true });
	if (sandbox.state === "lost") return [...like, remove];

	const can = sandboxActions(sandbox.state, sandbox.unresponsive !== undefined, sandbox.hostUnreachable === true);
	const counting = sandbox.state === "running" || sandbox.state === "starting";
	const notCounting = unless(counting ? undefined : whyNotRunning(sandbox));
	// Stop, Pause and Recover wait for the one on its way.
	const asked = busy === undefined ? undefined : SANDBOX_STATE_LABELS[ACTING_STATES[busy]];
	const ask = (what: "stop" | "pause" | "recover", label: string, icon: ReactNode) =>
		item(what, label, icon, () => void act(what), unless(asked ?? (can[what] ? undefined : whyNotRunning(sandbox))));
	const lifecycle = [
		...(stop === "always" || (stop === "able" && can.stop) ? [ask("stop", "Stop", <StopIcon size="sm" />)] : []),
		...(sandbox.pausable === true ? [ask("pause", "Pause", <PauseIcon size="sm" />)] : []),
		// Where Recover isn't its button.
		...(sandboxStep(sandbox).recover ? [ask("recover", "Recover", <ReconnectIcon size="sm" />)] : []),
	];
	const clock = <ClockIcon size="sm" />;
	return [
		...lifecycle,
		...(lifecycle.length === 0 ? [] : [{ kind: "separator" as const, id: "sep-stop" }]),
		...like,
		...(source.rename === undefined ? [] : [item("rename", "Rename", <PencilIcon size="sm" />, rename)]),
		item(
			"fork",
			forking ? "Forking" : "Fork",
			<ForkIcon size="sm" />,
			() => forkSandbox(calls, sandbox),
			forking ? { disabled: true } : unless(whyNoFork(sandbox)),
		),
		...(save === undefined
			? []
			: [item("save", "Save snapshot", <SnapshotIcon />, () => open("save"), unless(whyNoSave(sandbox)))]),
		...(source.setAutoStop === undefined
			? []
			: [item("auto-stop", "Auto-stop", clock, () => open("auto-stop"), notCounting)]),
		...(source.setIdleStop === undefined
			? []
			: [item("idle-stop", "Idle stop", clock, () => open("idle-stop"), notCounting)]),
		...(source.upgrade === undefined || sandbox.kind !== "isolate"
			? []
			: [
					item(
						"upgrade",
						"Upgrade to microVM",
						<ServerIcon size="sm" />,
						() => open("upgrade"),
						unless(whyNoUpgrade(sandbox)),
					),
				]),
		...(source.move === undefined || source.moveTargets === undefined || sandbox.kind !== "microvm"
			? []
			: [item("move", "Move to host", <MoveHostIcon size="sm" />, () => open("move"), unless(whyNoMove(sandbox)))]),
		...(source.restartOnLatest === undefined || !canRestartOnLatest(sandbox)
			? []
			: [item("restart-on-latest", "Restart on latest base", <ReplayIcon size="sm" />, () => open("restart"))]),
		{ kind: "separator", id: "sep-delete" },
		remove,
	];
}

/**
 * The menu of a sandbox, for its row and its page, and the dialogs it opens (render `dialogs` once beside it).
 * `restartOnLatest` and `saveSnapshot` open theirs from elsewhere on the page (its notice, its Snapshots tab), where
 * they can be done.
 */
export function useSandboxMenu(
	sandbox: Sandbox | undefined,
	calls: SandboxMenuCalls,
	acting: Pick<Acting, "act" | "busy" | "rename">,
	stop: StopInMenu,
): { entries: readonly MenuEntry[]; dialogs: ReactNode; restartOnLatest?: () => void; saveSnapshot?: () => void } {
	const { source, save, onChange, asked, onNotice } = calls;
	const forking = useForking(sandbox?.id ?? "");
	const [open, setOpen] = useState<MenuDialog>();
	const close = () => setOpen(undefined);
	const { restartOnLatest, move, moveTargets } = source;
	const restartable = sandbox !== undefined && restartOnLatest !== undefined && canRestartOnLatest(sandbox);
	const entries = sandbox === undefined ? [] : menuEntries(sandbox, calls, acting, { stop, forking, open: setOpen });

	const dialogs = (
		<>
			<DeleteDialog
				sandboxes={open === "delete" && sandbox !== undefined ? [sandbox] : undefined}
				onClose={close}
				onDelete={async ([box]) => {
					if (box === undefined) return;
					noteRunAsked(box.id);
					await source.remove(box.id);
					onChange(null, box.id);
					onNotice({ level: "info", text: `Deleted ${box.name}.` });
				}}
			/>
			{save === undefined ? null : (
				<SaveSnapshotDialog
					sandbox={open === "save" ? sandbox : undefined}
					onClose={close}
					onSave={async (box, name, options) => {
						await save(box.id, name, options);
						onNotice({ level: "info", text: `Saved ${box.name} as ${name}.` });
					}}
				/>
			)}
			{source.setAutoStop === undefined ? null : (
				<AutoStopDialog
					sandbox={open === "auto-stop" ? sandbox : undefined}
					onClose={close}
					onSet={(box, minutes) => setAutoStop(calls, box.id, minutes)}
				/>
			)}
			{source.setIdleStop === undefined ? null : (
				<IdleStopDialog
					sandbox={open === "idle-stop" ? sandbox : undefined}
					onClose={close}
					onSet={(box, minutes) => setIdleStop(calls, box.id, minutes)}
				/>
			)}
			{source.upgrade === undefined ? null : (
				<UpgradeDialog
					sandbox={open === "upgrade" ? sandbox : undefined}
					onClose={close}
					onUpgrade={async (box) => {
						const since = asked(box.id);
						noteRunAsked(box.id);
						const upgraded = await source.upgrade?.(box.id);
						if (upgraded === undefined) return;
						onChange(upgraded, upgraded.id, since);
						onNotice({
							level: "info",
							text: `${box.name} is a microVM now. Its files are in /home/user/workspace, and /workspace links there.`,
						});
					}}
				/>
			)}
			{move === undefined || moveTargets === undefined ? null : (
				<MoveDialog
					sandbox={open === "move" ? sandbox : undefined}
					targets={(box) => moveTargets(box)}
					onClose={close}
					onMove={async (box, choice) => {
						// As an upgrade's: an answer overtaken by a later change to it (a Delete) is dropped.
						const since = asked(box.id);
						noteRunAsked(box.id);
						const moved = await move(box.id, choice);
						onChange(moved, moved.id, since);
						onNotice({
							level: "info",
							text: `Moved ${box.name}${moved.hostName === undefined ? "" : ` to ${moved.hostName}`}.`,
						});
					}}
				/>
			)}
			{restartOnLatest === undefined ? null : (
				<RestartOnLatestDialog
					sandbox={open === "restart" ? sandbox : undefined}
					onClose={close}
					onRestart={async (box) => {
						// As the row's own calls: an answer overtaken by a later change to it (a Delete) is dropped.
						const since = asked(box.id);
						noteRunAsked(box.id);
						const restarted = await source.restartOnLatest?.(box.id);
						if (restarted === undefined) return;
						onChange(restarted, restarted.id, since);
						onNotice({
							level: "info",
							text: `Restarting ${box.name} on ${box.base?.latest?.version ?? "the latest base"}.`,
						});
					}}
				/>
			)}
		</>
	);
	// Each takes away what the last action came to.
	const afresh = entries.map((entry) =>
		entry.kind === "item"
			? {
					...entry,
					onSelect: () => {
						onNotice(undefined);
						entry.onSelect();
					},
				}
			: entry,
	);
	const savable =
		sandbox !== undefined && sandbox.state !== "lost" && save !== undefined && whyNoSave(sandbox) === undefined;
	return {
		entries: afresh,
		dialogs,
		...(restartable ? { restartOnLatest: () => setOpen("restart") } : {}),
		...(savable ? { saveSnapshot: () => setOpen("save") } : {}),
	};
}
