/**
 * What to do first about a sandbox that isn't working (`Sandbox.nextStep`): the one place it is decided, for the API's
 * answers and refusals, and through them the console, the CLI and the MCP server.
 *
 * In `error` it is `resume`. A start, a resume and a recovery all go to the host its disk is on, keep that disk as it is,
 * and make one that was never placed again as its create would. A resume also keeps what the other two may end: the
 * memory a paused one still has there, and a machine its host has running after all. Only a sandbox running with an
 * agent that doesn't answer is recovered first: a resume answers a running one as it is.
 */
import type { computeSchema } from "@kantel/api";
import { HOST_REVOKED_REASON } from "./host-admin.ts";
import { neverPlaced, type StoredSandbox } from "./store.ts";

type Said = Pick<StoredSandbox, "state"> &
	Partial<Pick<StoredSandbox, "health" | "hostId" | "latestSnapshotId" | "reason" | "source">>;

/** Undefined where nothing is wrong, or what is under way ends by itself. */
export function nextStepOf(sandbox: Said): computeSchema.SandboxNextStep | undefined {
	switch (sandbox.state) {
		case "running":
			return sandbox.health === "unresponsive" ? "recover" : undefined;
		case "lost":
			return "delete";
		case "error": {
			// A running sandbox's copy that was never made has nothing to make it from (`latestRef`).
			const nothingToMakeIt =
				neverPlaced(sandbox) && sandbox.source !== undefined && sandbox.source.snapshotId === undefined;
			return nothingToMakeIt || sandbox.reason === HOST_REVOKED_REASON ? "delete" : "resume";
		}
		default:
			return undefined;
	}
}
