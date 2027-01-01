/**
 * The OOM kills sandboxes' guests count, from hosts' ticks: each rise counted once, whichever gateway took the reading,
 * and told in a `sandbox.oom_kill` event. It needs the store and the events, and keeps nothing: the count and the event
 * still to be stored are on the sandbox's record.
 */
import type { Events } from "../events.ts";
import type { ComputeStore, OOMPending, StoredSandbox } from "../store.ts";
import { randomId } from "../util.ts";

export interface OOMKillsOptions {
	readonly store: Pick<ComputeStore, "sandboxes">;
	readonly emit: Events["emit"];
}

export interface OOMKills {
	/** Takes a sandbox's guest's OOM-kill count since boot, read at `at`. */
	takeOOMKills(sandboxId: string, count: number, at: number, memLimitBytes: number): Promise<void>;
}

export function createOOMKills(options: OOMKillsOptions): OOMKills {
	const { store, emit } = options;

	/**
	 * Takes a sandbox's guest's OOM-kill count since boot, read at `at`, against the one its record keeps
	 * (`StoredSandbox.oomKills`), which every gateway shares: so a rise is counted once, whichever gateway the host is on
	 * and however its readings were passed between them. The first count it keeps is a starting point (kills before it are
	 * not new); one lower than kept means the VM booted again since, so all of it is new; a reading no newer than the one
	 * kept is left out.
	 *
	 * One path for every reading, in one write: a newer, different count moves the count on and adds its kills to
	 * `unreported` (a rise, or a reset's whole count), whatever is pending; then, with no event pending, what is
	 * unreported becomes a pending `sandbox.oom_kill`, with its event's ID and all it says. The pending event is then
	 * stored under that ID and cleared, and each later reading stores it again until it is (written over under its ID,
	 * never changed). So no reading's kills are dropped, an event once tried never says anything else on any gateway,
	 * and none is lost to a write that failed.
	 */
	async function takeOOMKills(sandboxId: string, count: number, at: number, memLimitBytes: number): Promise<void> {
		let record: StoredSandbox | undefined;
		let pending: OOMPending | undefined;
		const written = await store.sandboxes.update(sandboxId, (current) => {
			record = current;
			pending = undefined;
			if (current.state === "deleted" || current.state === "deleting") return undefined;
			const kept = current.oomKills;
			if (kept === undefined) return { ...current, oomKills: { count, at } };
			// 1. The reading, if newer and different: the count moves on, and the kills it adds are unreported.
			const moves = at > kept.at && count !== kept.count;
			const added = !moves ? 0 : count < kept.count ? count : count - kept.count;
			let unreported = (kept.unreported ?? 0) + added;
			// 2. With no event pending, what is unreported becomes one, never changed after.
			pending = kept.pending;
			if (pending === undefined && unreported > 0) {
				pending = { eventId: randomId("evt"), kills: unreported, memLimitBytes, at: moves ? at : kept.at };
				unreported = 0;
			}
			if (!moves && pending === kept.pending) return undefined;
			return {
				...current,
				oomKills: {
					count: moves ? count : kept.count,
					at: moves ? at : kept.at,
					...(unreported > 0 ? { unreported } : {}),
					...(pending === undefined ? {} : { pending }),
				},
			};
		});
		const sandbox = written ?? record;
		const due: OOMPending | undefined = pending;
		if (sandbox === undefined || due === undefined) return;
		const memory = due.memLimitBytes > 0 ? ` (${Math.round((due.memLimitBytes / 1024 ** 3) * 10) / 10} GB)` : "";
		const processes = due.kills === 1 ? "a process" : `${due.kills} processes`;
		await emit(
			"sandbox.oom_kill",
			sandbox.accountId,
			{
				sandbox,
				data: {
					oomKills: due.kills,
					reason: `It ran out of memory${memory}, and its kernel killed ${processes}. Give it more memory, or run less at once.`,
				},
			},
			due.eventId,
		);
		// Cleared once stored; kills unreported since stay, for the next reading to make an event of.
		await store.sandboxes.update(sandboxId, (current) => {
			const kept = current.oomKills;
			if (kept?.pending?.eventId !== due.eventId) return undefined;
			const { pending: _, ...rest } = kept;
			return { ...current, oomKills: rest };
		});
	}

	return { takeOOMKills };
}
