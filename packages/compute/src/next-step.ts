/**
 * What to do first about a sandbox that isn't working (`Sandbox.nextStep`): the one place it is decided, for the API's
 * answers and refusals, and through them the console, the CLI and the MCP server.
 *
 * In `error` it is `resume`. A start, a resume and a recovery all go to the host its disk is on, keep that disk as it is,
 * and make one that was never placed again as its create would. A resume also keeps what the other two may end: the
 * memory a paused one still has there, and a machine its host has running after all. Only a sandbox running with an
 * agent that doesn't answer is recovered first: a resume answers a running one as it is.
 *
 * One its host no longer has (`error-causes.ts`) waits for that host: a resume or a recovery would fail until the host has
 * it again, and then it is resumed (`reportBack`). `wait` is said rather than nothing, as clients from before it take an
 * `error` with no step for one to resume. One on a revoked host is only deleted.
 *
 * One whose delete failed and is owed (`deleteOwed`) is deleted again: its machine may have gone already, and Kantel
 * finishes that delete itself once it can, unless the sandbox is started first.
 */
import type { computeSchema } from "@kantel/api";
import { errorCauseOf } from "./error-causes.ts";
import { type ComputeStore, neverPlaced, type StoredSandbox } from "./store.ts";
import { unique } from "./util.ts";

type Said = Pick<StoredSandbox, "state"> &
	Partial<
		Pick<
			StoredSandbox,
			"deleteOwed" | "errorCause" | "health" | "hostId" | "latestSnapshotAt" | "latestSnapshotId" | "reason" | "source"
		>
	> & {
		/** Whether the snapshot it was to be made from has gone (`withSources`). */
		readonly sourceGone?: boolean;
	};

/**
 * The sandboxes, each whose next step turns on it told whether the snapshot it was to be made from has gone: one in
 * `error` that was never placed. One read for them all, and none where there is no such sandbox or each is told already.
 */
export const withSources = <T extends Said>(snapshots: SnapshotList, sandboxes: readonly T[]): Promise<readonly T[]> =>
	toldBy(snapshots, sandboxes, sourceOf);

/**
 * `withSources`, and in the same read, when its newest snapshot was taken for each whose record has the snapshot but not
 * when (kept before records had it), if that is still there.
 */
export const withSnapshots = <T extends Said>(
	snapshots: SnapshotList,
	sandboxes: readonly T[],
): Promise<readonly T[]> => toldBy(snapshots, sandboxes, (sandbox) => sourceOf(sandbox) ?? untimedOf(sandbox));

type SnapshotList = Pick<ComputeStore["snapshots"], "list">;

const sourceOf = (sandbox: Said): string | undefined =>
	sandbox.state === "error" && sandbox.sourceGone === undefined && neverPlaced(sandbox)
		? sandbox.source?.snapshotId
		: undefined;

/** Never one `sourceOf` names a snapshot for, which has no newest. */
const untimedOf = (sandbox: Said): string | undefined =>
	sandbox.latestSnapshotAt === undefined ? sandbox.latestSnapshotId : undefined;

/** The sandboxes, each told what the record of the one snapshot `named` names for it says: one read for them all. */
async function toldBy<T extends Said>(
	snapshots: SnapshotList,
	sandboxes: readonly T[],
	named: (sandbox: T) => string | undefined,
): Promise<readonly T[]> {
	const ids = unique(sandboxes.flatMap((sandbox) => named(sandbox) ?? []));
	if (ids.length === 0) return sandboxes;
	const there = new Map((await snapshots.list(undefined, { id: ids })).map((snapshot) => [snapshot.id, snapshot]));
	return sandboxes.map((sandbox) => {
		const id = named(sandbox);
		if (id === undefined) return sandbox;
		const snapshot = there.get(id);
		if (id === sandbox.latestSnapshotId) return { ...sandbox, latestSnapshotAt: snapshot?.createdAt };
		// One marked by expiry may be put back, as this sandbox depends on it; one settling never is.
		return { ...sandbox, sourceGone: snapshot === undefined || snapshot.retiring?.settling === true };
	});
}

/** Undefined where nothing is wrong, or what is under way ends by itself. */
export function nextStepOf(sandbox: Said): computeSchema.SandboxNextStep | undefined {
	switch (sandbox.state) {
		case "running":
			return sandbox.health === "unresponsive" ? "recover" : undefined;
		case "lost":
			return "delete";
		case "error": {
			// Nothing to make it from (`latestRef`): a running sandbox's copy that was never made, or one from a snapshot that
			// has gone.
			const nothingToMakeIt =
				neverPlaced(sandbox) &&
				sandbox.source !== undefined &&
				(sandbox.source.snapshotId === undefined || sandbox.sourceGone === true);
			const cause = errorCauseOf(sandbox);
			if (sandbox.deleteOwed !== undefined || nothingToMakeIt || cause === "host_revoked") return "delete";
			return cause === "gone_from_host" ? "wait" : "resume";
		}
		default:
			return undefined;
	}
}
