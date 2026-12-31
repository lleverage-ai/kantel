/** What a sandbox's commands say of its move to another host: one it ended, and one that failed as it was under way. */
import type { ComputeStore } from "./store.ts";

/** Why a command ended with its sandbox's move to another host that restarted it, `reason` its move's restartReason. */
export const restartedByMove = (reason: string | undefined): string =>
	`kantel: killed: the sandbox moved to another host and restarted there (${restartWhy(reason)}), which ended its processes\n`;

/** Why a move restarted a sandbox, as a clause: its restartReason, or that it was asked to. */
const restartWhy = (reason: string | undefined): string =>
	reason === undefined ? "the move was asked to restart it" : `${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;

/**
 * What a running command's failure adds when its sandbox was being moved, from its stop on (`moving.phase` past
 * `copying`): its call may have broken with that stop, which a move that restarts the sandbox makes to end its
 * processes, and which a move that keeps its memory carries commands on through, except on a host or guest image from
 * before that. Undefined while it isn't being moved so. Said beside the failure, never instead of it: the failure
 * may be the command's own.
 */
export async function moveNote(store: Pick<ComputeStore, "sandboxes">, sandboxId: string): Promise<string | undefined> {
	const moving = (await store.sandboxes.get(sandboxId).catch(() => undefined))?.moving;
	if (moving === undefined || moving.from !== "running" || moving.phase === "copying") return undefined;
	if (moving.keepMemory !== true) {
		return `kantel: the sandbox's move to another host was stopping it to restart it there (${restartWhy(moving.restartReason)}) as this command ended\n`;
	}
	return "kantel: the sandbox's move to another host was stopping it, keeping its memory, as this command ended; a kantel-host or guest image from before commands carried on across a move ends a command so\n";
}
