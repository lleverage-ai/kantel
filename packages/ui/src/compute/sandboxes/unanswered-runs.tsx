// The notices over a sandbox's Logs for commands that may have started: Kantel never answered, so nothing here can say.
// Try again finds out. It sends the run again under its first key, which starts it only if it hadn't.

import { Button } from "../../primitives/button.tsx";
import { keepingFocus } from "../../primitives/focus.ts";
import { Notice } from "../../primitives/surface.tsx";
import type { UnansweredRun } from "./command-runs.ts";

/** How much of a command a sentence names it by. */
const NAMED_MAX = 80;

/** A command as a sentence names it: the start of its first line. */
const shortLine = (command: string): string => {
	const [first = "", ...rest] = command.trim().split("\n");
	return rest.length === 0 && first.length <= NAMED_MAX ? first : `${first.slice(0, NAMED_MAX)}…`;
};

export function UnansweredRuns({
	unanswered,
	starting,
	available,
	onTryAgain,
	onDismiss,
}: {
	unanswered: readonly UnansweredRun[];
	/** What was pressed for the command that is on its way (`RunsState.starting`). */
	starting: string | undefined;
	/** The sandbox takes commands now. */
	available: boolean;
	onTryAgain: (run: UnansweredRun) => void;
	onDismiss: (key: string) => void;
}) {
	return unanswered.map((run) => (
		<Notice
			key={run.key}
			level="error"
			action={
				<span className="flex gap-1">
					<Button
						size="xs"
						busy={starting === run.key}
						disabled={(starting !== undefined && starting !== run.key) || !available}
						onClick={() => onTryAgain(run)}
					>
						Try again
					</Button>
					<Button size="xs" variant="ghost" onClick={() => keepingFocus(() => onDismiss(run.key))}>
						Dismiss
					</Button>
				</span>
			}
		>
			{run.why} <span className="font-mono text-code">{shortLine(run.line.command)}</span> may have started. Try again
			to find out: it won't run twice.
		</Notice>
	));
}
