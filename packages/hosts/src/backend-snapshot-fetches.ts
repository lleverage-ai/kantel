/**
 * A create from a saved snapshot on a host that hasn't it: which hosts are asked to fetch it, how long they are waited
 * for, and what it fails with when none got it.
 */
import type { SnapshotCopies, SnapshotCopyClaim } from "@kantel/compute";
import { isKantelError, KantelError, placementReasonOf } from "@kantel/contracts";
import { failureReference } from "@kantel/contracts/failure-log";
import { pause } from "./backend-calls.ts";
import { kantelErrorFromHost, unanswered } from "./host-errors.ts";
import { SNAPSHOT_VERSIONS } from "./protocol.ts";
import type { HostsService } from "./service.ts";

/**
 * How long a create waits for its snapshot to be on a host with room, however many it asks: the disk's blocks over the
 * pool's mesh, and the root image it is over first where the host lacks it (a host images release, a template's root
 * filesystem from a peer). Nothing else ends the wait: the create's lease is renewed for as long as its gateway is at
 * it, and a call that waits for the sandbox is held open. The CLI reads a starting sandbox for 10 minutes and then says
 * it may yet run, so this is what settles soon after whether it does.
 */
export const SNAPSHOT_FETCH_TIMEOUT_MS = 15 * 60_000;
/**
 * How long a host's fetch may go without a byte or a block more before another host is asked too: as long as a host
 * waits for a silent holder before it tries the next. It costs the first nothing, as it is still watched.
 */
export const SNAPSHOT_FETCH_STALL_MS = 2 * 60_000;
/** How many hosts a create has fetch its snapshot at most: each keeps the copy it makes. */
const SNAPSHOT_FETCH_HOSTS = 3;
/** How often a create waiting for a snapshot's fetch reads whether a host has reported it. */
const SNAPSHOT_FETCH_POLL_MS = 1_000;

export interface SnapshotFetchesOptions {
	readonly hosts: Pick<HostsService, "diskFetch" | "objectFetch">;
	readonly now: () => number;
	readonly warn: (message: string) => void;
	/** Default `SNAPSHOT_FETCH_TIMEOUT_MS`. */
	readonly timeoutMs?: number;
	/** Default `SNAPSHOT_FETCH_STALL_MS`. */
	readonly stallMs?: number;
}

/** A create that needs its snapshot fetched. */
export interface FetchingCreate<T> {
	readonly snapshotId: string;
	/** The hosts that may fetch it. */
	readonly among: readonly string[];
	/** When the create began. */
	readonly since: number;
	/** Counts the copy a host would keep, before it is asked for it (`SnapshotCopies.claim`). */
	readonly claim?: SnapshotCopies["claim"];
	/** The one of these the create would be placed on now. */
	choose(hostIds: readonly string[]): Promise<string>;
	/** Makes the sandbox on a host that has the snapshot now. */
	make(hostId: string): Promise<T>;
}

export interface SnapshotFetches {
	/**
	 * Has hosts fetch the snapshot's disk from those in the pool that hold it (`disk.fetch`, which a host answers once it
	 * has started, asking `disk.locate` where it is), and makes the sandbox on the first that reports it
	 * (`HostCapacity.holdings`, each heartbeat) with room for it. Its memory follows on its own where the host restores
	 * it; a create before then boots on the disk.
	 *
	 * One host is asked at a time, those asked before it watched meanwhile. Another is once that one has no room for the copy in the account's allowance
	 * (`FetchingCreate.claim`), can't be asked, reports its fetch failed, is revoked, has no room by the
	 * time it has the disk, or hasn't got further for `stallMs`; one that only stalled (or never answered, and may have
	 * started) is watched still, and serves the create if it gets there first. All of it ends `timeoutMs` after the create
	 * began.
	 *
	 * A host still fetching when the create is done with it goes on: its copy is recorded from its reports as any other
	 * of the snapshot's copies, which later creates start on, and is deleted with the snapshot.
	 */
	make<T>(create: FetchingCreate<T>): Promise<T>;
}

/** A host asked for the snapshot, which may be fetching it. */
interface Fetching {
	readonly hostId: string;
	/** When it was asked, by the clock its reports are received on: one received before is of an earlier fetch. */
	readonly askedAt: number;
	/** How far it had got when last seen to have got further, its bytes read and blocks in place, and when that was. */
	got: number;
	movedAt: number;
}

/**
 * Why a host won't serve the create. Whoever reads the sandbox's record may not be one to know of the host, so what they
 * are `told` names none and has no words of a host's: those (`why`) are for the log.
 */
interface Refusal {
	readonly why: string;
	readonly told: string;
	/** What it was refused with by its room or its state, in words of Kantel's own: the code and the reason are as they were. */
	readonly error?: KantelError;
}

/** A host's own words for the log: on one line, and no longer than tells what is wrong. */
const quoted = (said: string): string => JSON.stringify(said.slice(0, 500));

