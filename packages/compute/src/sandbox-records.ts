/**
 * Sandboxes' records, and the ways they are changed: a state by `transition` alone, which only moves a sandbox still in
 * the state it was read in, and anything else by `patchSandbox`.
 */
import type { computeSchema } from "@kantel/api";
import { type KantelError, placementError } from "@kantel/contracts";
import { errorCauseOf } from "./error-causes.ts";
import {
	type ComputeStore,
	holdsPlace,
	neverPlaced,
	type Says,
	type StoredSandbox,
	takesPlace,
	UNDELETED_SANDBOX_STATES,
} from "./store.ts";
import { notFound } from "./util.ts";

export { neverPlaced };

type SandboxState = computeSchema.SandboxState;

export const NOT_DELETED: readonly computeSchema.SandboxState[] = [
	"starting",
	"running",
	"stopping",
	"stopped",
	"paused",
	"error",
	"lost",
	"deleting",
];
/**
 * Every state a sandbox list may show, each a stored record may hold but `deleted`: the list reads only these
 * (`listSandboxes`). A record, so a new state can't be left out of it.
 */
export const LISTED_STATES = UNDELETED_SANDBOX_STATES;

/**
 * Why a paused sandbox's commands, kept running in its memory, were killed by what let that memory go: a stop, a
 * delete, or a boot from its disk (a start, a restart on a new base).
 */
export const pausedMemoryGone = (by: "stopped" | "deleted" | "started afresh from its disk"): string =>
	`kantel: killed: the sandbox was ${by}, which let go of the memory it was paused with, and its processes with it\n`;

/**
 * What a delete keeps of a sandbox whose record names no host (`deleteOwed.attempt`): the attempt it was last made at,
 * which is as it is while it is being made, and one before its failure since.
 */
export const madeAt = (sandbox: StoredSandbox): Pick<NonNullable<StoredSandbox["deleteOwed"]>, "attempt"> => {
	if (sandbox.hostId !== undefined) return {};
	if (sandbox.deleteOwed !== undefined) return { attempt: sandbox.deleteOwed.attempt };
	const now = sandbox.lifecycle ?? 0;
	return sandbox.state === "starting" ? { attempt: now } : sandbox.state === "error" ? { attempt: now - 1 } : {};
};

/** Refused: the account has no place left for another sandbox to run. */
export const noPlaceLeft = (limit: number): KantelError =>
	placementError("exhausted", "account_limit", `The account may run ${limit} sandboxes at once`);

export interface SandboxRecordsOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	/** How many of an account's sandboxes may run at once (`AccountLimits.concurrentSandboxes`). */
	readonly activeLimit?: number;
}

export interface SandboxRecords {
	undeleted(where: Partial<StoredSandbox>): Promise<StoredSandbox[]>;
	later(previous: number | undefined): number;
	/** The sandbox's record; `not_found` when there is none. */
	mustGetSandbox(id: string): Promise<StoredSandbox>;
	transition(
		sandboxId: string,
		from: SandboxState | readonly SandboxState[],
		next: (current: StoredSandbox) => StoredSandbox,
		still?: (current: StoredSandbox) => boolean,
		says?: Says,
		expected?: StoredSandbox,
	): Promise<{ readonly moved: StoredSandbox; readonly was: StoredSandbox } | { readonly lost: StoredSandbox }>;
	patchSandbox(
		sandboxId: string,
		change: (current: StoredSandbox) => StoredSandbox | undefined,
		expected?: StoredSandbox,
		says?: Says,
	): Promise<StoredSandbox | undefined>;
	withState(sandbox: StoredSandbox, state: SandboxState, extra?: Partial<StoredSandbox>): StoredSandbox;
	/** What a record says once the memory its commands ran in is let go, `why` being what each killed so says. */
	droppedMemory(
		sandbox: StoredSandbox,
		why: string,
		settlesAt?: number,
	): Pick<StoredSandbox, "memoryDropped" | "pausedSnapshotId">;
	requireCapacity(accountId: string, adding: number): Promise<void>;
	/** Stores new sandboxes, all or none of them, refusing with `exhausted` past what the account may run. */
	insertWithinCapacity(sandboxes: readonly StoredSandbox[], accountId: string): Promise<void>;
}

