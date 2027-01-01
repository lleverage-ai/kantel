/**
 * What a move to another host keeps of its sandbox, puts back and says, from what came of it. Nothing here reads or
 * writes: the rules are in one place for `moves.ts` to carry out, and for `test/move-outcomes.test.ts` to go through.
 */
import { KantelError } from "@kantel/contracts";
import { isUpgradeOutcomeUnknown, type MoveOutcome, type Placement } from "./backend.ts";
import { HOST_REVOKED_REASON } from "./hosts/host-admin.ts";
import { ranOnBefore } from "./hosts/serving-host.ts";
import { pendingMounts } from "./mounts/mount-statuses.ts";
import { restartedByMove } from "./move-notes.ts";
import { portsAfter } from "./ports-kept.ts";
import type { StoredSandbox } from "./store.ts";
import { messageOf } from "./util.ts";

type Moving = NonNullable<StoredSandbox["moving"]>;

/** What a move whose outcome can't be told yet answers. */
export const MOVE_OUTCOME_UNKNOWN =
	"The move's outcome can't be told yet: a host it used doesn't answer. The sandbox stays moving until Kantel " +
	"settles the move with its hosts, and is then on its new host, running, or stopped where it was";

/**
 * What a sandbox's machine, on its way to another host, no longer has: its mounts as made. Its ports stay listed, as
 * through a stop, and their exposures with them: a request goes to the host it is placed on, which is its new one only
 * once it runs there.
 */
const machineLeft = ({ mounts }: Pick<StoredSandbox, "mounts">): Partial<StoredSandbox> =>
	mounts === undefined ? {} : { mounts: pendingMounts(mounts), mountsAt: undefined };

/**
 * What changes on a sandbox as its move begins. A running one runs on while its first copy is made, so only its move is
 * written, with a stop it owes already (`stopFor`, which the move's own stop clears) to be owed still once it ends. A
 * stopped or paused one is to be `starting`, and its move has what puts it back. Either has a new egress revision, which
 * its start on the new host sends: an update read before it is older, and loses.
 */
export function moveBegun(
	latest: StoredSandbox,
	how: { readonly operationId: string; readonly at: number; readonly to?: string; readonly egressRevision: number },
): Partial<StoredSandbox> {
	const { egressRevision } = how;
	const { state, signingFloor, stoppedAt, reason, pausedSnapshotId, mounts, mountsAt } = latest;
	const moving = { ...how, heartbeatAt: how.at, phase: "copying", signingVersion: signingFloor } as const;
	if (state === "running") {
		return { egressRevision, moving: { ...moving, from: state, before: {}, stopAfter: latest.stopFor } };
	}
	const from = state === "paused" ? state : "stopped";
	const before = { stoppedAt, reason, pausedSnapshotId, mounts, mountsAt };
	return { ...machineLeft(latest), pausedSnapshotId: undefined, egressRevision, moving: { ...moving, from, before } };
}

/**
 * What changes on a running sandbox as its move stops it for its final copy. Its start on its new host is from here: with
 * an egress revision of its own, as any boot has, after every update its old host may have been sent as it was copied.
 */
export const stoppedForMove = (
	latest: StoredSandbox,
	moving: Moving,
	{ to, egressRevision }: { readonly to: string; readonly egressRevision: number },
): Partial<StoredSandbox> => ({
	...machineLeft(latest),
	egressRevision,
	moving: { ...moving, phase: "stopping", to, egressRevision, signingVersion: latest.signingFloor },
});

/**
 * Whether a move keeps the memory its sandbox's commands run in, as its backend said before anything was copied, and
 * what they are killed saying where it restarts instead. Neither, of a stopped one: it has none.
 */
export function movedMemory({ from, keepMemory, restartReason }: Moving): {
	readonly kept: boolean;
	readonly killedSaying?: string;
} {
	if (from === "stopped") return { kept: false };
	return keepMemory === true ? { kept: true } : { kept: false, killedSaying: restartedByMove(restartReason) };
}

