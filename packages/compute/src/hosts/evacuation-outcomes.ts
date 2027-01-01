/**
 * What an evacuation makes of each sandbox of its host, from its record as it is now or from how its move ended, and the
 * counts those come to. It changes nothing: `hosts/evacuation-records.ts` writes what is said here.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError, placementReasonOf } from "@kantel/contracts";
import { MOVE_OUTCOME_UNKNOWN } from "../move-outcomes.ts";
import type { StoredEvacuation, StoredEvacuationSandbox, StoredSandbox } from "../store.ts";
import { messageOf } from "../util.ts";

/** What an evacuation's move is refused with when its sandbox has left the host meanwhile: reconciled as moved. */
export const MOVED_ELSEWHERE = "The sandbox has left the host being evacuated";
/** How many of a sandbox's moves may end with no answer (their gateway gone) before an evacuation gives it up. */
const EVACUATION_ATTEMPTS = 3;

/** An evacuation's counts and state, as the host's summary and its own view have them. */
export function evacuationProgress(evacuation: StoredEvacuation): computeSchema.HostEvacuationProgress {
	const count = (state: StoredEvacuationSandbox["state"]) =>
		evacuation.sandboxes.filter((item) => item.state === state).length;
	return {
		state: evacuation.state,
		...(evacuation.reason === undefined ? {} : { reason: evacuation.reason }),
		startedAt: evacuation.startedAt,
		...(evacuation.endedAt === undefined ? {} : { endedAt: evacuation.endedAt }),
		moved: count("moved"),
		remaining: count("waiting") + count("moving"),
		skipped: count("skipped"),
		failed: count("failed"),
	};
}

/** Whether an evacuation is done with a sandbox. */
export const evacuationDone = (item: StoredEvacuationSandbox) =>
	item.state === "moved" || item.state === "skipped" || item.state === "failed";

/** One sandbox of an evacuation as its record is now (`undefined`: gone, so it is left out). */
export function evacuationSandboxOf(
	hostId: string,
	item: StoredEvacuationSandbox | undefined,
	sandbox: StoredSandbox | undefined,
	ours: boolean,
): StoredEvacuationSandbox | undefined {
	if (sandbox === undefined || sandbox.state === "deleted" || sandbox.state === "deleting") return undefined;
	const base: StoredEvacuationSandbox = item ?? {
		sandboxId: sandbox.id,
		accountId: sandbox.accountId,
		...(sandbox.name === undefined ? {} : { name: sandbox.name }),
		type: sandbox.type,
		visibility: sandbox.visibility,
		ownerUserId: sandbox.ownerUserId,
		state: "waiting",
	};
	if (item !== undefined && evacuationDone(item)) return item;
	// Its move is this gateway's: its outcome is written as it ends.
	if (ours) return base;
	// Moved, by this evacuation or by anyone.
	if (sandbox.hostId !== hostId && sandbox.moving === undefined) {
		return {
			...base,
			state: "moved",
			...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
			keptMemory: sandbox.moved?.keptMemory ?? false,
			...(sandbox.moved?.restartReason === undefined ? {} : { reason: sandbox.moved.restartReason }),
		};
	}
	// A move under way, this evacuation's (its gateway gone, for the sweep to settle) or anyone's: waited for.
	if (sandbox.moving !== undefined) return { ...base, state: "moving" };
	const waiting = (from: StoredEvacuationSandbox): StoredEvacuationSandbox => {
		if (sandbox.type !== "microvm") {
			return { ...from, state: "skipped", reason: "An isolate doesn't move to another host" };
		}
		if (sandbox.hostPin !== undefined) {
			return { ...from, state: "skipped", reason: "It's kept to this host: its create named the host" };
		}
		if (sandbox.state === "error") {
			return { ...from, state: "skipped", reason: "It's in error: recover or delete it, then move it" };
		}
		return { ...from, state: "waiting" };
	};
	// This evacuation's move of it, ended with no answer to its gateway (gone): tried again, a few times.
	if (base.state === "moving") {
		const attempts = (base.attempts ?? 0) + 1;
		if (attempts >= EVACUATION_ATTEMPTS) {
			return {
				...base,
				attempts,
				state: "failed",
				reason: `Its move was cut short ${attempts} times; it's where it was`,
			};
		}
		const { claim: _claim, ...unclaimed } = base;
		return waiting({ ...unclaimed, attempts });
	}
	return waiting(base);
}

/**
 * What a move's failure makes of its sandbox in an evacuation: `skipped` where it can't move at all (no other host in
 * its pool takes it, the account is at its limit, its hosts don't move sandboxes), `waiting` again where it changed
 * under the move (tried again, a few times), `failed` where the move began and was rolled back. Undefined where its
 * outcome isn't known yet: it is still moving, and looked at again.
 */
export function evacuationOutcome(
	item: StoredEvacuationSandbox,
	error: unknown,
): Pick<StoredEvacuationSandbox, "state" | "reason" | "attempts"> | undefined {
	const reason = messageOf(error);
	if (!(error instanceof KantelError)) return { state: "failed", reason };
	// Not known yet, or moved by another call: looked at again, from its record.
	if (error.message === MOVE_OUTCOME_UNKNOWN || error.message === MOVED_ELSEWHERE) return undefined;
	if (
		placementReasonOf(error) !== undefined ||
		error.code === "exhausted" ||
		error.code === "not_supported" ||
		error.code === "invalid" ||
		error.code === "forbidden"
	) {
		return { state: "skipped", reason };
	}
	if (error.code === "conflict") {
		const attempts = (item.attempts ?? 0) + 1;
		return attempts >= EVACUATION_ATTEMPTS ? { state: "failed", reason, attempts } : { state: "waiting", attempts };
	}
	return { state: "failed", reason };
}
