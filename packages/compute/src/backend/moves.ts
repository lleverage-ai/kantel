/**
 * Moving a microVM to another host in its pool.
 */

import type { BackendGitSigning } from "./egress.ts";
import type { BootOptions, Placement } from "./lifecycle.ts";

/** Moving a microVM to another host in its pool. */
export interface BackendMoves {
	/**
	 * Moves a microVM (`POST /sandboxes/{id}/move`), with its ID, disk and sticky disks' copies, and starts it there as
	 * `spec` boots it, cold, on its disk: answers its placement there, running. A running one (`spec.running`) is copied as
	 * it runs, then stopped and copied again. The sandbox is on its old host until it runs on its new one; a failure before
	 * then leaves it where it was (stopped, once it was stopped for the move). `upgradeOutcomeUnknown` when that isn't
	 * known (`settle` says). Sent again with the same `operationId`, it goes on with the first.
	 */
	move(sandboxId: string, spec: MoveSpec, operationId: string): Promise<Placement>;
	/**
	 * The outcome of move `operationId`, for one whose answer was lost: done once it switched, else rolled back so that
	 * it can't land later. Rejects `unavailable` while it can't be told.
	 */
	settle(sandboxId: string, operationId: string): Promise<MoveOutcome>;
	/**
	 * A move's dry run: each host a move of the sandbox may take it to now, with what it does with its memory and the
	 * pause it takes. Undefined where that can't be said.
	 */
	plan(sandboxId: string, spec: MovePlanSpec): Promise<readonly MoveOption[] | undefined>;
}

/**
 * A move of a microVM to another host (`BackendMoves.move`): a boot's options on its new host (its egress, revision,
 * mounts, the hosts it may go to), its account, the host asked for, and whether it runs.
 */
export interface MoveSpec extends Omit<BootOptions, "fromSnapshot" | "rebase" | "rebaseTo" | "size" | "shape"> {
	readonly accountId: string;
	/** The one host asked for (`POST /sandboxes/{id}/move`'s `hostId`), among `eligibleHosts`. */
	readonly to?: string;
	/** The pool it is kept to, as a create's: the new host must be in it. */
	readonly poolId?: string;
	/** Told, with its new host, once its files are there and it starts there. */
	readonly onStarting?: (hostId: string) => void;
	/**
	 * It runs: copied as it runs, then stopped without its memory (its processes end), copied again (only what it wrote
	 * since), and started on its new host.
	 */
	readonly running?: boolean;
	/**
	 * Awaited, with its new host, before a running sandbox is stopped: rejects when it may not be (it changed
	 * meanwhile), and the move is rolled back, the sandbox left running where it was.
	 */
	readonly onStopping?: (hostId: string) => Promise<MoveStopping>;
	/**
	 * Keep its memory where its new host's CPU and runtime match its own: a running sandbox is stopped keeping it, and
	 * it carries on there. A host where it can be kept is chosen first; elsewhere it restarts.
	 */
	readonly keepMemory?: boolean;
	/**
	 * Awaited once its new host is chosen, before anything is copied: that host, and whether its memory goes too (and
	 * why not, where it might have; the reason names no host). A rejection gives the move up before anything is sent,
	 * its intent cleared, or, where that can't be done, leaves it to be settled (`BackendMoves.settle`).
	 */
	readonly onPlanned?: (hostId: string, memory: MoveMemory) => Promise<void>;
}

/**
 * What a running sandbox's move is told as it is about to stop it: what it starts with on its new host, all of it in
 * place of `MoveSpec`'s. Its env, egress, signing and ports may each have changed as its first copy was made, and its old
 * host been sent them: its final copy carries its egress, and its new host refuses a boot from before that.
 */
export interface MoveStopping
	extends Pick<
		MoveSpec,
		"clearGitSigning" | "egress" | "egressRevision" | "env" | "gitSigning" | "ports" | "signingVersion"
	> {
	/** Called once it is stopped, as its final copy is made. */
	readonly onStopped: () => void;
}

/** What a move does with a sandbox's memory: keeps it, or restarts it, and why (where it might have been kept). */
export interface MoveMemory {
	readonly kept: boolean;
	readonly reason?: string;
}

/**
 * A move's outcome as `BackendMoves.settle` answers it: done, the sandbox running on its new host, or failed and rolled back
 * (where it was: stopped, once a running sandbox's move has stopped it).
 */
export type MoveOutcome =
	| { readonly state: "done"; readonly placement: Placement }
	| { readonly state: "failed"; readonly reason?: string };

/** A move's dry run (`BackendMoves.plan`): the sandbox's account, the hosts it may go to, its pool, and whether it runs. */
export interface MovePlanSpec {
	readonly accountId: string;
	readonly eligibleHosts: readonly string[];
	readonly poolId?: string;
	readonly running?: boolean;
	/** Public metadata for the sandbox's host-side Git signing key, when one applies. */
	readonly gitSigning?: BackendGitSigning;
}

/**
 * One host a move may take a sandbox to now: what a move there that asks to keep its memory does with it, and where it
 * keeps it, the pause it takes (its memory's bytes over the link's rate, measured by the hosts or assumed).
 */
export interface MoveOption {
	readonly hostId: string;
	readonly memory: MoveMemory;
	readonly pauseMs?: number;
	readonly memoryBytes?: number;
	readonly bytesPerSecond?: number;
	readonly rateMeasured?: boolean;
}
