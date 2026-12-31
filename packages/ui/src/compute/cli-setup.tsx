import { CommandBlock } from "../primitives/one-time-secret.tsx";
import { CLI_INSTALL_COMMAND } from "./compute-model.ts";

/** The Kantel CLI's two commands, each with its Copy: the one that installs it, then the one that signs it in here. */
export function CliSetup({ login }: { login: string | undefined }) {
	return (
		<div className="flex min-w-0 flex-col gap-2">
			<CommandBlock command={CLI_INSTALL_COMMAND} copyLabel="Copy" prompt />
			{login === undefined ? null : <CommandBlock command={login} copyLabel="Copy" prompt />}
		</div>
	);
}
