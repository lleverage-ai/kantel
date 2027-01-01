/**
 * Making an isolate a microVM.
 */

import { KantelError } from "@kantel/contracts";
import type { Placement, SandboxSpec } from "./lifecycle.ts";

/** Where an upgraded isolate's `/workspace` files are in its microVM; `/workspace` there is a link to it. */
export const UPGRADE_WORKSPACE = "/home/user/workspace";

/**
 * How much an upgrade moves between two hosts (`upgrade` when the isolate's own host can't make the microVM): at most
 * this many files and bytes, as the control plane carries them. Its own host moves any amount.
 */
export const UPGRADE_MOVE_LIMITS = { files: 20_000, bytes: 256 * 1024 * 1024 } as const;

/** What an upgrade makes (`SandboxBackend.upgrade`): a microVM create's spec, and what it starts from. */
export interface UpgradeSpec extends SandboxSpec {
	/**
	 * Start the microVM from this snapshot (a `ref` the backend answered, of a microVM), as a create from it would, its
	 * memory restored where it holds it, and lay the isolate's files over what it has at `UPGRADE_WORKSPACE`. Absent:
	 * its image. Not `fromSnapshot`, which is where a stopped isolate's own files are.
	 */
	readonly intoSnapshot?: string;
}

/** What `upgrade` answers: the microVM's placement, and how its files got there. */
export interface UpgradedPlacement extends Placement {
	/** `host`: the isolate's own host made the microVM and moved the files itself; `control-plane`: Kantel moved them. */
	readonly path: "host" | "control-plane";
	/** The files, links and directories moved, and the files' bytes. */
	readonly files: number;
	readonly bytes: number;
}

/** An upgrade's outcome as `settleUpgrade` answers it: done, with the microVM, or failed and rolled back. */
export type UpgradeOutcome =
	| { readonly state: "done"; readonly placement: UpgradedPlacement }
	| { readonly state: "failed"; readonly reason?: string };

/** What a backend's upgrade whose outcome isn't known was refused with (`upgradeOutcomeUnknown`). */
const unknownUpgrades = new WeakSet<KantelError>();

/**
 * An upgrade whose outcome isn't known: its host was sent it and didn't answer, and couldn't be asked since. Neither
 * done nor failed: the caller keeps the sandbox as it is (starting) until `settleUpgrade` says which.
 */
export function upgradeOutcomeUnknown(message: string): KantelError {
	const error = new KantelError("unavailable", message);
	unknownUpgrades.add(error);
	return error;
}

/** Whether `error` is `upgradeOutcomeUnknown`'s. */
export function isUpgradeOutcomeUnknown(error: unknown): boolean {
	return error instanceof KantelError && unknownUpgrades.has(error);
}
