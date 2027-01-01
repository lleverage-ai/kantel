/**
 * What the GitHub runner broker remembers of hosts with no room (`github-runners.ts`), so that it doesn't make a sandbox
 * for every queued job only to have each refused.
 *
 * Placement alone judges room: this is only when to ask it again. It is kept per set of hosts a kind may use (`hostsKey`:
 * its pool and required host labels), whichever kinds and repositories share them:
 *
 * - A refusal for want of room holds every kind there at least as large. A smaller one still tries.
 * - A sign of room (`signed`: a sandbox there went, a host connected) begins a round and lets one runner be made,
 *   for the oldest job; refused, its turn passes to a kind that might fit where it didn't. A host that
 *   came may have room for many, so there each runner that runs lets two more be made (`ran`).
 * - With no sign, one runner at a time looks for room, each held kind in its turn: after a minute, then twice as long
 *   each time it finds none, up to five minutes (`probeDelay`). So a sign that was missed costs at most that. A sign goes
 *   before a look, and one used as a look is due puts the look off: the room it told of is one runner's.
 *
 * Rounds are counted, not timed: a runner carries the turn it was made on, so a refusal that is only recorded after a
 * sign came, on whichever gateway, is known to be older than the sign and doesn't undo it.
 */
import type { RunnerPool } from "./runner-records.ts";

/** How long until a runner is made to look for room when nothing says there is any, first and at the longest. */
export const ROOM_PROBE_MS = 60_000;
export const ROOM_PROBE_MAX_MS = 5 * 60_000;
/**
 * How long until a host surely counts the memory a sandbox gave back: it does so in its own report, every 15 seconds. A
 * vCPU given back counts at once.
 */
export const HOST_REPORT_MS = 17_000;
/** The most signs kept at once: beyond them, the first few used say enough. */
const MAX_SIGNS = 50;

/** What a runner is made on: no want of room known, a sign of room, or a look for some; and the round of that. */
export interface Turn {
	readonly as: "free" | "sign" | "probe";
	readonly round: number;
	/** There may be room for many: once it runs, two more may be made. */
	readonly many?: boolean;
}

/** A set of hosts' want of room, in the integration's `backoff` at its `hostsKey`. */
export interface StoredRoom {
	/** The kinds refused, by label: when each last was, and in which round. */
	readonly refused: readonly { readonly kind: string; readonly at: number; readonly round: number }[];
	/** Counts the signs of room. */
	readonly round: number;
	/** The signs of room not used yet, each good for one runner from `from` on. */
	readonly signs: readonly { readonly round: number; readonly from: number; readonly many?: boolean }[];
	/** How many looks for room in a row found none. */
	readonly vain?: number;
	/** Refused as the account runs as many sandboxes as it may, whatever their size and hosts. */
	readonly account?: boolean;
}

/** Since when a sign counts that tells of no new room, only of what may be left of some: the next refusal ends it. */
const ALREADY = 0;

/** Why something waits, and until when; with `room`, for room on a set of hosts. */
export interface StoredWait {
	readonly until: number;
	readonly reason: string;
	readonly room?: StoredRoom;
	/** A kind that fails for a reason of its own: how many times in a row, and when it last did. */
	readonly failures?: number;
	readonly at?: number;
}

/** The hosts a kind may use, as a key: its pool and the labels it requires. */
export const hostsKey = (kind: Pick<RunnerPool, "poolId" | "hostLabels">): string =>
	JSON.stringify([kind.poolId ?? null, Object.entries(kind.hostLabels ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))]);

const UNKNOWN: StoredRoom = { refused: [], round: 0, signs: [] };
const NONE: StoredWait = { until: 0, reason: "", room: UNKNOWN };
const roomOf = (wait: StoredWait): StoredRoom => wait.room ?? UNKNOWN;

/** Whether `kind` asks for at least what `other` does, so room that `other` didn't fit in is none for it. */
export const asLarge = (kind: RunnerPool, other: RunnerPool): boolean =>
	kind.resources.vcpus >= other.resources.vcpus &&
	kind.resources.memoryMb >= other.resources.memoryMb &&
	(kind.resources.diskGb ?? 0) >= (other.resources.diskGb ?? 0);

/** What else decides which of the hosts can take a kind: two that differ here may fit on different ones. */
const needs = (kind: RunnerPool): string =>
	JSON.stringify([kind.template, kind.environments ?? [], (kind.stickyDisks ?? []).map((sticky) => sticky.disk)]);

/** Whether room is known to be wanting for `kind`: it, or a kind no larger, was refused on those hosts. */
export function held(wait: StoredWait | undefined, kind: RunnerPool, kinds: readonly RunnerPool[]): boolean {
	const room = wait?.room;
	return (
		room?.refused.some(({ kind: label }) => {
			const other = kinds.find((candidate) => candidate.label === label);
			return room.account === true || label === kind.label || (other !== undefined && asLarge(kind, other));
		}) === true
	);
}

/** Whether `kind` has had its turn at a round's room: refused in it or since, or one just like it and no larger was. */
export function hadTurn(room: StoredRoom, round: number, kind: RunnerPool, kinds: readonly RunnerPool[]): boolean {
	return room.refused.some((refusal) => {
		if (refusal.round < round) return false;
		const other = kinds.find((candidate) => candidate.label === refusal.kind);
		return (
			room.account === true ||
			refusal.kind === kind.label ||
			(other !== undefined && asLarge(kind, other) && needs(kind) === needs(other))
		);
	});
}

