// The dialogs a sandbox's menu opens (`useSandboxMenu`) that ask once and do: Delete, Save snapshot, Upgrade to microVM and
// Restart on latest base. Those of its auto-stop and idle stop are in sandbox-stops.tsx, and Move's in sandbox-move.tsx.

import { useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { CheckboxField, TextField } from "../../primitives/controls.tsx";
import { Dialog } from "../../primitives/dialog.tsx";
import { plural } from "../../primitives/format.ts";
import type { Sandbox, SaveSnapshotOptions } from "../compute-model.ts";
import { ConfirmDialog } from "../confirm-dialog.tsx";
import { useDialogChange } from "../dialog-change.ts";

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
				full Linux machine with git, package managers, root and Docker, with the same ID, env, environments and egress
				rules.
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
export function RestartOnLatestDialog({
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