export function createSnapshotFetches(options: SnapshotFetchesOptions): SnapshotFetches {
	const { hosts, now, warn } = options;
	const timeoutMs = options.timeoutMs ?? SNAPSHOT_FETCH_TIMEOUT_MS;
	const stallMs = options.stallMs ?? SNAPSHOT_FETCH_STALL_MS;
	const version = SNAPSHOT_VERSIONS.disk;

	/** Asks a host to fetch the snapshot: why it isn't going to, where it says so. */
	async function ask<T>(
		hostId: string,
		{ snapshotId: objectId, claim }: FetchingCreate<T>,
		until: number,
	): Promise<Fetching | Refusal> {
		let claimed: SnapshotCopyClaim | undefined;
		try {
			claimed = await claim?.(hostId);
		} catch (error) {
			if (!isKantelError(error)) throw error;
			return { why: error.message, told: "what the account has saved leaves no room for it on one", error };
		}
		const limit = { timeoutMs: Math.max(1, Math.min(stallMs, until - now())) };
		try {
			const askedAt = await hosts.diskFetch(hostId, { kind: "snapshot", objectId, version }, limit);
			return { hostId, askedAt, got: 0, movedAt: now() };
		} catch (error) {
			const known = kantelErrorFromHost(error);
			// It may be fetching it: still counted, and watched.
			if (unanswered(known)) return { hostId, askedAt: now(), got: 0, movedAt: Number.NEGATIVE_INFINITY };
			await claimed?.withdraw();
			if (!isKantelError(known)) throw known;
			return { why: quoted(known.message), told: "one couldn't be asked" };
		}
	}

	/** What a host's last report says of its fetch: a failure only where the report came after it was asked. */
	async function look(fetching: Fetching, snapshotId: string): Promise<"held" | "fetching" | Refusal> {
		const { at, held, gone, fetch } = await hosts.objectFetch(fetching.hostId, "snapshot", snapshotId, version);
		if (gone) return { why: "it is revoked", told: "one was revoked" };
		if (held) return "held";
		if (fetch === undefined || at === undefined || at <= fetching.askedAt) return "fetching";
		if (fetch.state === "failed")
			return { why: quoted(fetch.error ?? "it didn't say why"), told: "its fetch failed on one" };
		const got = (fetch.bytes ?? 0) + fetch.inPlace;
		if (got > fetching.got) {
			fetching.got = got;
			fetching.movedAt = now();
		}
		return "fetching";
	}

	/** What the create fails with: what became of the hosts tried, and the last one's refusal where it was for want of room. */
	function failure(passedOver: readonly Refusal[], reference: string): KantelError {
		const last = passedOver.at(-1)?.error;
		if (last !== undefined && passedOver.length === 1) return last;
		const told = [...new Set(passedOver.map((refusal) => refusal.told))].join("; ");
		return new KantelError(
			last?.code ?? "unavailable",
			`No host could fetch the snapshot's disk and take it (${told}; ${reference}): try again, or start it on a host that holds it`,
			last?.details,
		);
	}

	async function make<T>(create: FetchingCreate<T>): Promise<T> {
		const { snapshotId } = create;
		const until = create.since + timeoutMs;
		const asked = new Set<Fetching>();
		const passedOver: Refusal[] = [];
		/** What each was passed over for is logged under it, and the caller told it. */
		const reference = failureReference();
		let left = create.among;
		let asks = SNAPSHOT_FETCH_HOSTS;
		const passOver = (host: string, refusal: Refusal) => {
			passedOver.push(refusal);
			warn(`hosts: ${host} passed over for a create from snapshot ${snapshotId}, ${reference}: ${refusal.why}`);
		};

		const askNext = async () => {
			let hostId: string;
			try {
				hostId = await create.choose(left);
			} catch (error) {
				if (!isKantelError(error)) throw error;
				passOver(left.join(", "), { why: error.message, told: error.message, error });
				left = [];
				return;
			}
			left = left.filter((each) => each !== hostId);
			const answered = await ask(hostId, create, until);
			if ("why" in answered) return passOver(hostId, answered);
			asked.add(answered);
			asks--;
		};

		/** The one being asked now, which the rest are watched beside. It stays, rejected, where that fails the create. */
		let asking: Promise<void> | undefined;
		const startAsking = () => {
			asking = askNext().then(() => {
				asking = undefined;
			});
			asking.catch(() => undefined);
		};

		for (;;) {
			for (const fetching of asked) {
				const { hostId } = fetching;
				const state = await look(fetching, snapshotId);
				if (state === "fetching") continue;
				asked.delete(fetching);
				if (state !== "held") {
					passOver(hostId, state);
					continue;
				}
				try {
					return await create.make(hostId);
				} catch (error) {
					if (!isKantelError(error, "exhausted")) throw error;
					const told = "the one that fetched it can't take the sandbox now";
					const reason = placementReasonOf(error);
					const inOurWords = `The snapshot was fetched, and ${told}`;
					passOver(hostId, {
						why: quoted(error.message),
						told,
						error: new KantelError(error.code, inOurWords, reason === undefined ? undefined : { reason }),
					});
				}
			}
			// By what they have just said: one that got further keeps its turn.
			const moving = [...asked].some((fetching) => now() - fetching.movedAt < stallMs);
			if (asking === undefined && !moving && left.length > 0 && asks > 0 && now() < until) startAsking();
			if (now() >= until) {
				// It was asked with what time was left.
				await asking;
				const minutes = Math.round(timeoutMs / 60_000);
				for (const { hostId } of asked)
					passOver(hostId, {
						why: `it didn't have it within ${minutes} minutes, and may yet`,
						told: `one didn't have it within ${minutes} minutes, and may yet`,
					});
				throw failure(passedOver, reference);
			}
			if (asking !== undefined) await Promise.race([asking, pause(SNAPSHOT_FETCH_POLL_MS, undefined)]);
			else if (asked.size > 0) await pause(SNAPSHOT_FETCH_POLL_MS, undefined);
			else if (left.length === 0 || asks === 0) throw failure(passedOver, reference);
		}
	}

	return { make };
}
