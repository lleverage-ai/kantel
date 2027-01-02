/**
 * Commands: run, followed and killed, their output kept in their records, and each brought to its end whatever became of
 * the gateway that ran it or the memory it ran in.
 */

import { createCommandFollows } from "../follow.ts";
import type { Upgrades } from "../upgrades.ts";
import { createCommandEnds } from "./command-ends.ts";
import { type CommandKills, type CommandKillsOptions, createCommandKills } from "./command-kills.ts";
import { recordedOutput } from "./command-output.ts";
import { type CommandResults, type CommandResultsOptions, createCommandResults } from "./command-results.ts";
import { type CommandHandlers, type CommandRoutesOptions, createCommandHandlers } from "./command-routes.ts";
import { type CommandRuns, type CommandRunsOptions, createCommandRuns } from "./command-runs.ts";
import { type CommandViewsOptions, createCommandViews } from "./command-views.ts";

/** What its parts need, but for what they need of each other. */
export type CommandsOptions = Omit<
	CommandKillsOptions & CommandResultsOptions & CommandRoutesOptions & CommandRunsOptions & CommandViewsOptions,
	"ends" | "follows" | "kills" | "results" | "running" | "runs" | "views"
>;

export interface Commands
	extends CommandRuns,
		Omit<CommandKills, "killStored">,
		Pick<CommandResults, "reconciledCommands"> {
	/**
	 * The routes. An isolate whose command needed a microVM is upgraded by `upgradeIsolate`, for the command to be run again
	 * there: handed over here, as upgrades need what boots need of commands.
	 */
	handlers(upgradeIsolate: Upgrades["upgradeIsolate"]): CommandHandlers;
	/** Lets go of every wait for a command, as the service closes. */
	stopWaiting(): void;
}

export function createCommands(options: CommandsOptions): Commands {
	const { store, backend, now } = options;

	/** The commands this gateway is waiting for, and what ends each wait. */
	const running = new Map<string, AbortController>();

	const ends = createCommandEnds({
		store,
		now,
		work: options.work,
		running,
		wake: (commandId) => follows.wake(commandId),
	});
	const results = createCommandResults({ ...options, running, ends });
	const { fetchedCommand, reconciledCommands } = results;

	/** The held follows of commands on this gateway (`followCommand`). */
	const follows = createCommandFollows({
		backend,
		closed: options.work.closed,
		awaited: (commandId) => running.has(commandId),
		fetched: (command, progress, signal) => fetchedCommand(command, { progress, signal }),
		whole: (commandId) => store.commands.get(commandId),
		recorded: recordedOutput,
		now,
	});

	const kills = createCommandKills({ ...options, ends, results });
	const runs = createCommandRuns({ ...options, running, ends, results });
	const views = createCommandViews(options);

	function stopWaiting(): void {
		for (const controller of running.values()) controller.abort();
	}

	return {
		handlers: createCommandHandlers({ ...options, running, follows, views, ends, results, kills, runs }),
		runCommandOnce: runs.runCommandOnce,
		reconciledCommands,
		sendPendingKills: kills.sendPendingKills,
		killCommandsOf: kills.killCommandsOf,
		endCommandsOf: kills.endCommandsOf,
		killDroppedOf: kills.killDroppedOf,
		stopWaiting,
	};
}
