/**
 * Running sandboxes' set-up whose gateway went, taken up by a sweep. It keeps which of them had none to take up, so that
 * each is read again only once its rules have changed.
 */
import { environmentIdsOf } from "../environments/environment-resolution.ts";
import type { EnvironmentSetup } from "../environments/environment-setup.ts";
import { leftForNextStart } from "../environments/pending-set-up.ts";
import type { ComputeStore, StoredSandbox } from "../store.ts";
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

	/** The run and rules each running sandbox last had no set-up to take up in (`sweepSetUp`). */
	let setUpBy: ReadonlyMap<string, string> = new Map();
	const runOf = ({ startedAt, egressRevision }: Pick<StoredSandbox, "startedAt" | "egressRevision">) =>
		`${startedAt} ${egressRevision}`;

	/**
	 * Takes up running sandboxes' set-up whose gateway went, clones and files (`takenUpDue`), and answers when what a
	 * gateway is at may be. What a scan reads doesn't say which have any, so it reads those that may, in one query: with
	 * environments. One with none is read again only once it has started again or its rules have changed (`setUpBy`), as
	 * giving it an environment changes them, and one with some at each sweep, until all that is left is its next start's.
	 */
	async function sweepSetUp({ at, latestSummaries }: Scan): Promise<readonly number[]> {
		const without = new Map<string, string>();
		const may: string[] = [];
		for (const sandbox of latestSummaries.values()) {
			const { id, state } = sandbox;
			if (state !== "running" || environmentIdsOf(sandbox).length === 0) continue;
			if (setUpBy.get(id) === runOf(sandbox)) without.set(id, runOf(sandbox));
			else if (!pending.has(id)) may.push(id);
		}
		const read = may.length === 0 ? [] : await store.sandboxes.list(undefined, { id: may });
		for (const sandbox of read) {
			if (setUpDue(sandbox) <= at) setUpWaiting(sandbox);
			// Only one that runs still says it has none: a stop or an upgrade begun since may be undone, and its run go on.
			else if (
				sandbox.state === "running" &&
				(sandbox.pendingProvision ?? []).every((work) => leftForNextStart(sandbox, work, at))
			) {
				without.set(sandbox.id, runOf(sandbox));
			}
		}
		setUpBy = without;
		return read.map(setUpDue);
	}

	return { sweepSetUp };
}
