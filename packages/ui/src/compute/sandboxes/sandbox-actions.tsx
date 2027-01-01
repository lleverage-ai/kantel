// A sandbox's ⋯ menu, on its page and on its row in the list: Stop, Pause, Recover, New like this, Rename, Fork, Save
// snapshot, Auto-stop, Idle stop, Upgrade to microVM (for an isolate), Move to host (for a microVM), Restart on latest
// base (for one on an outdated base) and Delete, and the dialogs they open. The ways in (Browser, Desktop, SSH), its
// logs, egress and snapshots are on its page, not here.

import { type ReactNode, useState, useSyncExternalStore } from "react";
import { Button } from "../../primitives/button.tsx";
import { CheckboxField, SelectField, TextField } from "../../primitives/controls.tsx";
import { Dialog } from "../../primitives/dialog.tsx";
import { minutesText, plural } from "../../primitives/format.ts";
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
import { ConfirmDialog } from "../confirm-dialog.tsx";
import { useDialogChange } from "../dialog-change.ts";
import { autoStopChanges, idleStopChanges } from "../one-change.ts";
import { ACTING_STATES } from "../parts.tsx";
import { noteRunAsked } from "../run-requests.ts";
import type { Acting } from "./sandbox-acting.ts";
import { forkSandbox, NO_SNAPSHOT, unless, useForking, whyNoFork } from "./sandbox-fork.ts";
import { MoveDialog } from "./sandbox-move.tsx";

/** What an action came to, for the page to say (`ActionNotice`). */
export interface SandboxNotice {
	readonly level: "info" | "error";
	readonly text: string;
	/** The sandbox it made, to open. */
	readonly link?: { readonly name: string; readonly href: string };
	/** It's still on its way: this stays until it answers. */
	readonly busy?: true;
}

/** How long a sandbox runs before auto-stop stops it, as New sandbox and Auto-stop offer it. */
export const AUTO_STOP_CHOICES = [
	{ value: "15", label: "15 minutes" },
	{ value: "60", label: "1 hour" },
	{ value: "480", label: "8 hours" },
	{ value: "1440", label: "1 day" },
	{ value: "never", label: "Never" },
] as const;

/** How long a sandbox may go unused before its idle stop stops it, as New sandbox and Idle stop offer it. */
export const IDLE_STOP_CHOICES = [
	{ value: "never", label: "Never" },
	{ value: "15", label: "15 minutes" },
	{ value: "30", label: "30 minutes" },
	{ value: "60", label: "1 hour" },
	{ value: "240", label: "4 hours" },
] as const;

/** What counts as use, for the idle stop's fields. */
export const IDLE_STOP_HINT =
	"Unused means no commands, SSH, desktop or browser, and no traffic to its hosted ports. It keeps its disk.";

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
 * Sets a sandbox's auto-stop: one change at a time to each sandbox's, from its page or its row, even once the dialog
 * has gone, so a slow earlier one can't land after a later one and undo it. Its answer is dropped if the sandbox
 * changed meanwhile (stopped or deleted), so it can't bring back a row a Delete took away.
 */
export async function setAutoStop(
	{ source, onChange, asked }: Pick<SandboxMenuCalls, "source" | "onChange" | "asked">,
	id: string,
	minutes: number | undefined,
): Promise<void> {
	const since = asked(id);
	const changed = await autoStopChanges.run(id, async () => source.setAutoStop?.(id, minutes));
	if (changed !== undefined) onChange(changed, changed.id, since);
}

/** Sets a sandbox's idle stop, one change at a time to each sandbox's, as `setAutoStop` does its auto-stop. */
export async function setIdleStop(
	{ source, onChange, asked }: Pick<SandboxMenuCalls, "source" | "onChange" | "asked">,
	id: string,
	minutes: number | undefined,
): Promise<void> {
	const since = asked(id);
	const changed = await idleStopChanges.run(id, async () => source.setIdleStop?.(id, minutes));
	if (changed !== undefined) onChange(changed, changed.id, since);
}

/**
 * Whether a sandbox can be restarted on the latest base now: it's on an outdated one, running, stopped or failed, and
 * its host is connected (its disk is there).
 */
export const canRestartOnLatest = (sandbox: Pick<Sandbox, "state" | "base" | "hostUnreachable">): boolean =>
	sandbox.base?.outdated === true &&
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

/** Delete permanently, for one sandbox from its menu or several ticked in the list. */
export function DeleteDialog({
	sandboxes,
	progress,
	onClose,
	onDelete,
}: {
	sandboxes: readonly Sandbox[] | undefined;
	/** How far a delete of several is: the button says so while it runs. */
	progress?: string | undefined;
	onClose: () => void;
	onDelete: (boxes: readonly Sandbox[]) => Promise<void>;
}) {
	const sandbox = sandboxes?.length === 1 ? sandboxes[0] : undefined;
	return (
		<ConfirmDialog
			open={sandboxes !== undefined && sandboxes.length > 0}
			title="Delete permanently?"
			action={progress ?? "Delete"}
			what={`delete ${sandbox?.name ?? "them"}`}
			of={`delete ${sandboxes?.map(({ id }) => id)}`}
			onClose={onClose}
			onConfirm={() => sandboxes && onDelete(sandboxes)}
		>
			{sandbox !== undefined || sandboxes === undefined ? (
				<p>
					<strong>{sandbox?.name}</strong> and every snapshot of it go for good. Saved snapshots made from it stay.
				</p>
			) : (
				<p>
					<strong>{plural(sandboxes.length, "sandbox", "sandboxes")}</strong> and every snapshot of them go for good.
					Saved snapshots made from them stay.
				</p>
			)}
		</ConfirmDialog>
	);
}

