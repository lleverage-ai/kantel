/**
 * Running sandboxes' set-up whose gateway went, taken up by a sweep. It keeps which of them had none to take up, so that
 * each is read again only once its rules have changed.
 */
import { NEVER } from "../due.ts";
import { environmentIdsOf } from "../environments/environment-resolution.ts";
import type { EnvironmentSetup } from "../environments/environment-setup.ts";
import { takenUpDue } from "../environments/waiting-clones.ts";
import type { ComputeStore } from "../store.ts";
import type { GatewayWork } from "../work.ts";
import type { Scan } from "./scan.ts";

export interface SetUpsOptions {
	readonly store: ComputeStore;
	readonly work: Pick<GatewayWork, "pending">;
	readonly environmentSetup: Pick<EnvironmentSetup, "setUpDue" | "setUpWaiting">;
}

export interface SetUps {
	sweepSetUp(scan: Scan): Promise<readonly number[]>;
}

export function createSetUps(options: SetUpsOptions): SetUps {
	const { store } = options;
	const { pending } = options.work;
	const { setUpDue, setUpWaiting } = options.environmentSetup;

	/** The rules (`egressRevision`) each running sandbox last had no set-up to take up with (`sweepSetUp`). */
	let setUpBy: ReadonlyMap<string, number> = new Map();

	/**
	 * Takes up running sandboxes' set-up whose gateway went, clones and files (`takenUpDue`), and answers when what a
	 * gateway is at may be. What a scan reads doesn't say which have any, so it reads those that may, in one query: with
	 * environments, whose rules changed since they started, as giving one changes them. One with none is read again only
	 * once its rules have changed since (`setUpBy`), and one with some at each sweep.
	 */
	async function sweepSetUp({ at, latestSummaries }: Scan): Promise<readonly number[]> {
		const without = new Map<string, number>();
		const may: string[] = [];
		for (const { id, state, egressRevision = 0, startedAt = 0, ...sandbox } of latestSummaries.values()) {
			if (state !== "running" || egressRevision <= startedAt || environmentIdsOf(sandbox).length === 0) continue;
			if (setUpBy.get(id) === egressRevision) without.set(id, egressRevision);
			else if (!pending.has(id)) may.push(id);
		}
		const read = may.length === 0 ? [] : await store.sandboxes.list(undefined, { id: may });
		for (const sandbox of read) {
			if (setUpDue(sandbox) <= at) setUpWaiting(sandbox);
			// Only one that runs still says it has none: a stop or an upgrade begun since may be undone, and its run go on.
			else if (sandbox.state === "running" && takenUpDue(sandbox) === NEVER) {
				without.set(sandbox.id, sandbox.egressRevision ?? 0);
			}
		}
		setUpBy = without;
		return read.map(setUpDue);
	}

	return { sweepSetUp };
}
