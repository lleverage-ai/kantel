/**
 * The stack object's alarm: armed for the soonest thing owed, and never left unarmed by a run that fails.
 */

/** Safety alarm armed before a Durable Object alarm runs, so a crash or eviction never leaves no wake behind. */
export const ALARM_SAFETY_MS = 60_000;

/** The alarm methods `runSafeAlarm` needs from Durable Object storage. */
export interface AlarmStorage {
	getAlarm(): Promise<number | null>;
	setAlarm(at: number): Promise<void>;
	deleteAlarm(): Promise<void>;
}

/**
 * Coordinates Durable Object alarm wakes: `wakeAt` arms an alarm unless one is already armed sooner (logging any
 * failure before rethrowing), and `run` arms a safety wake before running `work`, then replaces or removes it from
 * `work`'s answer and any `wakeAt` calls made while `work` ran. Each reads the alarm and sets it in a turn of its own, or
 * of two asked for at once the later could be the one left armed.
 */
export function createAlarmCoordinator(
	storage: AlarmStorage,
	options: {
		readonly now?: () => number;
		readonly safetyMs?: number;
		readonly log?: (message: string, error: unknown) => void;
	} = {},
) {
	const now = options.now ?? Date.now;
	const safetyMs = options.safetyMs ?? ALARM_SAFETY_MS;
	const log = options.log ?? ((message, error) => console.error(message, error));
	let active = false;
	let pendingWake = Number.POSITIVE_INFINITY;
	let last: Promise<unknown> = Promise.resolve();
	const inTurn = <T>(change: () => Promise<T>): Promise<T> => {
		const turn = last.then(change);
		last = turn.catch(() => undefined);
		return turn;
	};
	/** Arms the alarm for `at` unless one is armed sooner; answers whether it did. */
	const armBy = (at: number) =>
		inTurn(async () => {
			const armed = await storage.getAlarm();
			if (armed !== null && armed <= at) return false;
			await storage.setAlarm(at);
			return true;
		});

	return {
		async wakeAt(at: number): Promise<void> {
			if (active && at < pendingWake) pendingWake = at;
			try {
				await armBy(at);
			} catch (error) {
				log("kantel: could not set alarm", error);
				throw error;
			}
		},
		async run(work: () => Promise<number | undefined>): Promise<void> {
			const safetyAt = now() + safetyMs;
			let safetyArmed = false;
			try {
				safetyArmed = await armBy(safetyAt);
			} catch (error) {
				log("kantel: could not set safety alarm", error);
			}
			active = true;
			pendingWake = Number.POSITIVE_INFINITY;
			let next: number | undefined;
			try {
				next = await work();
			} finally {
				active = false;
			}
			const during = pendingWake;
			pendingWake = Number.POSITIVE_INFINITY;
			try {
				await inTurn(async () => {
					const armed = await storage.getAlarm();
					const realArmed = armed !== null && (!safetyArmed || armed !== safetyAt) ? armed : Number.POSITIVE_INFINITY;
					const desired = Math.min(next ?? Number.POSITIVE_INFINITY, realArmed, during);
					if (Number.isFinite(desired)) {
						if (armed !== desired) await storage.setAlarm(desired);
					} else if (safetyArmed && armed === safetyAt) {
						await storage.deleteAlarm();
					}
				});
			} catch (error) {
				log("kantel: could not update alarm after duties", error);
			}
		},
	};
}
