// A sandbox's auto-stop and idle stop: the times offered for them, setting them, and the dialogs its menu opens to.

import { useState, useSyncExternalStore } from "react";
import { Button } from "../../primitives/button.tsx";
import { SelectField } from "../../primitives/controls.tsx";
import { Dialog } from "../../primitives/dialog.tsx";
import { minutesText } from "../../primitives/format.ts";
import type { Sandbox } from "../compute-model.ts";
import { useDialogChange } from "../dialog-change.ts";
import { autoStopChanges, idleStopChanges } from "../one-change.ts";
import type { SandboxMenuCalls } from "./sandbox-actions.tsx";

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

export function IdleStopDialog({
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

export function AutoStopDialog({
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