/** Save snapshot: a name, and for a running microVM whether to keep its memory too (the disk alone by default). */
export function SaveSnapshotDialog({
	sandbox,
	onClose,
	onSave,
}: {
	sandbox: Sandbox | undefined;
	onClose: () => void;
	onSave: (box: Sandbox, name: string, options?: SaveSnapshotOptions) => Promise<void>;
}) {
	const [name, setName] = useState("");
	const [memory, setMemory] = useState(false);
	const { busy, failure, close, make } = useDialogChange({
		open: sandbox !== undefined,
		onClose: () => {
			setName("");
			setMemory(false);
			onClose();
		},
		what: `save ${sandbox?.name} as ${name.trim()}`,
		of: `save ${sandbox?.id} ${name.trim()}`,
	});
	// Only a running microVM has memory to keep: a stopped one is saved as its latest snapshot is.
	const running = sandbox?.state === "running";
	const live = running && sandbox.kind === "microvm";
	const submit = () => {
		if (sandbox === undefined || name.trim() === "") return;
		make(() => onSave(sandbox, name.trim(), live && memory ? { memory: true } : undefined));
	};
	return (
		<Dialog
			open={sandbox !== undefined}
			title="Save snapshot"
			onClose={close}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={name.trim() === ""}>
						Save
					</Button>
				</>
			}
		>
			{live ? (
				<p>
					Keeps <strong>{sandbox?.name}</strong>'s disk as it is now under a name until you delete it. New sandboxes of
					any size can start from it.
				</p>
			) : running ? (
				<p>
					Keeps <strong>{sandbox.name}</strong>'s files as they are now under a name until you delete it. New sandboxes
					can start from it.
				</p>
			) : (
				<p>
					Keeps <strong>{sandbox?.name}</strong>'s latest snapshot under a name until you delete it. New sandboxes can
					start from it.
				</p>
			)}
			<div className="flex flex-col gap-4 pt-2">
				<TextField
					label="Name"
					value={name}
					onChange={(event) => setName(event.currentTarget.value)}
					placeholder="node22-base"
					mono
				/>
				{live ? (
					<CheckboxField
						label="Keep its memory too"
						hint="A sandbox made from it carries on where this one is instead of starting up, but has to be the same size. It also takes as much disk space as the sandbox's memory."
						checked={memory}
						onChange={(event) => setMemory(event.currentTarget.checked)}
					/>
				) : null}
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

/**
 * Upgrade to microVM: what it keeps and what changes, then Upgrade. It answers once the microVM runs, so the dialog
 * stays open, busy, until then; a failure keeps it open with why, the isolate as it was.
 */
export function UpgradeDialog({
	sandbox,
	onClose,
	onUpgrade,
}: {
	sandbox: Sandbox | undefined;
	onClose: () => void;
	onUpgrade: (box: Sandbox) => Promise<void>;
}) {
	const change = useDialogChange({
		open: sandbox !== undefined,
		onClose,
		what: `upgrade ${sandbox?.name}`,
		of: `upgrade ${sandbox?.id}`,
		otherwise: "Its isolate is as it was.",
	});
	const { busy, failure } = change;
	const close = () => {
		if (!busy) change.close();
	};
	return (
		<Dialog
			open={sandbox !== undefined}
			title="Upgrade to a microVM?"
			onClose={close}
			actions={
				<>
					<Button onClick={close} disabled={busy}>
						Cancel
					</Button>
					<Button variant="primary" busy={busy} onClick={() => change.make(() => sandbox && onUpgrade(sandbox))}>
						{busy ? "Upgrading" : "Upgrade"}
					</Button>
				</>
			}
		>
			<p>
				{sandbox?.name === undefined ? "This isolate" : <strong className="break-all">{sandbox.name}</strong>} becomes a
				full Linux machine with git, package managers, root and Docker, with the same ID, env, environments and grants.
			</p>
			<p>
				Its files move to <span className="font-mono">/home/user/workspace</span>, and{" "}
				<span className="font-mono">/workspace</span> links there.{" "}
				{sandbox?.state === "stopped" ? "It comes back running. " : ""}From then on it costs a microVM's rate.
			</p>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

/** Restart on latest base: what it keeps and what it loses, then Restart. */
function RestartOnLatestDialog({
	sandbox,
	onClose,
	onRestart,
}: {
	sandbox: Sandbox | undefined;
	onClose: () => void;
	onRestart: (box: Sandbox) => Promise<void>;
}) {
	const latest = sandbox?.base?.latest?.version;
	return (
		<ConfirmDialog
			open={sandbox !== undefined}
			title="Restart on the latest base?"
			action="Restart"
			variant="primary"
			what={`restart ${sandbox?.name}`}
			of={`restart ${sandbox?.id}`}
			onClose={onClose}
			onConfirm={() => sandbox && onRestart(sandbox)}
		>
			<p>
				Kantel saves its disk, stops it and starts it again on{" "}
				{latest === undefined ? "the latest base" : <strong className="font-mono">{latest}</strong>}. Running processes
				and memory are lost; files on its disk stay. Nothing is patched while it runs.
			</p>
		</ConfirmDialog>
	);
}

type StopChoice = { readonly value: string; readonly label: string };

/**
 * `presets` with `value` in its place among them where it's a time they don't offer (set by the CLI or API), so a form
 * that starts from it keeps that time, not a preset's.
 */
export function stopChoices(presets: readonly StopChoice[], value: string): readonly StopChoice[] {
	if (presets.some((offered) => offered.value === value)) return presets;
	const longer = presets.findIndex((offered) => Number(offered.value) > Number(value));
	const at = longer === -1 ? presets.findLastIndex((offered) => offered.value !== "never") + 1 : longer;
	return [...presets.slice(0, at), { value, label: minutesText(Number(value)) }, ...presets.slice(at)];
}

function IdleStopDialog({
	sandbox,
	onClose,
	onSet,
}: {
	sandbox: Sandbox | undefined;
	onClose: () => void;
	onSet: (box: Sandbox, minutes: number | undefined) => Promise<void>;
}) {
	const [choice, setChoice] = useState<string>();
	const { busy, failure, close, make } = useDialogChange({
		open: sandbox !== undefined,
		onClose: () => {
			setChoice(undefined);
			onClose();
		},
		what: `change the idle stop of ${sandbox?.name}`,
		of: `idle stop ${sandbox?.id}`,
	});
	const changing = useSyncExternalStore(idleStopChanges.subscribe, idleStopChanges.changing);
	const elsewhere = !busy && sandbox !== undefined && changing.has(sandbox.id);
	// What it has now, until another is picked.
	const has = String(sandbox?.idleStopMinutes ?? "never");
	const shown = choice ?? has;
	return (
		<Dialog
			open={sandbox !== undefined}
			title="Idle stop"
			onClose={close}
			onSubmit={() => make(() => sandbox && onSet(sandbox, shown === "never" ? undefined : Number(shown)))}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy || elsewhere}>
						Save
					</Button>
				</>
			}
		>
			<div className="flex w-(--kt-card-width) max-w-full flex-col gap-2 pt-2">
				<SelectField
					label="Stop when unused for"
					value={shown}
					onChange={(event) => setChoice(event.currentTarget.value)}
					options={stopChoices(IDLE_STOP_CHOICES, has)}
				/>
				<span className="text-sm text-muted">{IDLE_STOP_HINT} Counts from now; its auto-stop still applies.</span>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

/**
 * The Auto-stop dialog's choices: first to leave it, naming what it has now where that's known, then the presets. An
 * auto-stop counts from when it's set, so choosing the time it already has is a change too: it starts again from now.
 */
export function autoStopChoices(
	minutes: number | null | undefined,
): readonly { readonly value: string; readonly label: string }[] {
	const has = minutes === undefined ? "" : ` (${minutes === null ? "never" : minutesText(minutes)})`;
	return [{ value: "", label: `No change${has}` }, ...AUTO_STOP_CHOICES];
}

function AutoStopDialog({
	sandbox,
	onClose,
	onSet,
}: {
	sandbox: Sandbox | undefined;
	onClose: () => void;
	onSet: (box: Sandbox, minutes: number | undefined) => Promise<void>;
}) {
	const [choice, setChoice] = useState("");
	const { busy, failure, close, make } = useDialogChange({
		open: sandbox !== undefined,
		onClose: () => {
			setChoice("");
			onClose();
		},
		what: `change the auto-stop of ${sandbox?.name}`,
		of: `auto-stop ${sandbox?.id}`,
	});
	// A change from another view, or from before this dialog last closed, still on its way.
	const changing = useSyncExternalStore(autoStopChanges.subscribe, autoStopChanges.changing);
	const elsewhere = !busy && sandbox !== undefined && changing.has(sandbox.id);
	return (
		<Dialog
			open={sandbox !== undefined}
			title="Auto-stop"
			onClose={close}
			onSubmit={() => {
				if (choice === "") close();
				else make(() => sandbox && onSet(sandbox, choice === "never" ? undefined : Number(choice)));
			}}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy || elsewhere}>
						Save
					</Button>
				</>
			}
		>
			<div className="flex w-(--kt-card-width) max-w-full flex-col gap-2 pt-2">
				<SelectField
					label="Stop after"
					value={choice}
					onChange={(event) => setChoice(event.currentTarget.value)}
					options={autoStopChoices(sandbox?.autoStopMinutes)}
				/>
				<span className="text-sm text-muted">Counts from when you save it.</span>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}
