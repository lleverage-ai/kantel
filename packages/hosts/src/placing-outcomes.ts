/**
 * What a create or fork may be placed over, and what becomes of its placement once its host refused it, didn't answer,
 * or answered too late, from the placements as read. Nothing here reads, writes or asks a host: the rules are in one
 * place for `placing.ts` to carry out, and for `test/placing-outcomes.test.ts` to go through one by one.
 */
import { isKantelError, KantelError } from "@kantel/contracts";
import { takenErrors, unanswered } from "./host-errors.ts";
import { samePlacement } from "./placement-records.ts";
import type { PlacementRecord } from "./store.ts";

/** A refusal of a create or fork because its sandbox is placed already (`refusedTaken`). */
export function taken(message: string): KantelError {
	const error = new KantelError("conflict", message);
	takenErrors.add(error);
	return error;
}

/**
 * Refuses a create or fork whose ID is placed already. One its host has since said it doesn't have (`lost`, by its
 * hello) may be made again: the compute plane retries a create that went unanswered this way. One still `starting`
 * from such a create isn't known either way yet; one its host has is there, for a delete to end. A later attempt's
 * than `attempt` stands whatever became of it: this one was given up on.
 */
export function refuseTaken(
	existing: Pick<PlacementRecord, "state" | "attempt" | "orphan" | "deleter"> | undefined,
	attempt = 0,
): void {
	// A copy no longer wanted (`orphan`), or being deleted on its host now, is never placed over: its delete, which
	// names the sandbox alone, would take what is made there.
	if (existing?.orphan === true || existing?.deleter !== undefined) {
		throw taken("A sandbox with that ID is still being deleted on its host; try again later");
	}
	if (existing === undefined) return;
	if ((existing.attempt ?? 0) > attempt) throw taken("The sandbox has been made again since");
	if (existing.state === "lost") return;
	if (existing.state === "starting") {
		throw taken(
			"A sandbox with that ID is being made, or its host hasn't said yet whether it made it; try again once it has",
		);
	}
	throw taken("A sandbox with that ID exists");
}

/**
 * What a create that makes a lost host's sandbox again (`CreateSandboxInput.replacesLost`) owes that host, from its
 * placement as it is: the fenced copy's removal (`cleanup`, `fenced`, as `operationId`) where that host's fence holds
 * it, and owes no other host anything; what an earlier try of it owes, where that try's host said it doesn't have it
 * (`lost`, never fenced); nothing where it has no placement (its fence was done, the copy deleted). `conflict`
 * otherwise: a try still being made, a placement owing another host, or one that isn't this lost host's.
 */
export function lostCopyOf(
	existing: PlacementRecord | undefined,
	lostHost: string,
	operationId: string,
): PlacementRecord["cleanup"] {
	if (existing === undefined) return undefined;
	// A late copy of a deleted sandbox (`orphan`) isn't a lost host's: it is still to be deleted.
	const clear = existing.move === undefined && existing.upgrade === undefined && existing.orphan !== true;
	if (clear && existing.hostId === lostHost && existing.fenced !== undefined && existing.cleanup === undefined) {
		return {
			hostId: lostHost,
			operationId,
			tier: existing.tier,
			fenced: true,
			...(existing.admission === undefined ? {} : { admission: existing.admission }),
		};
	}
	const owes = existing.cleanup;
	if (
		clear &&
		existing.hostId !== lostHost &&
		existing.state === "lost" &&
		existing.fenced === undefined &&
		(owes === undefined || (owes.fenced === true && owes.hostId === lostHost))
	) {
		return owes;
	}
	throw new KantelError(
		"conflict",
		existing.state === "starting"
			? "The sandbox is being made again on another host, or its host hasn't said yet whether it made it"
			: "The sandbox's placement isn't the one its lost host's fence holds, or a copy of it on another host is still to be deleted",
	);
}

/**
 * What becomes of the placement of a create or fork that failed.
 *
 * | How it failed | Its placement |
 * | --- | --- |
 * | its host has something under its ID already | becomes the record of that (`another's`), for its fence to delete it |
 * | it was sent and never answered | stays (`kept`), `starting` and counted on that host |
 * | its host refused it, or was never reached | goes (`removed`): nothing was made |
 *
 * What a host has under the ID already can only be an earlier attempt's, made late. The fence finds out whose it is and
 * deletes it by that name, so that nothing is left there untracked. After no answer, the host may have made the sandbox,
 * and says so later: by its event once the sandbox is made, or by its next hello (what it holds, or `lost`).
 */
export function failedPlacing(error: unknown): "another's" | "kept" | "removed" {
	if (isKantelError(error, "conflict")) return "another's";
	return unanswered(error) ? "kept" : "removed";
}

/**
 * What a create that made a lost host's sandbox again (`replacesLost`), and failed, leaves of its placement, as that is
 * now (`latest`): `previous`, the one it took over as it wrote `written`, put back, so what was fenced stays fenced and
 * its copy's removal owed. `left` where it isn't the one it wrote any more; `removed` where there is nothing to put back.
 */
export function putBackLost(
	latest: PlacementRecord,
	written: PlacementRecord,
	previous: PlacementRecord | undefined,
	now: number,
): PlacementRecord | "left" | "removed" {
	if (!samePlacement(latest, written) || latest.state !== "starting") return "left";
	if (previous === undefined) return "removed";
	// The fenced copy's removal, done meanwhile (its host back): not owed again.
	if (written.cleanup === undefined || latest.cleanup !== undefined) return { ...previous, updatedAt: now };
	// What was there was that fenced copy, deleted now.
	if (previous.hostId === written.cleanup.hostId) return "removed";
	const { cleanup: _done, ...rest } = previous;
	return { ...rest, updatedAt: now };
}

/**
 * Whether the copy a create or fork made on its host after its admission went is to be deleted there by its ID, its
 * sandbox placed as `latest` now. Never where the placement is on that host (its own fence, or a newer admission there,
 * whose copy has this ID), unless the host tells the two apart (`tellsApart`, `HOST_FEATURES.admissions`); nor where it
 * owes that host a copy's removal (which deletes it), or has a move or upgrade under way (which may have a copy there).
 */
export function strayToDelete(
	latest: PlacementRecord | undefined,
	hostId: string,
	tellsApart: boolean,
): latest is PlacementRecord {
	if (latest === undefined || latest.move !== undefined || latest.upgrade !== undefined) return false;
	if (latest.cleanup?.hostId === hostId) return false;
	return latest.hostId !== hostId || (tellsApart && latest.fenced === undefined);
}
