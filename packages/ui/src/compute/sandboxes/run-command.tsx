// Run a command, over a sandbox's Logs: one command line and the folder it runs in, sent as Enter or Run is pressed.
// What it prints is its row's, in the list under it, so this keeps only what is being typed. Each runs in a shell of
// its own, so a `cd` in one says nothing of the next, and the folder is a field. There is no terminal here, and nothing
// to type into one as it runs. Up in an empty field goes back through the last ones, each with the folder it ran in.
//
// A line gets here by being typed, by Up, or by a row's Edit and run. The last two are one path (`CommandRuns.fill`),
// so both say so where the line may not be all there was to that command, and both give back what was here before.

import { type KeyboardEvent, type RefObject, useRef, useSyncExternalStore } from "react";
import { Button } from "../../primitives/button.tsx";
import { TextAreaField, TextField } from "../../primitives/controls.tsx";
import { PlayIcon } from "../../primitives/lucide.tsx";
import type { CommandLine } from "../compute-model.ts";
import { type CommandRuns, type Doubt, folderOf, type RecordedLine, type TypedRun } from "./command-runs.ts";

/** As tall as a pasted script may make it, in rows, before it scrolls. */
const MOST_ROWS = 8;

const DOUBTS: Readonly<Record<Doubt, string>> = {
	"may have started": "It may have started already. To run it again, dismiss the notice below first.",
	"may differ": "It may have run with variables, input or a time limit. Look it over, then press Run.",
};

