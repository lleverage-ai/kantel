/**
 * What follows someone's leaving an organisation, for their keys and private sandboxes there. Nothing here reads or
 * writes: the rules are in one place for `departures.ts` to carry out, and for `test/departure-outcomes.test.ts` to go
 * through one by one.
 */
import { madeUnder } from "../auth.ts";
import { MAY_RUN_STATES } from "../egress/egress-delivery.ts";
import type { StoredApiKey, StoredMember, StoredSandbox } from "../store.ts";

/** Why a leaver's private sandboxes are stopped. */
export const PERSON_LEFT = "Its person left the organisation";

/** Of someone's keys in an organisation, those still live of a membership that has ended. `member` is theirs now. */
export const endedKeys = (keys: readonly StoredApiKey[], member: StoredMember | undefined): StoredApiKey[] =>
	keys.filter((key) => key.revokedAt === undefined && (member === undefined || !madeUnder(key, member)));

/**
 * What a leaver's sandbox needs, as it was read.
 *
 * | It is | So |
 * | --- | --- |
 * | the organisation's, or with no machine running | `nothing` |
 * | in `error` with a delete owed, which ends its machine, or with no host to have one on | `nothing` |
 * | in `error`, its move or upgrade still to be settled | `a later look` |
 * | on its way to running, or to having no machine | `a later look` |
 * | moving, whose stop and boot are its move's | `a stop`, which its move then owes it |
 * | anything else | `a stop` |
 */
export function leaversSandbox(sandbox: StoredSandbox): "nothing" | "a later look" | "a stop" {
	const { state, moving, upgrading } = sandbox;
	if (sandbox.visibility !== "private" || !MAY_RUN_STATES.has(state)) return "nothing";
	if (state === "error") {
		if (sandbox.deleteOwed !== undefined || sandbox.hostId === undefined) return "nothing";
		return moving !== undefined || upgrading !== undefined ? "a later look" : "a stop";
	}
	return moving === undefined && (state === "starting" || state === "deleting") ? "a later look" : "a stop";
}

/** Whether a sandbox has moved on since it was read: a move ended, say, or its person is back and restarted it. */
export const movedOn = (seen: StoredSandbox, latest: StoredSandbox): boolean =>
	(latest.lifecycle ?? 0) !== (seen.lifecycle ?? 0) ||
	latest.state !== seen.state ||
	latest.visibility !== seen.visibility ||
	latest.moving?.operationId !== seen.moving?.operationId;

/**
 * A leaver's sandbox with the stop it needs written down as owed: on its move (`stopAfter`, its `stopFor` once it runs
 * again) while it has one, and else on itself. Undefined where one is owed already. One being stopped, by a call whose
 * gateway may go before it is, is owed from now, so the sweep takes it up once its lease has gone, as it does any stop
 * taken on and not finished.
 */
export function stopOwed(latest: StoredSandbox, at: number): StoredSandbox | undefined {
	const { moving } = latest;
	if (moving !== undefined) {
		return moving.stopAfter === undefined ? { ...latest, moving: { ...moving, stopAfter: PERSON_LEFT } } : undefined;
	}
	if (latest.stopFor !== undefined) return undefined;
	return latest.state === "stopping"
		? { ...latest, stopFor: PERSON_LEFT, stopClaimedAt: latest.stopClaimedAt ?? at }
		: { ...latest, stopFor: PERSON_LEFT };
}

/** Whether a stop just written down is this gateway's to begin: not a move's, nor one already being made. */
export const stopToBegin = ({ moving, state }: StoredSandbox): boolean => moving === undefined && state !== "stopping";

/** Whether `current` still owes the stop written down on `due`: not once it has been stopped, or started again, since. */
export const stillOwes = (due: StoredSandbox, current: StoredSandbox): boolean =>
	current.stopFor === PERSON_LEFT && (current.lifecycle ?? 0) === (due.lifecycle ?? 0);
