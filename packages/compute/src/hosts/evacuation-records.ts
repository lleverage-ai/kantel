/**
 * An evacuation's record: each sandbox of its host as it is now, what became of its moves, and its end, each written only
 * on the run it is of, and by the gateway that holds it where that matters. What is written of a sandbox is
 * `hosts/evacuation-outcomes.ts`'s to say; nothing is kept here.
 */
import { leaseLapsed } from "../claims.ts";
import { LISTED_STATES } from "../sandbox-records.ts";
import type { ComputeStore, StoredEvacuation, StoredEvacuationSandbox, StoredSandbox } from "../store.ts";
import { evacuationDone, evacuationSandboxOf } from "./evacuation-outcomes.ts";

export interface EvacuationRecordsOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
}

export interface EvacuationRecords {
	changeEvacuation(
		hostId: string,
		run: string,
		change: (sandboxes: readonly StoredEvacuationSandbox[]) => readonly StoredEvacuationSandbox[] | undefined,
		token?: string,
	): Promise<StoredEvacuation | undefined>;
	lookAtEvacuation(
		hostId: string,
		run: string,
		token: string,
		ours: ReadonlySet<string>,
	): Promise<StoredEvacuation | undefined>;
	endEvacuation(
		hostId: string,
		run: string,
		token: string,
		state: "done" | "failed" | "stopped",
		reason?: string,
	): Promise<void>;
	settleEndedEvacuation(evacuation: StoredEvacuation): Promise<StoredEvacuation | undefined>;
}

export function createEvacuationRecords(options: EvacuationRecordsOptions): EvacuationRecords {
	const { store, now } = options;

	/**
	 * Writes an evacuation's sandboxes as `change` makes them from the record as it is now, only while it is the run
	 * `run`: a write never lands on a later evacuation of the host. With `token`, only while that lease holds it, running,
	 * so a gateway that lost it (its lease run out, another taking it on) looks and begins moves no more; without, a
	 * move's outcome, which lands whoever holds it, and after it ended (undrained as the move went on).
	 */
	function changeEvacuation(
		hostId: string,
		run: string,
		change: (sandboxes: readonly StoredEvacuationSandbox[]) => readonly StoredEvacuationSandbox[] | undefined,
		token?: string,
	): Promise<StoredEvacuation | undefined> {
		return store.evacuations.update(hostId, (current) => {
			if (current.run !== run) return undefined;
			if (
				token !== undefined &&
				(current.state !== "running" || current.lease?.token !== token || leaseLapsed(current.lease, now()))
			) {
				return undefined;
			}
			const sandboxes = change(current.sandboxes);
			return sandboxes === undefined ? undefined : { ...current, sandboxes };
		});
	}

	/**
	 * Looks at an evacuation's host again, and writes its sandboxes as they are now (`evacuationSandboxOf`): each on it,
	 * in the order the store has them, those it had that are elsewhere now, and those gone left out. `ours` are this
	 * gateway's moves under way; written only while its lease (`token`) holds it.
	 */
	async function lookAtEvacuation(
		hostId: string,
		run: string,
		token: string,
		ours: ReadonlySet<string>,
	): Promise<StoredEvacuation | undefined> {
		const read = await store.evacuations.get(hostId);
		if (read === undefined || read.run !== run || read.state !== "running") return undefined;
		const onHost = await store.sandboxes.list({ hostId }, { state: LISTED_STATES });
		const records = new Map(onHost.map((sandbox) => [sandbox.id, sandbox]));
		const missingIds = read.sandboxes
			.filter((item) => !records.has(item.sandboxId) && !evacuationDone(item))
			.map((item) => item.sandboxId);
		if (missingIds.length > 0) {
			for (const elsewhere of await store.sandboxes.list(undefined, { id: missingIds })) {
				records.set(elsewhere.id, elsewhere);
			}
		}
		return changeEvacuation(
			hostId,
			run,
			(sandboxes) => {
				const known = new Set(sandboxes.map((item) => item.sandboxId));
				const kept = sandboxes.flatMap((item) => {
					if (evacuationDone(item)) return [item];
					const next = evacuationSandboxOf(hostId, item, records.get(item.sandboxId), ours.has(item.sandboxId));
					return next === undefined ? [] : [next];
				});
				const added = onHost.flatMap((sandbox) => {
					if (known.has(sandbox.id)) return [];
					const next = evacuationSandboxOf(hostId, undefined, sandbox, false);
					return next === undefined ? [] : [next];
				});
				return [...kept, ...added];
			},
			token,
		);
	}

	/** Ends an evacuation as `state`, said `reason`, its lease let go. */
	async function endEvacuation(
		hostId: string,
		run: string,
		token: string,
		state: "done" | "failed" | "stopped",
		reason?: string,
	): Promise<void> {
		await store.evacuations.update(hostId, (current) => {
			// Only by the gateway holding it: one that lost it never ends another's.
			if (current.run !== run || current.state !== "running") return undefined;
			if (current.lease?.token !== token || leaseLapsed(current.lease, now())) return undefined;
			const { lease: _lease, ...rest } = current;
			return { ...rest, state, ...(reason === undefined ? {} : { reason }), endedAt: now() };
		});
	}

	/**
	 * Settles the sandboxes an evacuation that has ended left `moving` (its moves inherited from a gateway gone, or under
	 * way as its host was revoked), from their records: one moving still is left for later, one elsewhere has moved,
	 * and one still on the host failed. Answers what was written, if anything.
	 */
	async function settleEndedEvacuation(evacuation: StoredEvacuation): Promise<StoredEvacuation | undefined> {
		if (evacuation.state === "running") return undefined;
		const moving = evacuation.sandboxes.filter((item) => item.state === "moving");
		if (moving.length === 0) return undefined;
		const loaded = await store.sandboxes.list(undefined, { id: moving.map((item) => item.sandboxId) });
		const records = new Map<string, StoredSandbox>(loaded.map((sandbox) => [sandbox.id, sandbox]));
		return changeEvacuation(evacuation.id, evacuation.run, (sandboxes) => {
			let changed = false;
			const next = sandboxes.map((item): StoredEvacuationSandbox => {
				if (item.state !== "moving") return item;
				const sandbox = records.get(item.sandboxId);
				if (sandbox?.moving !== undefined) return item;
				changed = true;
				const { claim: _claim, ...rest } = item;
				if (sandbox !== undefined && sandbox.hostId !== evacuation.id && sandbox.state !== "deleted") {
					return {
						...rest,
						state: "moved",
						...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
						keptMemory: sandbox.moved?.keptMemory ?? false,
						...(sandbox.moved?.restartReason === undefined ? {} : { reason: sandbox.moved.restartReason }),
					};
				}
				return { ...rest, state: "failed", reason: "Its move didn't finish; it's where it was" };
			});
			return changed ? next : undefined;
		});
	}

	return { changeEvacuation, lookAtEvacuation, endEvacuation, settleEndedEvacuation };
}
