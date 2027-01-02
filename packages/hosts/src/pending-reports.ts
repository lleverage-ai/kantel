/**
 * What a host has said of its sandboxes on one connection, each until Kantel has taken it (on its placement, and by the
 * compute plane).
 *
 * The rule: what a host said of a sandbox is never undone by what it said of it earlier, whichever takes longer to
 * write. So a sandbox's reports are taken one at a time, in the order the host said them (`report-turns.ts`), and one that a
 * newer report replaces is passed over:
 *
 * | What the older says | While it waits, it is replaced by | Once a try of it failed, by |
 * | --- | --- | --- |
 * | that the sandbox's machine ended (`ends`) | another that says so | any newer |
 * | anything else | any newer | any newer |
 *
 * Anything else is its state, size, base and health, or that the host has it again, hasn't it, or deleted it.
 *
 * The rules behind it, each with an example:
 *
 * - An end is told though the host has said more. "It ended", then "it runs", both waiting: the run that ended still has
 *   commands to end and a cause to give.
 * - An end that couldn't be told gives way to anything newer. A host says something else of an ended machine only once
 *   Kantel has stopped or booted the sandbox, and that ends the run as well.
 * - What fails is taken again, on the host's heartbeats (`retry`), while it is the newest. The store is away as "it ended"
 *   comes: the next heartbeat tells it.
 * - Nothing is stored. This gateway goes, or the host connects again, here or elsewhere: its next hello says everything
 *   again, and has pending reports of its own.
 */
import { eachOf } from "./each-of.ts";
import { createReportTurns, type ReportTurn, type ReportTurns, type SaidIn } from "./report-turns.ts";

/** What a host said of one sandbox, all of it, in its hello or in an event. */
export interface HostReport {
	readonly sandboxId: string;
	/**
	 * What the host says the sandbox was made for, where it does: one made for something else is another machine under the
	 * same ID, and neither's report is newer than the other's.
	 */
	readonly admission?: string | undefined;
	/** It says that the sandbox's machine ended without Kantel asking. */
	readonly ends?: boolean;
	/** Not kept if it fails: nothing is left to take of a sandbox the host has deleted. */
	readonly once?: boolean;
	/**
	 * Has Kantel take it. `late`: an earlier try failed, or it waited for its turn, so the sandbox may have been stopped
	 * or started since the host said it.
	 */
	take(late: boolean): Promise<void>;
}

/**
 * How many reports that failed are kept beyond one for each sandbox its hello was taken of: of sandboxes placed there
 * since, or not known to be, as their placement couldn't be read. So a host that names sandboxes it was never given has
 * only so much kept for it, and only until the store answers.
 */
const KEPT_BEYOND_HELLO = 1_000;

export interface PendingReports {
	/** Takes what an event says, from now the newest of its sandbox. Settles once tried or replaced, and never rejects. */
	event(report: HostReport): Promise<void>;
	/**
	 * Takes what the connection's hello says, a few at once. An event that came while the hello was gone through is newer.
	 * Settles once each was tried or replaced, and never rejects.
	 *
	 * It doesn't wait for a report whose turn comes only after an earlier connection's. For example, a write of what the host
	 * said before it connected again is stuck: the host is welcomed all the same, and this sandbox's report follows later.
	 */
	hello(reports: readonly HostReport[]): Promise<void>;
	/** Takes those that failed again. None is taken twice at once. */
	retry(): Promise<void>;
	/**
	 * Whether `report`, which is still being taken, is the host's newest word of its sandbox: nothing said of it since, and
	 * the host not connected again. It waits for nothing, so it can be asked as a record is written.
	 *
	 * The rule it is asked for: while an end is the newest word, no later machine of the sandbox runs. A host says that a
	 * machine runs before it answers the call that started it. For example, "it ended" is newest until "it runs" comes, and
	 * from then on the end is of an earlier run.
	 */
	isNewest(report: HostReport): boolean;
}

export interface PendingReportsOptions {
	/** Whose reports these are: those of its next connection are taken after them. */
	readonly hostId: string;
	/** Whether the connection is still the host's last here: one since says everything again. */
	readonly isLast: () => boolean;
	/** The turns of all hosts' reports here. */
	readonly turns: ReportTurns;
	/** Settles once the connection's hello is taken or refused. Its events wait for that, and its hello's reports don't. */
	readonly helloTaken?: Promise<unknown> | undefined;
}

