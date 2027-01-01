/**
 * Which runner to make next, for which queued jobs, and what waits when none can be. Pure: a pass hands it what it read
 * and made so far (`Prospects`), makes the runner it names, and asks again (`runner-passes.ts`). When hosts with no room
 * are asked again is `runner-room.ts`'s.
 */
import {
	DEFAULT_MAX_RUNNERS,
	demandKey,
	type RunnerPool,
	type StoredGithubRunnerJob,
	type StoredGithubRunnerMachine,
	type StoredGithubRunners,
} from "./runner-records.ts";
import { asLarge, hadTurn, hostsKey, type StoredWait, type Turn, turnOf } from "./runner-room.ts";

/** The most runners a pass makes for one pool. */
const CREATES_PER_PASS = 10;

/** An integration as a pass began, and its queued and running jobs then, the oldest first. */
export interface Queue {
	readonly record: StoredGithubRunners;
	readonly activeJobs: readonly StoredGithubRunnerJob[];
}

/** The queued jobs a runner counted against `key` (`demandKey`) could take. */
export const queuedFor = ({ record, activeJobs }: Queue, key: string): StoredGithubRunnerJob[] =>
	activeJobs.filter(
		(job) => job.state === "queued" && job.pool !== undefined && demandKey(record, job.pool, job.repository) === key,
	);

/** A kind jobs are queued for, and in a repository-scoped integration their repository. */
export interface Demand {
	readonly pool: RunnerPool;
	readonly repository: string | undefined;
}

/** What `record`'s kinds are wanted for, by `demandKey`. */
export function demandsOf(
	record: StoredGithubRunners,
	activeJobs: readonly StoredGithubRunnerJob[],
): ReadonlyMap<string, Demand> {
	const { pools, scope } = record;
	const demands = new Map<string, Demand>();
	for (const job of activeJobs) {
		const pool = pools.find((candidate) => candidate.label === job.pool);
		if (job.state !== "queued" || pool === undefined) continue;
		const repository = scope === "repository" ? job.repository : undefined;
		demands.set(demandKey(record, pool.label, repository), { pool, repository });
	}
	return demands;
}

export interface Prospects {
	readonly queue: Queue;
	/** The integration as it is now: what its kinds wait for is on it. */
	readonly record: StoredGithubRunners;
	/** Its kinds, and what they are wanted for (`demandsOf`), as the pass read them before it made any. */
	readonly pools: readonly RunnerPool[];
	readonly demands: ReadonlyMap<string, Demand>;
	/** Its runners, with those this pass made. */
	readonly live: readonly StoredGithubRunnerMachine[];
	/** How many this pass made, by `demandKey`. */
	readonly made: ReadonlyMap<string, number>;
	/** Those whose create was refused or failed: not tried again this pass, should their wait not be written. */
	readonly gaveUp: ReadonlySet<string>;
	/** The sandboxes refused for want of room since the pass began. */
	readonly refusals: ReadonlySet<string> | undefined;
}

export interface Plan {
	/** Whose turn it is to have a runner: of those that may, the oldest job with none (`turnOf`). */
	readonly next?: { readonly key: string; readonly turn: Turn };
	/** The kinds left with a job to make a runner for, and when the first of them may try again. */
	readonly wanting: readonly RunnerPool[];
	readonly retryAt: number;
	/** Runners are starting, or may be made at the next pass: it is soon. */
	readonly active: boolean;
}

/** A pass that has nothing to make a runner for. */
export const NOTHING_WANTED: Plan = { wanting: [], retryAt: Number.POSITIVE_INFINITY, active: false };

/** What a kind that failed waits for (`failed`), until a runner of it made since has taken a job. */
function failureOf(
	{ record }: Queue,
	live: readonly StoredGithubRunnerMachine[],
	backoff: StoredGithubRunners["backoff"],
	key: string,
): StoredWait | undefined {
	const wait = backoff?.[key];
	const works = live.some(
		(machine) =>
			machine.tookJob === true &&
			(machine.busyAt ?? 0) > (wait?.at ?? 0) &&
			demandKey(record, machine.pool, machine.repository) === key,
	);
	return works ? undefined : wait;
}

