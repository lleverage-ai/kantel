// The ticked sandboxes of the list, and stopping or deleting them together. The rules are sandbox-selection.ts's.

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Button, IconButton } from "../../primitives/button.tsx";
import { keepingFocus } from "../../primitives/focus.ts";
import { numberText, plural } from "../../primitives/format.ts";
import { StopIcon } from "../../primitives/icons.tsx";
import { CloseIcon, TrashIcon } from "../../primitives/lucide.tsx";
import { type Sandbox, sandboxActions } from "../compute-model.ts";
import { isPlaceholder } from "../live-sandboxes.ts";
import { NamedFailure } from "../missed-changes.tsx";
import { unlessAskedSince } from "../run-requests.ts";
import { TickBox } from "../tick-box.tsx";
import { DeleteDialog } from "./sandbox-dialogs.tsx";
import type { RowCalls } from "./sandbox-row-actions.tsx";
import { failuresText, keepShown, retryTargets, settledInTurns, stillToDo } from "./sandbox-selection.ts";

const NO_SELECTED: readonly Sandbox[] = [];

/** Which of the `sandboxes` shown are ticked, `initial` at first. */
export function useSelection(sandboxes: readonly Sandbox[], initial: readonly string[]) {
	// The sandboxes ticked, by ID. One a search, a filter or a delete hides is dropped, so it can't come back ticked.
	const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(initial));
	const selectable = useMemo(
		() =>
			sandboxes.some((box) => isPlaceholder(box.id)) ? sandboxes.filter((box) => !isPlaceholder(box.id)) : sandboxes,
		[sandboxes],
	);
	useEffect(
		() =>
			setTicked((current) =>
				current.size === 0
					? current
					: keepShown(
							current,
							sandboxes.map((box) => box.id),
						),
			),
		[sandboxes],
	);
	const selected = useMemo(
		() => (ticked.size === 0 ? NO_SELECTED : selectable.filter((box) => ticked.has(box.id))),
		[selectable, ticked],
	);
	const all = selectable.length > 0 && selected.length === selectable.length;
	const some = selected.length > 0 && !all;
	const tickAll = (on: boolean) => setTicked(on ? new Set(selectable.map((box) => box.id)) : new Set());
	const tick = useCallback(
		(id: string, on: boolean) =>
			setTicked((current) => {
				const next = new Set(current);
				if (on) next.add(id);
				else next.delete(id);
				return next;
			}),
		[],
	);
	const untick = (ids: ReadonlySet<string>) =>
		setTicked((current) => new Set([...current].filter((id) => !ids.has(id))));
	return {
		ticked,
		selected,
		/** How many could be. */
		selectable: selectable.length,
		all,
		some,
		none: selectable.length === 0,
		tick,
		tickAll,
		untick,
	};
}

export type Selection = ReturnType<typeof useSelection>;

/**
 * Stopping and deleting the ticked ones, a few at a time, with how far that is, and the `dialog` that asks before a
 * delete.
 */