/** The stop a move owed its sandbox (`moving.stopAfter`), as its `stopFor` once it runs again; none kept otherwise. */
const owedStop = ({ moving, stopFor }: StoredSandbox): Pick<StoredSandbox, "stopFor"> =>
	moving?.stopAfter === undefined || stopFor !== undefined ? {} : { stopFor: moving.stopAfter };

/** What changes on a sandbox started again where it was, its move undone. */
export const startedAgain = (latest: StoredSandbox): Partial<StoredSandbox> => ({
	moving: undefined,
	...owedStop(latest),
});

/**
 * What changes on a moved sandbox as it is published on its new host: what became of its memory, as its move said
 * before it began, and its snapshots from before, which stay on its old host as its history. None is what a later start
 * or fork takes. That host, which its record names until now, is heard still of what it signed.
 */
export const movedTo = (latest: StoredSandbox, at: number): Partial<StoredSandbox> => ({
	...startedAgain(latest),
	...ranOnBefore(latest, latest.hostId, at),
	latestSnapshotId: undefined,
	latestSnapshotAt: undefined,
	pausedSnapshotId: undefined,
	moved: {
		at,
		keptMemory: latest.moving?.keepMemory === true,
		restartReason: latest.moving?.restartReason,
	},
});

/** Whether a sandbox's own host was revoked while it moved (`strandOn`, which leaves that to the move's end). */
export const hostRevoked = ({ hostId, strandedOn }: Pick<StoredSandbox, "hostId" | "strandedOn">): boolean =>
	hostId !== undefined && strandedOn?.includes(hostId) === true;

/**
 * Where a move that didn't happen leaves its sandbox, on the host it never left, and what changes on its record.
 *
 * | Its move found it | It is now | It is |
 * | --- | --- | --- |
 * | running | running, never stopped for its move | as it is, and owes the stop its move owed it |
 * | running | `error`: it exited meanwhile | as that left it |
 * | running | `starting`: stopped for its move | to be started again, its move on it until it runs |
 * | stopped or paused | `starting` | as it was |
 * | any of them | running or `starting`, its host revoked | `error`, as a revocation leaves it |
 */
export function undoneMove(
	latest: StoredSandbox,
): { readonly is: "put back" | "revoked" | "to start"; readonly changes: Partial<StoredSandbox> } | undefined {
	const { state, moving } = latest;
	if (moving === undefined) return undefined;
	const { from, before } = moving;
	const live = from === "running";
	if (!live && state !== "starting") return undefined;
	const mounts = live ? {} : { mounts: before.mounts, mountsAt: before.mountsAt };
	if ((state === "starting" || state === "running") && hostRevoked(latest)) {
		return {
			is: "revoked",
			changes: { reason: HOST_REVOKED_REASON, ...portsAfter("host revoked"), ...mounts, moving: undefined },
		};
	}
	if (live && state === "starting") return { is: "to start", changes: {} };
	if (live) return { is: "put back", changes: state === "running" ? startedAgain(latest) : { moving: undefined } };
	const changes = {
		state: from,
		lifecycle: (latest.lifecycle ?? 0) + 1,
		stoppedAt: before.stoppedAt,
		reason: before.reason,
		pausedSnapshotId: before.pausedSnapshotId,
		...mounts,
		moving: undefined,
		// The host it was going to, if that was revoked: nothing to it now.
		strandedOn: undefined,
	};
	return { is: "put back", changes };
}

/**
 * What came of a move its backend failed with `error`: where its sandbox is, if it moved all the same, or whether it is
 * put back and what its caller is told. One sent and not answered is never guessed: `settled` is what its backend said
 * when asked again. Undefined, it can't tell yet, and the sandbox is left moving for the sweep to settle.
 */
export function failedMoveOutcome(
	error: unknown,
	settled: MoveOutcome | undefined,
): { readonly placement: Placement } | { readonly undone: boolean; readonly told: unknown } {
	if (!isUpgradeOutcomeUnknown(error)) return { undone: true, told: error };
	if (settled === undefined) return { undone: false, told: new KantelError("unavailable", MOVE_OUTCOME_UNKNOWN) };
	if (settled.state === "done") return { placement: settled.placement };
	const why = settled.reason ?? messageOf(error);
	return { undone: true, told: new KantelError("unavailable", `The move didn't happen: ${why}`) };
}
