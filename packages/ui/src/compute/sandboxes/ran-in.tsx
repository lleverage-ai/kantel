// Over what an opened command printed: the folder it ran in, and, once it has ended, a way to run it again. That is Run
// again where the same line does the same, and Edit and run, which puts it in the Run box, where it may not.

import { Button } from "../../primitives/button.tsx";
import type { SandboxCommand } from "../compute-model.ts";
import { settled } from "./use-commands.ts";

export function RanIn({
	command,
	starting,
	repeats,
	onRunAgain,
}: {
	command: SandboxCommand;
	/** What was pressed for the command that is on its way (`RunsState.starting`). */
	starting: string | undefined;
	/** Whether its line alone does what it did (`CommandRuns.canRepeat`). */
	repeats: boolean;
	/** Runs it again, or puts it in the Run box where `repeats` is false. Absent where no command can be run now. */
	onRunAgain: ((command: SandboxCommand) => void) | undefined;
}) {
	// A command whose host couldn't be told to stop it may still run: it has to be stopped before it is run again.
	const offered = onRunAgain !== undefined && settled(command);
	if (command.cwd === undefined && !offered) return null;
	return (
		// As tall without the button as with it: the button comes as the command ends, and would push down what someone
		// reads.
		<div className="flex min-h-control-xs min-w-0 items-center justify-between gap-3 pb-2">
			<span className="min-w-0 truncate text-sm text-muted" title={command.cwd}>
				{command.cwd === undefined ? null : (
					<>
						In <span className="font-mono text-code">{command.cwd}</span>
					</>
				)}
			</span>
			{offered ? (
				<Button
					size="xs"
					aria-label={repeats ? `Run ${command.command} again` : `Edit and run ${command.command}`}
					busy={starting === command.id}
					disabled={starting !== undefined && starting !== command.id}
					onClick={() => onRunAgain(command)}
				>
					{repeats ? "Run again" : "Edit and run"}
				</Button>
			) : null}
		</div>
	);
}