export function useBulkActions({ selected, untick }: Selection, { source, onChange, asked, onNotice }: RowCalls) {
	const [deleting, setDeleting] = useState<readonly Sandbox[]>();
	const stoppable = selected.filter(
		(box) => sandboxActions(box.state, box.unresponsive !== undefined, box.hostUnreachable === true).stop,
	);
	/** How far a bulk stop or delete under way is. */
	const [bulk, setBulk] = useState<{ readonly what: "stop" | "delete"; readonly ended: number; readonly of: number }>();
	const inBulk = async (what: "stop" | "delete", boxes: readonly Sandbox[], call: (box: Sandbox) => Promise<void>) => {
		setBulk({ what, ended: 0, of: boxes.length });
		onNotice(undefined);
		const results = await settledInTurns(boxes, call, (ended) => setBulk({ what, ended, of: boxes.length }));
		setBulk(undefined);
		return results;
	};
	const stop = async () => {
		// Each answer shows as it comes, unless that sandbox changed since (a row's own stop or delete).
		const stopOne = async ({ id }: Sandbox) => {
			const since = asked(id);
			onChange(await source.stop(id), id, since);
		};
		const results = await inBulk("stop", stoppable, unlessAskedSince(stoppable, stopOne));
		// Only those that failed stay ticked, with any ticked meanwhile.
		const failed = stillToDo(stoppable, results);
		const over = new Set(selected.filter((box) => !failed.includes(box)).map((box) => box.id));
		keepingFocus(() => untick(over));
		if (failed.length > 0) onNotice({ level: "error", text: failuresText("stop", stoppable, results) });
	};
	const remove = async (boxes: readonly Sandbox[]) => {
		const results = await inBulk("delete", boxes, async (box) => {
			await source.remove(box.id);
			onChange(null, box.id);
		});
		const gone = boxes.filter((_, at) => results[at]?.status === "fulfilled");
		if (gone.length < boxes.length) {
			// The dialog stays open on the ones that are left, so Delete again doesn't retry the deleted, unless it was
			// closed meanwhile or opened again on others.
			setDeleting((current) => retryTargets(current, boxes, results));
			throw new NamedFailure(failuresText("delete", boxes, results));
		}
		onNotice({
			level: "info",
			text: gone.length === 1 ? `Deleted ${gone[0]?.name}.` : `Deleted ${plural(gone.length, "sandbox", "sandboxes")}.`,
		});
	};
	const dialog = (
		<DeleteDialog
			sandboxes={deleting}
			progress={
				bulk?.what === "delete" && bulk.of > 1
					? `Deleting, ${numberText(bulk.ended)} of ${numberText(bulk.of)}`
					: undefined
			}
			onClose={() => setDeleting(undefined)}
			onDelete={remove}
		/>
	);
	return { bulk, stoppable, stop, askDelete: () => setDeleting(selected), dialog };
}

type BulkActions = ReturnType<typeof useBulkActions>;

/**
 * What acts on the ticked sandboxes, in the filters' place while any are. On a phone it has Select all too, which the
 * table's head has on a wide screen.
 */
export function SelectionBar({
	narrow,
	words,
	selection: { selected, all, some, tickAll },
	actions: { bulk, stoppable, stop, askDelete },
}: {
	narrow: boolean;
	/** How many are ticked (`selectedText`). */
	words: string;
	selection: Selection;
	actions: BulkActions;
}) {
	const allId = useId();
	const clear = () => keepingFocus(() => tickAll(false));
	const said = <span className="whitespace-nowrap text-fg tabular-nums">{words}</span>;
	return (
		<div className="kt-selection-bar flex min-w-0 flex-wrap items-center gap-2 text-sm">
			{narrow ? (
				<span className="mr-auto flex min-w-0 items-center gap-3">
					<TickBox touch id={allId} label="Select all" checked={all} indeterminate={some} onChange={tickAll} />
					<label htmlFor={allId} className="cursor-pointer">
						{said}
					</label>
				</span>
			) : (
				<span className="pr-2 pl-1">{said}</span>
			)}
			<Button
				size="sm"
				icon={<StopIcon size="sm" />}
				disabled={stoppable.length === 0 || bulk?.what === "delete"}
				busy={bulk?.what === "stop"}
				onClick={() => void stop()}
			>
				{bulk?.what === "stop"
					? `Stopping, ${numberText(bulk.ended)} of ${numberText(bulk.of)}`
					: // It acts at once, and only on those that run.
						`Stop${selected.length > 1 && stoppable.length > 0 ? ` ${numberText(stoppable.length)}` : ""}`}
			</Button>
			<Button size="sm" variant="danger" icon={<TrashIcon />} disabled={bulk !== undefined} onClick={askDelete}>
				Delete
			</Button>
			{narrow ? (
				<IconButton variant="ghost" label="Clear selection" icon={<CloseIcon size="sm" />} onClick={clear} />
			) : (
				<Button variant="ghost" onClick={clear}>
					Clear
				</Button>
			)}
		</div>
	);
}