export function RunCommand({
	runs,
	field,
	run,
	available,
	starting,
	busy,
	home,
	recent,
	narrow,
}: {
	/** Keeps what is typed, so that it outlasts this box, and empties it once the command has started. */
	runs: Pick<CommandRuns, "typed" | "type" | "fill" | "putBack" | "doubt" | "subscribe">;
	/** The command's own field, for the list around this to give focus to. */
	field: RefObject<HTMLTextAreaElement | null>;
	/** Starts a command, and is done once it has started or hasn't. The list under the box says why it hasn't. */
	run: (line: CommandLine) => Promise<void>;
	/** One can be run now. What was typed while it could is kept until it can again, and shown meanwhile. */
	available: boolean;
	/** Its sandbox isn't up yet: a command waits for it. */
	starting: boolean;
	/** One is on its way, from here or from a row. */
	busy: boolean;
	/** The sandbox's home folder, where a command runs unless told otherwise. */
	home: string;
	/** The last commands run in it, newest first. */
	recent: readonly RecordedLine[];
	/** A phone. */
	narrow: boolean;
}) {
	// Read here and not in the list around it: a key pressed then draws this box again, and not every row under it.
	const typed = useSyncExternalStore(runs.subscribe, runs.typed, runs.typed);
	const { command: draft, folder, from } = typed;
	const readDoubt = () => runs.doubt(home);
	const doubt = useSyncExternalStore(runs.subscribe, readDoubt, readDoubt);
	const onDraft = (command: string) => runs.type({ command });
	const onFolder = (to: string | undefined) => runs.type({ folder: to });
	const form = useRef<HTMLFormElement>(null);
	/** What Up goes back through, as it was when it began, and how far back it is: only while the box has `shown`. */
	const recalled = useRef<{ lines: readonly RecordedLine[]; at: number; shown: TypedRun }>(undefined);
	/** The field was emptied by a key that is still down. */
	const emptying = useRef(false);
	const startable = available && draft.trim() !== "" && doubt !== "may have started";
	const ready = startable && !busy;
	const settleFolder = () => {
		const settled = folderOf(folder ?? home, home);
		onFolder(settled === home ? undefined : settled);
		return settled;
	};
	const send = async () => {
		if (!ready) return;
		const cwd = settleFolder();
		await run({ command: draft, cwd });
		// Run has nothing left to press. Someone who has gone on elsewhere is left there.
		if (form.current?.contains(document.activeElement)) field.current?.focus();
	};
	/** Goes `by` one back, or forward again; past the newest is the empty field it began in. Whether there was any to. */
	const recall = (by: 1 | -1): boolean => {
		const began = recalled.current?.shown === typed ? recalled.current : undefined;
		const { lines, at: was } = began ?? { lines: recent, at: -1 };
		if (lines.length === 0 || (began === undefined && (draft !== "" || by === -1))) return false;
		const at = Math.min(was + by, lines.length - 1);
		const line = lines[at];
		if (line === undefined) runs.putBack();
		else runs.fill(line, home);
		recalled.current = line === undefined ? undefined : { lines, at, shown: runs.typed() };
		return true;
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		// What was typed before is back as the line that replaced it is deleted. The key held down to delete that line
		// doesn't go on to delete this too.
		if (!event.repeat) emptying.current = false;
		else if (emptying.current && (event.key === "Backspace" || event.key === "Delete")) return event.preventDefault();
		if (event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
		if (event.key === "Enter") {
			event.preventDefault();
			void send();
			return;
		}
		// Within a command of several lines they move the caret, and only from its first or last line leave it.
		const { value, selectionStart, selectionEnd } = event.currentTarget;
		const leaves =
			(event.key === "ArrowUp" && !value.slice(0, selectionStart).includes("\n")) ||
			(event.key === "ArrowDown" && !value.slice(selectionEnd).includes("\n"));
		if (leaves && !busy && recall(event.key === "ArrowUp" ? 1 : -1)) event.preventDefault();
	};
	if (!available && draft === "" && !busy) return null;
	// A folder is often typed before the command: with none typed yet, it is a draft all the same.
	const hadTyped = from !== undefined && (from.replaced.command.trim() !== "" || from.replaced.folder !== undefined);
	return (
		<form
			ref={form}
			className={`flex min-w-0 gap-2 ${narrow ? "flex-col" : "items-start"}`}
			onSubmit={(event) => {
				event.preventDefault();
				void send();
			}}
		>
			<div className={`flex items-center gap-2 ${narrow ? "min-w-0" : "flex-none"}`}>
				<span className="text-sm text-muted" aria-hidden>
					In
				</span>
				<TextField
					label="Folder"
					hideLabel
					className={narrow ? "min-w-0 flex-1" : "w-52"}
					mono
					title="The folder it runs in. Each command starts there, whatever the last one changed to."
					placeholder={home}
					value={folder ?? home}
					autoCapitalize="off"
					autoComplete="off"
					autoCorrect="off"
					spellCheck={false}
					enterKeyHint="next"
					onChange={(event) => onFolder(event.currentTarget.value)}
					onBlur={settleFolder}
					onKeyDown={(event) => {
						if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
						event.preventDefault();
						field.current?.focus();
					}}
				/>
			</div>
			<div className="flex min-w-0 flex-1 items-start gap-2">
				<TextAreaField
					ref={field}
					label="Run a command"
					hideLabel
					hint={
						!available
							? "It can be run once the sandbox can be reached and runs."
							: doubt !== undefined
								? DOUBTS[doubt]
								: starting
									? "It starts once the sandbox is up, and runs on if you leave."
									: undefined
					}
					hintAction={
						available && hadTyped ? (
							<Button
								size="xs"
								onClick={() => {
									runs.putBack();
									field.current?.focus();
								}}
							>
								Put back what I typed
							</Button>
						) : undefined
					}
					className="min-w-0 flex-1"
					mono
					compact
					placeholder={narrow || recent.length === 0 ? "Run a command" : "Run a command, or press Up for the last one"}
					rows={Math.min(MOST_ROWS, draft.split("\n").length)}
					value={draft}
					autoCapitalize="off"
					autoComplete="off"
					autoCorrect="off"
					spellCheck={false}
					enterKeyHint="go"
					onChange={(event) => {
						emptying.current = event.currentTarget.value === "";
						onDraft(event.currentTarget.value);
					}}
					onKeyDown={onKeyDown}
				/>
				<Button type="submit" icon={<PlayIcon size="sm" />} busy={busy} disabled={!startable}>
					Run
				</Button>
			</div>
			{/* Up changes the field it is pressed in, whose description isn't read out again as it changes. */}
			<span role="status" className="kt-sr-only">
				{available && doubt !== undefined ? DOUBTS[doubt] : null}
			</span>
		</form>
	);
}
