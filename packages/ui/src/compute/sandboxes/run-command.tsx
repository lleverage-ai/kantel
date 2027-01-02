// Run a command, over a sandbox's Logs: one command line, sent as Enter or Run is pressed. What it prints is its row's, in
// the list under it, so this keeps only what is being typed. Each runs on its own: there is no terminal here, and nothing
// to type into one as it runs.

import { useRef, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { TextAreaField } from "../../primitives/controls.tsx";
import { gotNoAnswer } from "../../primitives/load.ts";
import { PlayIcon } from "../../primitives/lucide.tsx";
import { messageOf } from "../parts.tsx";

/** As tall as a pasted script may make it, in rows, before it scrolls. */
const MOST_ROWS = 8;

/** Why one couldn't be run. With no answer at all it may have started, and the same again is answered that one. */
export const runFailure = (error: unknown): string =>
	(gotNoAnswer(error) && !(error instanceof Object && "status" in error)) || error instanceof SyntaxError
		? "Kantel didn't answer, so it may have started. Press Run again to find out: it won't run twice."
		: messageOf(error, "Kantel couldn't run it. Try again.");

export function RunCommand({
	run,
	starting,
}: {
	/** Starts it, and answers whether it did; why it didn't is said by the page. */
	run: (command: string) => Promise<boolean>;
	/** Its sandbox isn't up yet: a command waits for it. */
	starting: boolean;
}) {
	const [draft, setDraft] = useState("");
	const [busy, setBusy] = useState(false);
	const form = useRef<HTMLFormElement>(null);
	const field = useRef<HTMLTextAreaElement>(null);
	const ready = draft.trim() !== "" && !busy;
	const send = async () => {
		if (!ready) return;
		setBusy(true);
		const started = await run(draft);
		setBusy(false);
		// What was typed meanwhile is the next one.
		if (started) setDraft((current) => (current === draft ? "" : current));
		// Run has nothing left to press. Someone who has gone on elsewhere is left there.
		if (form.current?.contains(document.activeElement)) field.current?.focus();
	};
	return (
		<form
			ref={form}
			className="flex min-w-0 items-start gap-2"
			onSubmit={(event) => {
				event.preventDefault();
				void send();
			}}
		>
			<TextAreaField
				ref={field}
				label="Run a command"
				hideLabel
				hint={starting ? "It starts once the sandbox is up, and runs on if you leave." : undefined}
				className="min-w-0 flex-1"
				mono
				compact
				placeholder="Run a command"
				rows={Math.min(MOST_ROWS, draft.split("\n").length)}
				value={draft}
				autoCapitalize="off"
				autoComplete="off"
				autoCorrect="off"
				spellCheck={false}
				enterKeyHint="go"
				onChange={(event) => setDraft(event.currentTarget.value)}
				onKeyDown={(event) => {
					if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
					event.preventDefault();
					void send();
				}}
			/>
			<Button type="submit" icon={<PlayIcon size="sm" />} busy={busy} disabled={draft.trim() === ""}>
				Run
			</Button>
		</form>
	);
}
