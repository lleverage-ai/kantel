/**
 * How work on a sandbox that failed is recorded: a boot, a stop or a delete alike. It needs the records and what says an
 * event with a write, and keeps nothing.
 */
import type { computeSchema } from "@kantel/api";
import { placementReasonOf } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import { isGoneFromHost } from "./backend.ts";
import { inErrorFor } from "./error-causes.ts";
import type { Events } from "./events.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { StoredSandbox } from "./store.ts";
import { messageOf } from "./util.ts";

type SandboxState = computeSchema.SandboxState;

export interface FailuresOptions {
	readonly records: Pick<SandboxRecords, "transition" | "withState">;
	readonly saying: Events["saying"];
}

export interface Failures {
	/** Records `error` for work that failed, only while the sandbox is still in the state `from` that work set. */
	fail(
		sandboxId: string,
		error: unknown,
		from: SandboxState,
		still?: (current: StoredSandbox) => boolean,
		also?: (current: StoredSandbox) => Partial<StoredSandbox>,
	): Promise<StoredSandbox | undefined>;
}

export function createFailures(options: FailuresOptions): Failures {
	const { saying } = options;
	const { transition, withState } = options.records;

	/**
	 * Records `error` for work that failed, only while the sandbox is still in `from`, the passing state that work set: a
	 * stale step that lost to another call (a second stop, a delete) never writes `error` over the state that call left.
	 */
	async function fail(
		sandboxId: string,
		error: unknown,
		from: SandboxState,
		still?: (current: StoredSandbox) => boolean,
		/** What else the move to `error` writes, from the sandbox as it is then. */
		also?: (current: StoredSandbox) => Partial<StoredSandbox>,
	): Promise<StoredSandbox | undefined> {
		const whyOf = ({ errorCause }: StoredSandbox): Pick<StoredSandbox, "errorCause" | "reason"> => {
			// Whatever a stop of one on a revoked host failed with, its host is revoked still.
			if (errorCause === "host_revoked") return inErrorFor(errorCause);
			return isGoneFromHost(error) ? inErrorFor("gone_from_host") : { reason: messageOf(error) };
		};
		const placementReason = placementReasonOf(error);
		const result = await transition(
			sandboxId,
			from,
			(sandbox) =>
				withState(sandbox, "error", {
					...also?.(sandbox),
					...whyOf(sandbox),
					...(placementReason === undefined ? {} : { placementReason }),
				}),
			still,
			saying(({ reason }) => [
				{
					type: "sandbox.error",
					data: { previousState: from, reason, ...(placementReason === undefined ? {} : { placementReason }) },
				},
			]),
		).catch(loggedAs("recording a sandbox's error", sandboxId));
		return result !== undefined && "moved" in result ? result.moved : undefined;
	}

	return { fail };
}