/** `onFailure` is told of each try that fails, and whether it is to be tried again. */
export function createPendingReports(
	onFailure: (report: HostReport, error: unknown, kept: boolean) => void,
	{ hostId, isLast, turns, helloTaken }: PendingReportsOptions = {
		hostId: "",
		isLast: () => true,
		turns: createReportTurns(),
	},
): PendingReports {
	/** Each sandbox's newest report, from when it comes until it is taken or given up on. */
	const newest = new Map<string, HostReport>();
	/** Each sandbox's newest report that its machine ended, for as long. It may not be its newest of all. */
	const newestEnd = new Map<string, HostReport>();
	/** Those whose last try failed, each its sandbox's newest, by what said it. */
	const failed = new Map<HostReport, SaidIn["by"]>();
	/** The reports that wait for their turn here, by that turn. */
	const waiting = new Map<ReportTurn, HostReport>();
	let mostKept = KEPT_BEYOND_HELLO;
	const connection = turns.connection();

	const keyOf = ({ sandboxId, admission }: HostReport) => `${hostId} ${sandboxId} ${admission ?? ""}`;
	const isNewest = (report: HostReport) => isLast() && newest.get(keyOf(report)) === report;
	const isReplaced = (report: HostReport) =>
		report.ends === true ? newestEnd.get(keyOf(report)) !== report : !isNewest(report);
	const forget = (report: HostReport) => {
		const key = keyOf(report);
		if (newest.get(key) === report) newest.delete(key);
		if (newestEnd.get(key) === report) newestEnd.delete(key);
	};

	let eventsWait = helloTaken !== undefined;
	void helloTaken
		?.catch(() => undefined)
		.then(() => {
			eventsWait = false;
			for (const key of new Set([...waiting.values()].map(keyOf))) turns.look(key);
		});

	const attempt = async (report: HostReport, by: SaidIn["by"], late: boolean): Promise<void> => {
		try {
			await report.take(late);
			forget(report);
		} catch (error) {
			const kept = isNewest(report) && report.once !== true && failed.size < mostKept;
			if (kept) failed.set(report, by);
			else forget(report);
			onFailure(report, error, kept);
		}
	};

	/** Takes `report` when its turn comes. `begun`: that was at once. `over` settles once it was tried or replaced. */
	const inTurn = (
		report: HostReport,
		by: SaidIn["by"],
		again = false,
	): { readonly begun: boolean; readonly over: Promise<void> } => {
		let over: () => void = () => undefined;
		const settled = new Promise<void>((resolve) => {
			over = resolve;
		});
		let begun = false;
		let waited = false;
		const turn: ReportTurn = {
			saidIn: { connection, by },
			ready: () => by === "hello" || !eventsWait,
			async take() {
				begun = true;
				waiting.delete(turn);
				await attempt(report, by, again || waited);
				over();
			},
			dropped() {
				waiting.delete(turn);
				over();
			},
		};
		waiting.set(turn, report);
		turns.add(keyOf(report), turn);
		waited = !begun;
		return { begun, over: settled };
	};

	return {
		event(report) {
			const key = keyOf(report);
			const older = newest.get(key);
			if (older !== undefined && failed.delete(older)) forget(older);
			newest.set(key, report);
			if (report.ends === true) newestEnd.set(key, report);
			// Dropped at once, not when their turn comes: however much a host says while one report is being taken, no more than
			// two of a sandbox's wait, its newest end and its newest of all.
			turns.drop(key, (turn) => {
				const waits = waiting.get(turn);
				return waits !== undefined && isReplaced(waits);
			});
			return inTurn(report, "event").over;
		},
		hello(reports) {
			mostKept += reports.length;
			for (const report of reports) {
				const key = keyOf(report);
				if (!newest.has(key)) newest.set(key, report);
				if (report.ends === true && !newestEnd.has(key)) newestEnd.set(key, report);
			}
			return eachOf(reports, async (report) => {
				if (isReplaced(report)) return;
				const { begun, over } = inTurn(report, "hello");
				if (begun) await over;
			});
		},
		retry() {
			const again = [...failed];
			failed.clear();
			return eachOf(again, async ([report, by]) => {
				if (isNewest(report)) await inTurn(report, by, true).over;
				else forget(report);
			});
		},
		isNewest,
	};
}
