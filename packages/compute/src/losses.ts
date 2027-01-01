/**
 * How a sandbox's loss with its host ends, whether it stands (`endLoss`) or the sandbox is made again elsewhere. Finding
 * a host lost is `lost-hosts.ts`'s, and making its sandboxes again `recreations.ts`'s, which both need this. It needs the
 * store, commands' ends, snapshots' bytes and events, and keeps nothing.
 */
import type { Commands } from "./commands/commands.ts";
import type { Events } from "./events.ts";
import { HOST_LOST_REASON } from "./hosts/lost-hosts.ts";
import type { SnapshotBytes } from "./snapshots/snapshot-bytes.ts";
import { recordedHost } from "./snapshots/snapshot-refs.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";

export interface LossesOptions {
	readonly store: ComputeStore;
	readonly commands: Pick<Commands, "killCommandsOf">;
	readonly snapshotBytes: Pick<SnapshotBytes, "deleteForGood">;
	readonly emit: Events["emit"];
}

export interface Losses {
	/** Ends a loss that stands, as its record says it is still owed (`lostEvent`). */
	endLoss(sandbox: StoredSandbox): Promise<void>;
	endWithLostHost(sandbox: StoredSandbox, eventId: string): Promise<(current: StoredSandbox) => StoredSandbox>;
}

export function createLosses(options: LossesOptions): Losses {
	const { store, emit } = options;
	const { killCommandsOf } = options.commands;
	const { deleteForGood } = options.snapshotBytes;

	/**
	 * Ends a sandbox's loss, the one path for all of it, as its record says it is still owed (`lostEvent`): its
	 * `sandbox.lost` event stored under the ID the record keeps (a retry writes over it rather than add another), its
	 * commands ended (its host can't be asked), and its automatic snapshots on the lost host deleted, the record's pointers
	 * to them first. Only then is the marker cleared: a
	 * failure anywhere leaves it, for a later loss pass, the host's return (`reportSandboxLost`) or its delete to finish.
	 * Each step may be done again.
	 */
	async function endLoss(sandbox: StoredSandbox): Promise<void> {
		const due = sandbox.lostEvent;
		if (due === undefined) return;
		const reason = due.reason ?? HOST_LOST_REASON;
		await emit(
			"sandbox.lost",
			sandbox.accountId,
			{ sandbox, data: { previousState: due.previousState, reason } },
			due.eventId,
		);
		const withoutStale = await endWithLostHost(sandbox, due.eventId);
		await store.sandboxes.update(sandbox.id, (current) => {
			if (current.lostEvent?.eventId !== due.eventId) return undefined;
			const { lostEvent: _, ...rest } = withoutStale(current);
			return rest;
		});
	}

	/**
	 * What a sandbox's loss (its `lostEvent`, `eventId`) ends, whether its loss stands or it is made again elsewhere: its
	 * commands (its host can't be asked), and its automatic snapshots on the lost host, deleted once the record's pointers
	 * to them are cleared. That host, should it come back, deletes the sandbox with the snapshots its stops took, but
	 * keeps those taken by hand, so each stays on record until its bytes are deleted (`deleteForGood`). Each step may be
	 * done again. Answers the rule for those pointers, for the write that clears its marker to keep too.
	 *
	 * Its commands are only the lost machine's: those of its memory as `sandbox` (the lost record) has it
	 * (`memoryDropped.generation`) or before. A sandbox made again moves that generation on as it leaves `lost`
	 * (`recreateLost`), so a pass that read the lost record late never ends a command its replacement runs.
	 */
	async function endWithLostHost(
		sandbox: StoredSandbox,
		eventId: string,
	): Promise<(current: StoredSandbox) => StoredSandbox> {
		const generation = sandbox.memoryDropped?.generation ?? 0;
		const listed = (await store.unendedCommands(sandbox.id)).filter(
			(command) => (command.memoryGeneration ?? 0) <= generation,
		);
		await killCommandsOf(sandbox.id, {
			listed,
			note: `kantel: killed: the sandbox was lost: ${HOST_LOST_REASON}\n`,
			reconcile: false,
		});
		// Only those on the lost host: one a move left on another keeps its record and its bytes; saved ones stay.
		const doomed = (await store.snapshots.list({ sandboxId: sandbox.id })).filter(
			(snapshot) =>
				snapshot.kind === "automatic" && sandbox.hostId !== undefined && recordedHost(snapshot) === sandbox.hostId,
		);
		// One rule for the record's pointers, kept by every write here as the record is then: none names a snapshot doomed
		// here, or one whose record is gone (a retry's, deleted by the try it follows). They go before the records, and
		// once more with the marker, so no interruption or concurrent change between leaves one behind.
		const doomedIds = new Set(doomed.map((snapshot) => snapshot.id));
		const missing = new Set<string>();
		const stale = (id: string | undefined) => id !== undefined && (doomedIds.has(id) || missing.has(id));
		const withoutStale = (current: StoredSandbox): StoredSandbox => ({
			...current,
			...(stale(current.latestSnapshotId) ? { latestSnapshotId: undefined, latestSnapshotAt: undefined } : {}),
			...(stale(current.pausedSnapshotId) ? { pausedSnapshotId: undefined } : {}),
		});
		await store.sandboxes.update(sandbox.id, (current) =>
			current.lostEvent?.eventId !== eventId || (!stale(current.latestSnapshotId) && !stale(current.pausedSnapshotId))
				? undefined
				: withoutStale(current),
		);
		for (const snapshot of doomed) {
			// Deleted already: its record goes with its bytes.
			if (!snapshot.retiring?.settling) await deleteForGood(snapshot.id);
		}
		const latest = await store.sandboxes.get(sandbox.id);
		for (const id of [latest?.latestSnapshotId, latest?.pausedSnapshotId]) {
			if (id !== undefined && (await store.snapshots.get(id)) === undefined) missing.add(id);
		}
		await store.sandboxes.update(sandbox.id, (current) =>
			current.lostEvent?.eventId !== eventId || (!stale(current.latestSnapshotId) && !stale(current.pausedSnapshotId))
				? undefined
				: withoutStale(current),
		);
		return withoutStale;
	}

	return { endLoss, endWithLostHost };
}
