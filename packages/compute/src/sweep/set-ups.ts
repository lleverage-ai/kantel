/**
 * Running sandboxes' set-up whose gateway went, taken up by a sweep. It keeps which of them had none to take up, so that
 * each is read again only once its rules have changed.
 */
import { environmentIdsOf } from "../environments/environment-resolution.ts";
import type { EnvironmentSetup } from "../environments/environment-setup.ts";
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
	 * gateway is at may be. What a scan reads doesn't say which have any, so the store is asked which of those that may,
	 * with environments, do. One with none is asked after again only once it has started again or its rules have changed
	 * (`setUpBy`), as giving it an environment changes them, and one with some at each sweep, until all that is left is its
	 * next start's.
	 */
	async function sweepSetUp({ at, latestSummaries }: Scan): Promise<readonly number[]> {
		const runs = new Map<string, string>();
		const may: string[] = [];
		for (const sandbox of latestSummaries.values()) {
			const { id, state } = sandbox;
			if (state !== "running" || environmentIdsOf(sandbox).length === 0) continue;
			if (setUpBy.get(id) !== runOf(sandbox)) {
				if (pending.has(id)) continue;
				may.push(id);
			}
			runs.set(id, runOf(sandbox));
		}
		const some = may.length === 0 ? [] : await store.sandboxesSetUp(may);
		for (const sandbox of some) {
			if (setUpDue(sandbox) <= at) setUpWaiting(sandbox);
			// One that no longer runs isn't known to have none: a stop or an upgrade begun since may be undone, and its run go on.
			// Nor is one whose repositories nobody has said anything of for a while: a slow gateway may yet take them.
			const left =
				sandbox.state === "running" &&
				sandbox.pendingProvision?.every(({ leftIn }) => leftIn !== undefined && leftIn === sandbox.startedAt) === true;
			if (left) runs.set(sandbox.id, runOf(sandbox));
			else runs.delete(sandbox.id);
		}
		setUpBy = runs;
		return some.map(setUpDue);
	}

	return { sweepSetUp };
}
