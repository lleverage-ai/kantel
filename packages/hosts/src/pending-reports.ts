/**
 * What a host has said of its sandboxes on one connection, each until Kantel has taken it (on its placement, and by the
 * compute plane). Only the newest of a sandbox is kept, and only while it is still to be taken: one that fails is taken
 * again on the host's heartbeats (`retry`), unless the host has said more of that sandbox since.
 *
 * Kept in this gateway alone. Should it go, or the host connect again, here or elsewhere, the host's next hello says all of
 * it again, and is given pending reports of its own.
 */
import { eachOf } from "./each-of.ts";

/** What a host said of one sandbox, all of it, in its hello or in an event. */
export interface HostReport {
	readonly sandboxId: string;
	/**
	 * What the host says the sandbox was made for, where it does: one made for something else is another machine under the
	 * same ID, and neither's report is newer than the other's.
	 */
	readonly admission?: string | undefined;
	/** Not kept if it fails: nothing is left to take of a sandbox the host has deleted. */
	readonly once?: boolean;
	/** Has Kantel take it. `again`: an earlier try failed, so the host may have run the sandbox again since. */
	take(again: boolean): Promise<void>;
}

/**
 * How many reports that failed are kept beyond one for each sandbox its hello was taken of: of sandboxes placed there
 * since, or not known to be, as their placement couldn't be read. So a host that names sandboxes it was never given has
 * only so much kept for it, and only until the store answers.
 */
const KEPT_BEYOND_HELLO = 1_000;

export interface PendingReports {
	/** Takes what an event says, from now the newest of its sandbox. Settles once it was tried, and never rejects. */
	event(report: HostReport): Promise<void>;
	/**
	 * Takes what the connection's hello says, a few at once. An event of it that has come already is newer, and stays so.
	 * Settles once each was tried, and never rejects.
	 */
	hello(reports: readonly HostReport[]): Promise<void>;
	/** Takes those that failed again. None is taken twice at once. */
	retry(): Promise<void>;
	/** Whether the host has said nothing of the sandbox since `report`, which is still being taken. */
	isNewest(report: HostReport): boolean;
}

/** `onFailure` is told of each try that fails, and whether it is to be tried again. */
export function createPendingReports(
	onFailure: (report: HostReport, error: unknown, kept: boolean) => void,
): PendingReports {
	/** Each sandbox's newest report, from when it comes until it is taken or given up on. */
	const newest = new Map<string, HostReport>();
	/** Those of them whose last try failed. */
	const failed = new Set<HostReport>();
	let mostKept = KEPT_BEYOND_HELLO;

	const keyOf = ({ sandboxId, admission }: HostReport) => `${sandboxId} ${admission ?? ""}`;
	const isNewest = (report: HostReport) => newest.get(keyOf(report)) === report;

	const attempt = async (report: HostReport, again: boolean): Promise<void> => {
		if (again && !isNewest(report)) return;
		try {
			await report.take(again);
			if (isNewest(report)) newest.delete(keyOf(report));
		} catch (error) {
			const kept = isNewest(report) && report.once !== true && failed.size < mostKept;
			if (kept) failed.add(report);
			else if (isNewest(report)) newest.delete(keyOf(report));
			onFailure(report, error, kept);
		}
	};

	return {
		event(report) {
			const older = newest.get(keyOf(report));
			if (older !== undefined) failed.delete(older);
			newest.set(keyOf(report), report);
			return attempt(report, false);
		},
		hello(reports) {
			mostKept += reports.length;
			for (const report of reports) if (!newest.has(keyOf(report))) newest.set(keyOf(report), report);
			return eachOf(reports, (report) => attempt(report, false));
		},
		retry() {
			const again = [...failed];
			failed.clear();
			return eachOf(again, (report) => attempt(report, true));
		},
		isNewest,
	};
}
