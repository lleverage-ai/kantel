/**
 * What to do first about a sandbox that isn't working (`Sandbox.nextStep`): the one place it is decided, for the API's
 * answers and refusals, and through them the console, the CLI and the MCP server.
 *
 * In `error` it is `resume`. A start, a resume and a recovery all go to the host its disk is on, keep that disk as it is,
 * and make one that was never placed again as its create would. A resume also keeps what the other two may end: the
 * memory a paused one still has there, and a machine its host has running after all. Only a sandbox running with an
 * agent that doesn't answer is recovered first: a resume answers a running one as it is.
 *
 * One whose delete failed and is owed (`deleteOwed`) is deleted again: its machine may have gone already, and Kantel
 * finishes that delete itself once it can, unless the sandbox is started first.
 */
import type { computeSchema } from "@kantel/api";
import { HOST_REVOKED_REASON } from "./host-admin.ts";
import { type ComputeStore, neverPlaced, type StoredSandbox } from "./store.ts";

type Said = Pick<StoredSandbox, "state"> &
	Partial<Pick<StoredSandbox, "deleteOwed" | "health" | "hostId" | "latestSnapshotId" | "reason" | "source">> & {
		/** Whether the snapshot it was to be made from has gone (`withSources`). */
		readonly sourceGone?: boolean;
	};

/**
 * The sandboxes, each whose next step turns on it told whether the snapshot it was to be made from has gone: one in
 * `error` that was never placed. One read for them all, and none where there is no such sandbox or each is told already.
 */
export async function withSources<T extends Said>(
	snapshots: Pick<ComputeStore["snapshots"], "list">,
	sandboxes: readonly T[],
): Promise<readonly T[]> {
	const sourceOf = (sandbox: T) =>
		sandbox.state === "error" && sandbox.sourceGone === undefined && neverPlaced(sandbox)
			? sandbox.source?.snapshotId
			: undefined;
	const ids = [...new Set(sandboxes.flatMap((sandbox) => sourceOf(sandbox) ?? []))];
	if (ids.length === 0) return sandboxes;
	// One marked by expiry may be put back, as this sandbox depends on it; one settling never is.
	const there = new Set(
		(await snapshots.list(undefined, { id: ids })).flatMap(({ id, retiring }) => (retiring?.settling ? [] : [id])),
	);
	return sandboxes.map((sandbox) => {
		const from = sourceOf(sandbox);
		return from === undefined ? sandbox : { ...sandbox, sourceGone: !there.has(from) };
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
			const onlyDelete = sandbox.deleteOwed !== undefined || nothingToMakeIt || sandbox.reason === HOST_REVOKED_REASON;
			return onlyDelete ? "delete" : "resume";
		}
		default:
			return undefined;
	}
}