export function createSandboxRecords({ store, now, activeLimit }: SandboxRecordsOptions): SandboxRecords {
	/**
	 * The sandboxes `where` names but deleted ones, in one read that names the states it wants, so the store never reads
	 * the deleted ones: they are kept, and in a busy account (a GitHub runner pool's) outnumber the rest many times over.
	 * Read whole and parsed, they are enough to run the stack object out of memory.
	 */
	const undeleted = (where: Partial<StoredSandbox>) => store.sandboxes.list(where, { state: LISTED_STATES });

	/** A timestamp after `previous`, for a field that must move on with every write whatever the gateways' clocks say. */
	const later = (previous: number | undefined) => Math.max(now(), (previous ?? 0) + 1);

	async function mustGetSandbox(id: string): Promise<StoredSandbox> {
		const sandbox = await store.sandboxes.get(id);
		if (sandbox === undefined) throw notFound("sandbox");
		return sandbox;
	}

	/**
	 * Moves a sandbox on with `update`, only while it is still in one of the states `from`: so of two calls racing on
	 * different gateways (or a stale background step and a newer call) only the first wins, and the other loses cleanly.
	 * Answers the sandbox as written, or `lost` with the sandbox as it is when it had already moved on (or `still` says
	 * no). A boot begun of one that wasn't running takes one of its account's places in the same write, or is refused
	 * (`noPlaceLeft`) and changes nothing: every way of starting one goes through here, so none goes past the limit.
	 *
	 * What it `says` (`Events.saying`) is written with it, so no move is left whose event was lost: first that it was
	 * created, where nobody has said so (`createdOwed`). Only a move that takes no place says any.
	 */
	async function transition(
		sandboxId: string,
		from: SandboxState | readonly SandboxState[],
		next: (current: StoredSandbox) => StoredSandbox,
		still: (current: StoredSandbox) => boolean = () => true,
		says?: Says,
		expected?: StoredSandbox,
	): Promise<{ readonly moved: StoredSandbox; readonly was: StoredSandbox } | { readonly lost: StoredSandbox }> {
		const allowed: readonly SandboxState[] = typeof from === "string" ? [from] : from;
		let seen: StoredSandbox | undefined;
		const change = (current: StoredSandbox) => {
			seen = current;
			const to = allowed.includes(current.state) && still(current) ? next(current) : undefined;
			if (says === undefined || to === undefined) return to;
			if (takesPlace(current, to)) throw new Error("A sandbox's move to starting says no event");
			return to.createdOwed === undefined ? to : { ...to, createdOwed: undefined };
		};
		const moved =
			activeLimit === undefined || says !== undefined || allowed.every(holdsPlace)
				? // With `expected` (the record as this call wrote it), the store may skip reading it: see `Collection.update`.
					await store.sandboxes.update(sandboxId, change, expected, says)
				: await store.updateSandboxWithinLimit(sandboxId, change, activeLimit);
		if (moved === "full") throw noPlaceLeft(activeLimit ?? 0);
		if (seen === undefined) throw notFound("sandbox");
		if (moved !== undefined) return { moved, was: seen };
		return { lost: seen };
	}

	/**
	 * Changes a sandbox's fields other than its state with `update`, so it never writes over a newer state. What it `says`
	 * is written with it, as a move's is.
	 */
	const patchSandbox = (
		sandboxId: string,
		change: (current: StoredSandbox) => StoredSandbox | undefined,
		expected?: StoredSandbox,
		says?: Says,
	) => store.sandboxes.update(sandboxId, change, expected, says);

	/** The sandbox in a new state, with its run periods, stop time and timestamps kept in step. */
	function withState(sandbox: StoredSandbox, state: SandboxState, extra: Partial<StoredSandbox> = {}): StoredSandbox {
		const at = now();
		const wasRunning = sandbox.state === "running";
		const running = state === "running";
		let runs = sandbox.runs;
		if (wasRunning && !running) runs = runs.map((run) => (run.to === undefined ? { ...run, to: at } : run));
		if (!wasRunning && running) runs = [...runs, { from: at }];
		const autoStop = extra.autoStopMinutes === undefined ? sandbox.autoStopMinutes : extra.autoStopMinutes;
		// Its agent's health is its running machine's: a boot, or a stop once done, leaves none unresponsive
		// (`reportHealth`). A stop under way keeps it and its reason, for one handed back running with the same machine.
		const stillUnresponsive =
			sandbox.health === "unresponsive" && extra.health === undefined && (state === "stopping" || state === "running");
		return {
			...sandbox,
			...extra,
			state,
			runs,
			// Its idle time counts from each start: what it was used for before it stopped doesn't carry over.
			lastActiveAt: running && !wasRunning ? at : sandbox.lastActiveAt,
			stopsAt: !running
				? undefined
				: wasRunning
					? sandbox.stopsAt
					: autoStop === null
						? undefined
						: at + autoStop * 60_000,
			startedAt: running && !wasRunning ? at : sandbox.startedAt,
			stoppedAt: state === "stopped" || state === "paused" ? at : sandbox.stoppedAt,
			lifecycle: (sandbox.lifecycle ?? 0) + 1,
			reason: extra.reason ?? (stillUnresponsive ? sandbox.reason : undefined),
			errorCause: extra.errorCause ?? (state === "stopping" ? errorCauseOf(sandbox) : undefined),
			placementReason: extra.placementReason,
			// Stranded only in the state its stranding wrote (`strandOn`).
			strandedOn: extra.strandedOn,
			// An owed delete stays attached only across `deleting`/`error` retries; deleting or recovering clears it.
			deleteOwed:
				state === "deleting" || state === "error"
					? "deleteOwed" in extra
						? extra.deleteOwed
						: sandbox.deleteOwed
					: undefined,
			...(sandbox.health === "unresponsive" && extra.health === undefined && !stillUnresponsive
				? { health: "ok" as const }
				: {}),
			// An ordinary boot's lease only in the `starting` its boot wrote (`bootLease`).
			booting: extra.booting,
			// What its stop was asked to do, only in the `stopping` that stop wrote (`beginStop`).
			stopAsked: extra.stopAsked,
			// A stop it was due for is done with once it boots again.
			...(state === "starting" ? { stopFor: undefined } : {}),
			// A drop of its memory pending only while it starts: its boot's publishing makes it `memoryDropped`, and any
			// other way out of `starting` (its boot failed, so its host may hold that memory still) lets it go.
			...(state === "starting" ? {} : { memoryDropping: undefined }),
		};
	}

	/**
	 * What a sandbox's record says as a boot lets go of the memory its commands ran in (`memoryDropped`), `why` being
	 * what each of them killed so says: written in the same write that moves it to `starting` (a move's, as it is
	 * published on its new host), so a command started after it (on the machine it boots) carries the new generation. The
	 * snapshot it was paused as goes with that memory.
	 */
	const droppedMemory = (
		sandbox: StoredSandbox,
		why: string,
		// Booted again straight after its machine ended, what that one's host may still say of its commands is waited for too.
		settlesAt = sandbox.memoryDropped?.settlesAt,
	): Pick<StoredSandbox, "memoryDropped" | "pausedSnapshotId"> => ({
		pausedSnapshotId: undefined,
		memoryDropped: {
			at: Math.max(now(), settlesAt ?? 0),
			generation: (sandbox.memoryDropped?.generation ?? 0) + 1,
			why,
			...(settlesAt === undefined ? {} : { settlesAt }),
		},
	});

	/**
	 * Refuses what would take more places than its account has left, before anything is done for it. The count may be old
	 * by the time a place is taken, so what holds the limit is the write that takes it (`transition`, `insertWithinCapacity`).
	 */
	async function requireCapacity(accountId: string, adding: number): Promise<void> {
		if (activeLimit === undefined) return;
		const active = await store.countActiveSandboxes(accountId);
		if (active + adding > activeLimit) throw noPlaceLeft(activeLimit);
	}

	async function insertWithinCapacity(sandboxes: readonly StoredSandbox[], accountId: string): Promise<void> {
		if (!(await store.insertSandboxesWithinLimit(sandboxes, accountId, activeLimit)))
			throw noPlaceLeft(activeLimit ?? 0);
	}

	return {
		undeleted,
		later,
		mustGetSandbox,
		transition,
		patchSandbox,
		withState,
		droppedMemory,
		requireCapacity,
		insertWithinCapacity,
	};
}
