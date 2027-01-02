/**
 * What becomes of what a host says of a sandbox, from what is known as it is taken. Nothing here reads, writes or tells
 * anyone: `sandbox-reports.ts` carries the outcomes out, and `test/report-outcomes.test.ts` goes through them one by one.
 *
 * An event comes to one of three (`eventComesTo`), the first row that holds:
 *
 * | What is known | It comes to |
 * | --- | --- |
 * | Its connection's hello was refused: the host says hello again, and everything with it | `ignored` |
 * | The sandbox isn't placed on that host, or a lost host's fence holds it | `ignored` |
 * | It names another admission than the placement's: an earlier attempt's machine, under the same ID | `ignored` |
 * | It names no admission, and the host has connected again since: whose machine it is isn't known | `ignored` |
 * | It says `deleted` | `forgotten`: the placement goes |
 * | Anything else | `applied`: written to the placement, where it still may be (`mayApply`), and then told |
 *
 * What was applied is told to the compute plane (`toldOf`), as is what a hello says.
 */
import { madeFor } from "./placement-records.ts";
import type { SaidOfSandbox } from "./sandbox-reports.ts";
import type { PlacementRecord } from "./store.ts";

/** What is known of an event as its turn to be taken comes. */
export interface EventKnown {
	readonly hostId: string;
	readonly said: Pick<SaidOfSandbox, "state" | "admission">;
	/** False once the hello of the connection it came on was refused. */
	readonly helloTaken: boolean;
	readonly placement: PlacementRecord | undefined;
	/** Whether the connection it came on is still its host's last. Matters only where it names no admission. */
	readonly stillLast: boolean;
}

export function eventComesTo({
	hostId,
	said,
	helloTaken,
	placement,
	stillLast,
}: EventKnown): "ignored" | "forgotten" | "applied" {
	if (!helloTaken) return "ignored";
	if (placement === undefined || placement.hostId !== hostId || placement.fenced !== undefined) return "ignored";
	if (!madeFor(placement, said)) return "ignored";
	// Nothing has been placed there under the ID while the host stays connected: the delete of the one before waits for this
	// event (`eventsApplied`).
	if (said.admission === undefined && !stillLast) return "ignored";
	return said.state === "deleted" ? "forgotten" : "applied";
}

/**
 * Whether an event said at `at` may be written over the placement as it is now, `latest`.
 *
 * The rule: an event taken late, which the host has said more since, gives way to what was written after it was said.
 * For example, "it ended" waits its turn while Kantel starts the sandbox again and the host says that it runs: written
 * then, the end would undo the start. One taken at once, or still the host's newest word, is written whatever is there.
 */
export const mayApply = (
	latest: Pick<PlacementRecord, "state" | "updatedAt">,
	event: { readonly state: string; readonly at: number; readonly late: boolean; readonly isNewest: boolean },
): boolean => !event.late || event.isNewest || latest.state === event.state || latest.updatedAt <= event.at;

/** What of a report the compute plane is told, in this order. */
export interface Told {
	/** The host has the sandbox again, which was lost, or whose return is still to be told (`PlacementRecord.returned`). */
	readonly back: boolean;
	/** Its machine ended without Kantel asking. */
	readonly end: boolean;
	/** How its guest is, which a later report may say otherwise: told only while this one is the host's newest. */
	readonly health: boolean;
}

/** `placement`: as it was before the report. */
export const toldOf = (
	placement: Pick<PlacementRecord, "state" | "returned">,
	said: Pick<SaidOfSandbox, "state" | "exit">,
): Told => ({
	back: placement.state === "lost" || placement.returned !== undefined,
	end: said.exit !== undefined,
	health: said.state === "running",
});
