// What someone asked of whether or where each sandbox runs (a pause, a resume, a move, a delete), counted as it is asked
// and before it has an answer, for as long as the console runs: its row and its page count alike, so a bulk stop goes by
// both, even once its list has gone.

const asked = new Map<string, number>();

const countOf = (id: string): number => asked.get(id) ?? 0;

/** Counts one more, about to be asked of sandbox `id`. */
export const noteRunAsked = (id: string): void => void asked.set(id, countOf(id) + 1);

/**
 * A bulk stop's `stop` for one of `targets`, which leaves alone one that someone paused, resumed, moved or deleted
 * while its turn was still to come: what they asked last stands. A stop would lose the memory a pause kept.
 */
export function unlessAskedSince<T extends { readonly id: string }>(
	targets: readonly T[],
	stop: (target: T) => Promise<void>,
): (target: T) => Promise<void> {
	const before = new Map(targets.map(({ id }) => [id, countOf(id)]));
	return async (target) => {
		if (countOf(target.id) === before.get(target.id)) await stop(target);
	};
}