/** `round`, or the one before the first sign whose room doesn't count by `at`: that sign stands, whatever is refused. */
const roundBefore = (room: StoredRoom, round: number, at: number): number =>
	Math.min(round, ...room.signs.filter((sign) => sign.from >= at).map((sign) => sign.round - 1));

/**
 * The turn a runner of a kind may be made on now, the lowest `rank` first and then the oldest job; or when to look again.
 * A look ranks after every sign, which are all at `now` or before.
 */
export function turnOf(
	wait: StoredWait | undefined,
	kind: RunnerPool,
	kinds: readonly RunnerPool[],
	now: number,
): { readonly turn: Turn; readonly rank: number } | { readonly until: number } {
	const room = wait === undefined ? UNKNOWN : roomOf(wait);
	if (wait === undefined || !held(wait, kind, kinds)) return { turn: { as: "free", round: room.round }, rank: 0 };
	const last = room.refused.find((refusal) => refusal.kind === kind.label)?.at ?? 0;
	const signs = room.signs.filter((sign) => !hadTurn(room, sign.round, kind, kinds));
	const sign = signs.find(({ from }) => from <= now);
	if (sign !== undefined) {
		const turn: Turn = { as: "sign", round: sign.round, ...(sign.many === true ? { many: true } : {}) };
		// The oldest job's kind first, unless it was refused lately: then one that may fit goes before it.
		return { turn, rank: now - last < ROOM_PROBE_MS ? last : 0 };
	}
	// A look for room is one runner, so the held kinds take turns at it. Any room it finds, no sign told of.
	if (wait.until <= now) {
		const round = roundBefore(room, room.round, now + 1);
		return { turn: { as: "probe", round, many: true }, rank: now + last };
	}
	return { until: Math.min(wait.until, ...signs.map(({ from }) => from)) };
}

/** How long until the next look for room, after so many in a row that found none. */
const probeDelay = (room: StoredRoom): number =>
	Math.min(ROOM_PROBE_MAX_MS, ROOM_PROBE_MS * 2 ** Math.min(room.vain ?? 0, 8));

/** A runner is being made on `turn`: its sign, if any, is used, and a look that is due put off. */
export function spent(wait: StoredWait | undefined, turn: Turn, now: number): StoredWait | undefined {
	if (wait === undefined || turn.as === "free") return wait;
	const room = roomOf(wait);
	const until = wait.until > now ? wait.until : now + probeDelay(room);
	if (turn.as === "probe") return { ...wait, until };
	const used = room.signs.findIndex((sign) => sign.round === turn.round && sign.from <= now);
	return { ...wait, until, room: { ...room, signs: room.signs.filter((_sign, at) => at !== used) } };
}

/** A runner made on `turn` at `madeAt` was refused for want of room. */
export function refused(
	wait: StoredWait = NONE,
	kind: RunnerPool,
	{ as, round: made }: Turn,
	madeAt: number,
	why: { readonly reason: string; readonly account: boolean },
	now: number,
): StoredWait {
	const { account: _account, ...room } = roomOf(wait);
	// It was refused whatever room the signs before it told of, so that is one sign's worth at most. Those since stand.
	const before = room.signs.filter((sign) => sign.from < madeAt);
	const round = roundBefore(room, Math.max(made, ...before.map((sign) => sign.round)), madeAt);
	const next: StoredRoom = {
		...room,
		refused: [...room.refused.filter((refusal) => refusal.kind !== kind.label), { kind: kind.label, at: now, round }],
		...(why.account ? { account: true } : {}),
	};
	if (as === "probe") {
		return { until: now + probeDelay(room), reason: why.reason, room: { ...next, vain: (room.vain ?? 0) + 1 } };
	}
	// Its turn passes to a kind that may fit where it didn't (`hadTurn`), and one looks again once the hosts have reported.
	return {
		until: now + HOST_REPORT_MS,
		reason: why.reason,
		room: { ...next, signs: [...room.signs.filter((sign) => !before.includes(sign)), { round, from: ALREADY }] },
	};
}

/**
 * A sign of room came: a sandbox went from those hosts, or (`many`) a host came. `counted`: what it gave back counts
 * already, rather than from the host's next report.
 */
export function signed(
	wait: StoredWait = NONE,
	sign: { readonly many: boolean; readonly counted: boolean },
	now: number,
): StoredWait {
	const room = roomOf(wait);
	const round = room.round + 1;
	const add = (added: StoredRoom["signs"][number]): StoredWait => ({
		...wait,
		room: { ...room, round, signs: [...room.signs, added].slice(-MAX_SIGNS) },
	});
	if (sign.many) return add({ round, from: now, many: true });
	// One refused just now says the hosts are full: however many go, the next try is after they have reported again.
	const refusedAt = Math.max(Number.NEGATIVE_INFINITY, ...room.refused.map((refusal) => refusal.at));
	const from = Math.max(sign.counted ? now : now + HOST_REPORT_MS, refusedAt + HOST_REPORT_MS);
	return add({ round, from });
}

/** A runner made on `turn` runs, so there was room for it: where there may be for many, two more may be made. */
export function ran(wait: StoredWait, { as, many }: Turn): StoredWait {
	if (many !== true) return wait;
	const { vain, ...room } = roomOf(wait);
	const round = room.round + 1;
	const more = { round, from: ALREADY, many: true };
	return {
		...wait,
		room: { ...room, ...(as === "probe" ? {} : { vain }), round, signs: [...room.signs, more, more] },
	};
}
