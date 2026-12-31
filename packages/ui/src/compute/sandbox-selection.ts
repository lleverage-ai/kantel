/* The rules the Sandboxes page's selection and bulk actions keep, apart from React so they can be tested alone. */

/**
 * Each sandbox's changes made on the page, counted. An answer that took a while (one of a bulk stop) applies only if
 * nothing changed its sandbox after it was asked: a later stop, resume or delete wins, and a deleted one stays deleted.
 */
export class ChangeCounter {
	readonly #counts = new Map<string, number>();
	readonly #runs = new Map<string, number>();

	/** What to hand back to `take` when the answer comes. */
	ask(id: string): number {
		return this.#counts.get(id) ?? 0;
	}

	/** Whether a change applies, counting it if so: always for one with no `asked`, else only if nothing came after. */
	take(id: string, asked?: number): boolean {
		const count = this.#counts.get(id) ?? 0;
		if (asked !== undefined && asked !== count) return false;
		this.#counts.set(id, count + 1);
		return true;
	}

	/** Someone asked to change whether or where it runs (a pause, a move, a delete), counted before it has an answer. */
	runs(id: string): void {
		this.#runs.set(id, this.ran(id) + 1);
	}

	/** How many of those there have been. */
	ran(id: string): number {
		return this.#runs.get(id) ?? 0;
	}
}

/**
 * A bulk stop's `stop` for one of `targets`, which leaves alone one that someone paused, resumed, moved or deleted
 * while its turn was still to come: what they asked last stands. A stop would lose the memory a pause kept.
 */
export function unlessAskedSince<T extends { readonly id: string }>(
	changes: Pick<ChangeCounter, "ran">,
	targets: readonly T[],
	stop: (target: T) => Promise<void>,
): (target: T) => Promise<void> {
	const before = new Map(targets.map(({ id }) => [id, changes.ran(id)]));
	return async (target) => {
		if (changes.ran(target.id) === before.get(target.id)) await stop(target);
	};
}

/**
 * What the list does with a change's answer, which is the sandbox as it is now: shows it, unless a later change came
 * first. Then the order they were made in isn't known, so it reads the list again and ends with what's there now.
 */
export function changeTaken(
	changes: ChangeCounter,
	id: string,
	asked?: number,
): { readonly show: boolean; readonly reload: boolean } {
	const show = changes.take(id, asked);
	return { show, reload: !show };
}

/** The ticked IDs still shown: one a search, a filter or a delete hides is dropped, not kept for when it's back. */
export function keepShown(ticked: ReadonlySet<string>, shown: Iterable<string>): ReadonlySet<string> {
	const showing = new Set(shown);
	const kept = new Set([...ticked].filter((id) => showing.has(id)));
	return kept.size === ticked.size ? ticked : kept;
}

/** How many of a bulk action's calls are on their way at once. */
const AT_ONCE = 4;

/** `call` for each target, a few at a time and in order, telling `onEnded` each time one more has ended, either way. */
export async function settledInTurns<T>(
	targets: readonly T[],
	call: (target: T) => Promise<unknown>,
	onEnded: (ended: number) => void,
): Promise<PromiseSettledResult<unknown>[]> {
	const results: PromiseSettledResult<unknown>[] = [];
	const left = targets.entries();
	let ended = 0;
	const turn = async () => {
		for (const [at, target] of left) {
			[results[at]] = (await Promise.allSettled([call(target)])) as [PromiseSettledResult<unknown>];
			onEnded(++ended);
		}
	};
	await Promise.all(Array.from({ length: AT_ONCE }, turn));
	return results;
}

/** How many names a failure lists before it counts the rest, which stay ticked. */
const NAMED = 5;

/** What of a bulk action failed, by name, each reason once: "Kantel couldn't stop api and web: Its host is away." */
export function failuresText(
	what: string,
	targets: readonly { readonly name: string }[],
	results: readonly PromiseSettledResult<unknown>[],
): string {
	const named = new Map<string, string[]>();
	for (const [at, { name }] of targets.entries()) {
		const result = results[at];
		if (result?.status !== "rejected") continue;
		const why = result.reason instanceof Error ? result.reason.message : "Try again.";
		named.set(why, [...(named.get(why) ?? []), name]);
	}
	return [...named]
		.map(([why, names]) => {
			const more = names.length - NAMED;
			const list = more > 0 ? [...names.slice(0, NAMED), `${more} more`] : names;
			const words = list.length === 1 ? list[0] : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
			return `Kantel couldn't ${what} ${words}: ${why}${/[.!?]$/.test(why) ? "" : "."}`;
		})
		.join(" ");
}

/** A bulk action's targets left after an attempt: only those that failed, so trying again doesn't repeat the rest. */
export function stillToDo<T>(targets: readonly T[], results: readonly PromiseSettledResult<unknown>[]): T[] {
	return targets.filter((_, at) => results[at]?.status === "rejected");
}

/**
 * What a confirmation asks about once an attempt on `attempted` has settled: the ones that failed, if it is still
 * asking about `attempted`; otherwise whatever it asks now. A confirmation closed while its attempt ran stays closed,
 * and one opened since keeps its own targets.
 */
export function retryTargets<T>(
	current: readonly T[] | undefined,
	attempted: readonly T[],
	results: readonly PromiseSettledResult<unknown>[],
): readonly T[] | undefined {
	return current === attempted ? stillToDo(attempted, results) : current;
}
