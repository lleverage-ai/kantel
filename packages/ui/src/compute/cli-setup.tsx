import { CommandBlock } from "../primitives/one-time-secret.tsx";
import { CLI_INSTALL_COMMAND } from "./compute-model.ts";

/**
 * The Kantel CLI's commands, each with its Copy: the one that installs it, the one that signs it in here, where that is
 * known, and then `next`, what to run with it.
 */
export function CliSetup({ login, next }: { login: string | undefined; next?: string | undefined }) {
	return (
		<div className="flex min-w-0 flex-col gap-2">
			<CommandBlock command={CLI_INSTALL_COMMAND} copyLabel="Copy" prompt />
			{login === undefined ? null : <CommandBlock command={login} copyLabel="Copy" prompt />}
			{next === undefined ? null : <CommandBlock command={next} copyLabel="Copy" prompt />}
		</div>
	);
}