/** The next runner to make at `now`, if any may be. */
export function nextRunner(prospects: Prospects, now: number): Plan {
	const { queue, record, pools, demands, live, made, gaveUp, refusals } = prospects;
	const refusedNow = (pool: RunnerPool) =>
		live.some(
			({ id, poolConfig }) =>
				poolConfig !== undefined &&
				refusals?.has(id) === true &&
				hostsKey(poolConfig) === hostsKey(pool) &&
				asLarge(pool, poolConfig),
		);
	const wanting: RunnerPool[] = [];
	let retryAt = Number.POSITIVE_INFINITY;
	let active = false;
	const turns: { key: string; turn: Turn; rank: number; since: number }[] = [];
	for (const [key, { pool }] of demands) {
		const mine = live.filter((machine) => machine.state !== "ending" && machine.pool === pool.label);
		const supply = mine.filter(
			(machine) => machine.state !== "busy" && demandKey(record, machine.pool, machine.repository) === key,
		).length;
		if (supply > 0) active = true;
		const job = queuedFor(queue, key)[supply];
		if (job === undefined || mine.length >= (pool.maxRunners ?? DEFAULT_MAX_RUNNERS)) continue;
		const own = failureOf(queue, live, record.backoff, key);
		if (own !== undefined && (own.until > now || supply > 0)) {
			if (supply === 0) retryAt = Math.min(retryAt, own.until);
			continue;
		}
		wanting.push(pool);
		// Refused a moment ago: the pass that hears of it comes next.
		if ((made.get(key) ?? 0) >= CREATES_PER_PASS || refusedNow(pool)) {
			active = true;
			continue;
		}
		const may = turnOf(record.backoff?.[hostsKey(pool)], pool, pools, now);
		if ("until" in may) retryAt = Math.min(retryAt, may.until);
		else if (gaveUp.has(key)) active = true;
		else turns.push({ key, ...may, since: job.queuedAt });
	}
	const [next] = turns.sort((a, b) => a.rank - b.rank || a.since - b.since);
	return { ...(next === undefined ? {} : { next }), wanting, retryAt, active };
}

/**
 * The integration as a pass lets go of it, from what it is by then (`Lease.leave`), and whether a sign of room came that
 * the pass didn't judge (`Lease.signed`).
 */
export function waitsLeft(
	current: StoredGithubRunners,
	pass: {
		readonly queue: Queue;
		readonly live: readonly StoredGithubRunnerMachine[];
		/** What waited as the pass last read or wrote it, and as it judged whose turn it was. */
		readonly backoff: StoredGithubRunners["backoff"];
		readonly judged: StoredGithubRunners["backoff"];
		readonly wanting: readonly RunnerPool[];
		readonly starting: ReadonlySet<string>;
	},
): { readonly record: StoredGithubRunners; readonly signed: boolean } {
	const { queue, live, judged, wanting, starting } = pass;
	let signed = false;
	const backoff: { [key: string]: StoredWait } = {};
	for (const [key, wait] of Object.entries(current.backoff ?? {})) {
		if (wait.room === undefined) {
			if (queuedFor(queue, key).length > 0 && failureOf(queue, live, pass.backoff, key) !== undefined)
				backoff[key] = wait;
			continue;
		}
		const here = wanting.filter((kind) => hostsKey(kind) === key);
		if (here.length === 0 && !starting.has(key)) continue;
		const { room } = wait;
		if (room.refused.length > 0 && room.round !== judged?.[key]?.room?.round) signed = true;
		const usable = room.signs.filter(({ round }) => here.some((kind) => !hadTurn(room, round, kind, current.pools)));
		backoff[key] = starting.has(key) ? wait : { ...wait, room: { ...room, signs: usable } };
	}
	const { backoff: _backoff, making: _making, ...rest } = current;
	const record = {
		...rest,
		...(Object.keys(backoff).length === 0 ? {} : { backoff }),
		...(starting.size === 0 ? {} : { making: true }),
	};
	return { record, signed };
}
