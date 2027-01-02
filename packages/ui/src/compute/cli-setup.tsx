import { CommandBlock } from "../primitives/one-time-secret.tsx";
import { CLI_AGENT_COMMAND, CLI_INSTALL_COMMAND } from "./compute-model.ts";

/**
 * The Kantel CLI's commands, each with its Copy: the one that installs it, the one that signs it in here, where that is
 * known, then `next`, what to run with it, and last the one that sets up a project's coding agents. Those drive Kantel
 * through the CLI too, so wherever the CLI is set up is where someone looks for theirs.
 */
export function CliSetup({ login, next }: { login: string | undefined; next?: string | undefined }) {
	return (
		<div className="flex min-w-0 flex-col gap-2">
			<CommandBlock command={CLI_INSTALL_COMMAND} copyLabel="Copy" prompt />
			{login === undefined ? null : <CommandBlock command={login} copyLabel="Copy" prompt />}
			{next === undefined ? null : <CommandBlock command={next} copyLabel="Copy" prompt />}
			<CommandBlock
				command={CLI_AGENT_COMMAND}
				label="In your project, to teach its coding agents to use Kantel:"
				copyLabel="Copy"
				prompt
			/>
		</div>
	);
}
