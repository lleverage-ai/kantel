// The one `CommandRuns` of each sandbox, for as long as the console is open: what someone typed, sent and wasn't
// answered is there whichever tab or page they come back from. It goes as the browser's tab is closed or reloaded, and
// with each sign-in, which makes the console's source anew, so nobody finds what someone else typed. Nothing of a
// command is written to the browser's storage, since a command may hold a password.

import type { SandboxesSource } from "../compute-model.ts";
import { type CommandRuns, createCommandRuns } from "./command-runs.ts";

type RunsSource = Pick<SandboxesSource, "runCommand" | "stopCommand">;

const runsBySource = new WeakMap<RunsSource, Map<string, CommandRuns>>();

/** The `CommandRuns` of a sandbox, the same one each time it is asked for of the same `source`. */
export function commandRunsOf(source: RunsSource, sandboxId: string): CommandRuns {
	const bySandbox = runsBySource.get(source) ?? new Map<string, CommandRuns>();
	runsBySource.set(source, bySandbox);
	const known = bySandbox.get(sandboxId);
	if (known !== undefined) return known;
	const unable = () => Promise.reject(new Error("Commands can't be run or stopped here."));
	const runs = createCommandRuns({
		run: (line, key) => source.runCommand?.(sandboxId, line, key) ?? unable(),
		stop: (commandId) => source.stopCommand?.(sandboxId, commandId) ?? unable(),
	});
	bySandbox.set(sandboxId, runs);
	return runs;
}
