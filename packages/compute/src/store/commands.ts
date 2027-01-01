/** Commands and their output (`CommandsStore`), in memory here and in SQL in `commands-sql.ts`. */
import type { computeSchema } from "@kantel/api";
import { type ListedCommand, listed, type SizedCommand } from "../commands/command-output.ts";
import type { Collection, NewestCursor } from "./collection.ts";
import { type MemoryTable, removeSome } from "./memory.ts";

export type StoredCommand = computeSchema.Command & {
	readonly accountId: string;
	/** Run detached: its result can be fetched from the backend (`commandResult`) by any gateway. */
	readonly detached?: boolean;
	/** Killed, and its kill not taken by its backend, while what it ran in is there: a later kill sends it again. */
	readonly killPending?: boolean;
	/** With `killPending`: its backend can't stop a command, so its kill is sent again only as someone asks. */
	readonly killUnsupported?: true;
	/**
	 * Its sandbox's `memoryDropped.generation` (absent: 0) as it started: the memory it runs in. One still running once
	 * its sandbox's generation is past it ran in a memory let go, and is killed, saying why, never taken as lost.
	 */
	readonly memoryGeneration?: number;
	/** Its sandbox was an isolate with `autoUpgrade` when it started: a needsMicrovm end may be run again. */
	readonly autoUpgrade?: true;
	/**
	 * When its end, needing a microVM, was first seen while its sandbox upgrades and it runs again: until its owner records
	 * that end with its run again (`rerunAs`), or `RERUN_CLAIM_MS` passes, no other reader records it ended.
	 */
	readonly rerunPending?: number;
	/**
	 * The ID its run again takes, written while it still runs once its sandbox is upgraded and before its run again is
	 * recorded: only a command still running gets one, so one killed first is never run again, and a kill landing after
	 * it reaches its run again (`killCommand`), which itself starts only while this one still runs.
	 */
	readonly rerunStarting?: string;
	/**
	 * Whether some of each stream was left out as it was recorded (`command-output.ts`), and how long what is kept was
	 * then: `truncated` says only that one was. A gateway from before this leaves it as it is while the stream grows.
	 */
	readonly cut?: {
		readonly [stream in "stdout" | "stderr"]?: { readonly length: number; readonly cut: boolean };
	};
};

export interface CommandsPageOptions {
	readonly limit: number;
	/** Strictly past this, or past the first `offset` (an older gateway's cursor). */
	readonly after?: NewestCursor;
	readonly offset?: number;
	/** Only those started at or after this, and those of these IDs, but not those of `except`. */
	readonly since?: number;
	readonly also?: readonly string[];
	readonly except?: readonly string[];
	readonly outputBytes: number;
	/** Stops after the command that takes the page to this many bytes of JSON: one at least is answered. */
	readonly maxBytes: number;
}

export interface CommandsPage {
	readonly items: ListedCommand[];
	/** Where the next page starts; absent when nothing follows. */
	readonly next?: NewestCursor;
}

/** The commands, and reads of them that leave their output where it is. */
export interface CommandsStore {
	readonly commands: Collection<StoredCommand>;
	/**
	 * Up to `limit` of `sandboxId`'s commands, newest first (`startedAt` descending, then `seq` descending, as
	 * `newestFirst`), each with at most the last `outputBytes` of its stdout and stderr. SQL stores pick the page's IDs
	 * from a covering index and cut the output in the database, so the rest of it is never read out; there a NUL or a lone
	 * surrogate may come as U+FFFD.
	 */
	listCommandsPage(sandboxId: string, options: CommandsPageOptions): Promise<CommandsPage>;
	/** A command without its output, which stays unread; as in a page, a NUL or a lone surrogate may come as U+FFFD. */
	commandHead(commandId: string): Promise<SizedCommand | undefined>;
	/**
	 * `sandboxId`'s commands that may run: those `running`, and those killed whose kill its backend hasn't taken yet
	 * (`killPending`). One read, so a command killed meanwhile is in it once; without their output, as `commandHead`.
	 */
	unendedCommands(sandboxId: string): Promise<SizedCommand[]>;
	/**
	 * Deletes up to `limit` stored commands of `sandboxId` directly in the database without loading command output
	 * into memory; answers how many rows were removed.
	 */
	deleteCommandsForSandbox(sandboxId: string, limit: number): Promise<number>;
}

const sized = ({ stdout: _stdout, stderr: _stderr, ...head }: StoredCommand): SizedCommand => head;

/** `CommandsStore` over a memory table. */
export function memoryCommands(commands: MemoryTable<StoredCommand>): CommandsStore {
	return {
		commands: commands.collection,
		async listCommandsPage(
			sandboxId,
			{ limit, after, offset = 0, since, also = [], except = [], outputBytes, maxBytes },
		) {
			const sorted = commands
				.entries()
				.filter(
					({ seq, record }) =>
						record.sandboxId === sandboxId &&
						(since === undefined ||
							((record.startedAt >= since || also.includes(record.id)) && !except.includes(record.id))) &&
						(after === undefined || record.startedAt < after.at || (record.startedAt === after.at && seq < after.seq)),
				)
				.sort((a, b) => b.record.startedAt - a.record.startedAt || b.seq - a.seq)
				.slice(offset);
			const items: ListedCommand[] = [];
			let bytes = 0;
			for (const { record } of sorted.slice(0, Math.max(1, limit))) {
				if (bytes >= maxBytes) break;
				const item = listed(structuredClone(record), outputBytes);
				bytes += new TextEncoder().encode(JSON.stringify(item)).byteLength;
				items.push(item);
			}
			const last = sorted[items.length - 1];
			return {
				items,
				...(last !== undefined && items.length < sorted.length
					? { next: { at: last.record.startedAt, seq: last.seq } }
					: {}),
			};
		},
		async commandHead(commandId) {
			const command = await commands.collection.get(commandId);
			if (command === undefined) return undefined;
			return sized(command);
		},
		async unendedCommands(sandboxId) {
			return commands
				.entries()
				.filter(
					({ record }) =>
						record.sandboxId === sandboxId &&
						(record.state === "running" || (record.state === "killed" && record.killPending === true)),
				)
				.map(({ record }) => sized(structuredClone(record)));
		},
		deleteCommandsForSandbox: async (sandboxId, limit) =>
			removeSome(commands, limit, (command) => command.sandboxId === sandboxId),
	};
}
