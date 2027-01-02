// Run a command, over a sandbox's Logs: one command line and the folder it runs in, sent as Enter or Run is pressed.
// What it prints is its row's, in the list under it, so this keeps only what is being typed. Each runs in a shell of
// its own, so a `cd` in one says nothing of the next, and the folder is a field. There is no terminal here, and nothing
// to type into one as it runs. Up in an empty field goes back through the last ones, each with the folder it ran in.

import { type KeyboardEvent, type RefObject, useRef, useSyncExternalStore } from "react";
import { Button } from "../../primitives/button.tsx";
import { TextAreaField, TextField } from "../../primitives/controls.tsx";
import { PlayIcon } from "../../primitives/lucide.tsx";
import type { CommandLine } from "../compute-model.ts";
import { type CommandRuns, folderOf } from "./command-runs.ts";

/** As tall as a pasted script may make it, in rows, before it scrolls. */
const MOST_ROWS = 8;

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
	runs: Pick<CommandRuns, "typed" | "type" | "putBack" | "subscribe">;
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
	recent: readonly CommandLine[];
	/** A phone. */
	narrow: boolean;
}) {
	// Read here and not in the list around it: a key pressed then draws this box again, and not every row under it.
	const { command: draft, folder, filled } = useSyncExternalStore(runs.subscribe, runs.typed, runs.typed);
	const onDraft = (command: string) => runs.type({ command });
	const onFolder = (to: string | undefined) => runs.type({ folder: to });
	const form = useRef<HTMLFormElement>(null);
	/** What Up has gone back through, as it was when it began, and the folder there was. None once anything is typed. */
	const recalled = useRef<{ lines: readonly CommandLine[]; at: number; folder: string | undefined }>(undefined);
	const ready = available && draft.trim() !== "" && !busy;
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
		const from =
			draft !== ""
				? filled === undefined
					? recalled.current
					: undefined
				: by === 1
					? { lines: recent, at: -1, folder }
					: undefined;
		if (from === undefined || from.lines.length === 0) return false;
		const at = Math.min(from.at + by, from.lines.length - 1);
		const line = from.lines[at];
		recalled.current = line === undefined ? undefined : { ...from, at };
		runs.type({
			command: line?.command ?? "",
			folder: line === undefined ? from.folder : line.cwd === home ? undefined : line.cwd,
		});
		return true;
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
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
					onChange={(event) => {
						recalled.current = undefined;
						onFolder(event.currentTarget.value);
					}}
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
						!available ? (
							"It can be run once the sandbox can be reached and runs."
						) : filled !== undefined ? (
							<span className="flex flex-wrap items-center gap-x-3 gap-y-1">
								It was run elsewhere, and may have had variables, input or a time limit. Look it over, then press Run.
								{filled.replaced === undefined ? null : (
									<Button
										size="xs"
										onClick={() => {
											runs.putBack();
											field.current?.focus();
										}}
									>
										Put back what I typed
									</Button>
								)}
							</span>
						) : starting ? (
							"It starts once the sandbox is up, and runs on if you leave."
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
						recalled.current = undefined;
						onDraft(event.currentTarget.value);
					}}
					onKeyDown={onKeyDown}
				/>
				<Button type="submit" icon={<PlayIcon size="sm" />} busy={busy} disabled={!available || draft.trim() === ""}>
					Run
				</Button>
			</div>
		</form>
	);
}
