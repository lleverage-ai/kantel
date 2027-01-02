// Over what an opened command printed: the folder it ran in, and, once it has ended, Run again.

import { Button } from "../../primitives/button.tsx";
import type { SandboxCommand } from "../compute-model.ts";
import { settled } from "./use-commands.ts";

export function RanIn({
	command,
	starting,
	onRunAgain,
}: {
	command: SandboxCommand;
	/** What was pressed for the command that is on its way (`RunsState.starting`). */
	starting: string | undefined;
	/** Runs it again. Absent where no command can be run now. */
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
					aria-label={`Run ${command.command} again`}
					busy={starting === command.id}
					disabled={starting !== undefined && starting !== command.id}
					onClick={() => onRunAgain(command)}
				>
					Run again
				</Button>
			) : null}
		</div>
	);
}
