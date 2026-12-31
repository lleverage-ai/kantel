// One request for every graph on the page. Each row of Sandboxes and Hosts reads its own usage as if it were alone; the
// reads asked for at the same moment (every graph in a tab polls together, `useLiveUsage`) go in one call here.

import { KantelApiError } from "@kantel/api/sdk";
import type { UsageRead, UsageSeries } from "@kantel/ui";

/** How long reads are gathered: the graphs' timers fire within a few milliseconds of each other. */
export const GATHER_MS = 20;

/** The most one call takes: the API's `MAX_USAGE_READ`. */
export const MOST_AT_ONCE = 100;

/**
 * Reads many at once: each ID's points newer than its time. One it leaves out can't be seen, or is gone. `account` is
 * where they are, as a page shows one account's.
 */
export type UsageReadMany = (query: {
	readonly since: { readonly [id: string]: number };
	readonly account?: string;
}) => Promise<ReadonlyMap<string, UsageSeries>>;

interface Asked {
	since: number;
	readonly accountId: string | undefined;
	/** Settles it with `series`, or as `series` fails. */
	readonly answer: (series: UsageSeries | Promise<UsageSeries>) => void;
	readonly answered: Promise<UsageSeries>;
}

/** `many` as a `UsageRead`. From a gateway without its route, each is read by `one`, as they were before it. */
export function gatheredUsage(many: UsageReadMany, one: UsageRead): UsageRead {
	let waiting = new Map<string, Asked>();
	let served = true;

	const send = async (account: string | undefined, batch: readonly (readonly [string, Asked])[]) => {
		try {
			const read = await many({
				since: Object.fromEntries(batch.map(([id, { since }]) => [id, since])),
				...(account === undefined ? {} : { account }),
			});
			for (const [id, { answer }] of batch) {
				answer(read.get(id) ?? Promise.reject(new Error("There are no readings of it.")));
			}
		} catch (error) {
			served = !(error instanceof KantelApiError && error.status === 404);
			for (const [id, { since, answer }] of batch) answer(served ? Promise.reject(error) : one(id, since));
		}
	};

	const ask = (since: number, accountId: string | undefined): Asked => {
		let answer: Asked["answer"] = () => {};
		const answered = new Promise<UsageSeries>((resolve) => {
			answer = resolve;
		});
		return { since, accountId, answer, answered };
	};

	return (id, since, accountId) => {
		if (!served) return one(id, since);
		if (waiting.size === 0) {
			setTimeout(() => {
				// An account's own: Kantel answers one at a time, and a page moving to another may ask of both at once.
				const asked = [...waiting];
				waiting = new Map();
				for (const account of new Set(asked.map(([, { accountId }]) => accountId))) {
					const all = asked.filter(([, { accountId }]) => accountId === account);
					for (let at = 0; at < all.length; at += MOST_AT_ONCE) void send(account, all.slice(at, at + MOST_AT_ONCE));
				}
			}, GATHER_MS);
		}
		const asked = waiting.get(id) ?? ask(since, accountId);
		// Two graphs of one (its row and its open dialog): the earlier time has what both want.
		asked.since = Math.min(asked.since, since);
		waiting.set(id, asked);
		return asked.answered;
	};
}
