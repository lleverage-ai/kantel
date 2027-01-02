/**
 * A pass's hold on a runner integration, and what is written to its record under it: one gateway at a time runs an
 * integration's pass, by a lease on the record that is renewed before every effect. Also why its kinds wait (`noRoom`,
 * `failed`) and its last error. It needs the integrations' records and the clock; a lease's state is in the `Lease` its
 * pass holds, never here.
 */
import { keepRenewed, leaseLapsed } from "../claims.ts";
import type { ComputeStore } from "../store.ts";
import { randomId } from "../util.ts";
import type { RunnerPool, StoredGithubRunners } from "./runner-records.ts";
import { hostsKey, refused, type StoredWait, type Turn } from "./runner-room.ts";

/** How long a kind that failed for a reason of its own waits before it is tried again: doubling, up to a limit. */
export const FAILED_RETRY_FIRST_MS = 10_000;
export const FAILED_RETRY_MAX_MS = 10 * 60_000;
/** How long a pass's lease on an integration lasts: longer than any pass (GitHub's calls time out at 15 s each). */
export const LEASE_MS = 2 * 60_000;
/** How often a pass renews its lease while it waits on a long step (`beforeCommit`): well within `LEASE_MS`. */
export const LEASE_RENEW_MS = LEASE_MS / 4;

/** A pass's hold on an integration: its token is its own, and is what every effect renews. */
export interface Lease {
	readonly integrationId: string;
	readonly token: string;
	/** The integration record as this pass last read or wrote it, for single-statement `expected` updates. */
	record: StoredGithubRunners;
	/** What the pass leaves on the record as it lets go of it, from what it is by then. */
	leave?: (current: StoredGithubRunners) => StoredGithubRunners;
	/** A sign of room came once the pass had judged whose turn it was: another pass is due now. */
	signed?: boolean;
}

/** Thrown when this gateway no longer holds an integration's lease: its pass stops before its next effect. */
export class LeaseLost extends Error {
	constructor(integrationId: string) {
		super(`Another gateway holds ${integrationId}'s lease`);
		this.name = "LeaseLost";
	}
}

/** `record` with what waits at `key` as `change` makes it; undefined clears it. */
export function withWait(
	record: StoredGithubRunners,
	key: string,
	change: (wait: StoredWait | undefined) => StoredWait | undefined,
): StoredGithubRunners {
	const { [key]: before, ...others } = record.backoff ?? {};
	const after = change(before);
	return after === before ? record : { ...record, backoff: after === undefined ? others : { ...others, [key]: after } };
}

export interface RunnerLeasesOptions {
	readonly store: Pick<ComputeStore, "githubRunners">;
	readonly now: () => number;
	readonly log: (message: string) => void;
	/** This gateway's name in leases. Default a random one per process. */
	readonly gatewayId?: string;
}

export interface RunnerLeases {
	/**
	 * Takes the integration's lease for a new pass (`force`: whoever holds it, for account cleanup); undefined when another
	 * pass holds it.
	 */
	takeLease(
		integrationId: string,
		force?: boolean,
	): Promise<{ readonly lease: Lease; readonly record: StoredGithubRunners } | undefined>;
	release(lease: Lease): Promise<void>;
	/** Renews the lease before an effect, writing `change` with it, or ends its pass with `LeaseLost`. */
	hold(lease: Lease, change?: (current: StoredGithubRunners) => StoredGithubRunners): Promise<StoredGithubRunners>;
	/** Runs a step that may outlast `LEASE_MS`, renewing the lease meanwhile; `LeaseLost` once it is lost. */
	holding<T>(lease: Lease, work: () => Promise<T>): Promise<T>;
	/** Logs an error, and keeps it as the integration's last. */
	noteError(record: StoredGithubRunners, message: string, lease?: Lease): Promise<void>;
	/** A runner was refused for want of room: the kinds that need as much of its hosts wait (`refused`). */
	noRoom(
		lease: Lease,
		kind: RunnerPool,
		made: { readonly turn?: Turn; readonly createdAt: number },
		reason: string,
		placementReason?: string,
	): Promise<void>;
	/** A runner of `key` (`demandKey`) made at `madeAt` failed for a reason of its own: no more are made for it for a while. */
	failed(lease: Lease, key: string, madeAt: number, reason: string): Promise<void>;
}

export function createRunnerLeases(options: RunnerLeasesOptions): RunnerLeases {
	const { store, now, log } = options;
	const gatewayId = options.gatewayId ?? randomId("gw");

	async function noteError(record: StoredGithubRunners, message: string, lease?: Lease): Promise<void> {
		log(`[github-runners] ${record.id}: ${message}`);
		const updated = await store.githubRunners
			.update(
				record.id,
				(current) => ({ ...current, lastError: { at: now(), message: message.slice(0, 1000) } }),
				lease?.record,
			)
			.catch(() => undefined);
		if (lease !== undefined && updated !== undefined) lease.record = updated;
	}

	/** Changes what waits at `key` of the integration's `backoff`, as it is now; `change` answering undefined clears it. */
	async function setWait(
		lease: Lease,
		key: string,
		change: (wait: StoredWait | undefined) => StoredWait | undefined,
	): Promise<void> {
		const updated = await store.githubRunners
			.update(lease.integrationId, (current) => withWait(current, key, change), lease.record)
			.catch(() => undefined);
		if (updated !== undefined) lease.record = updated;
	}

	/** A runner was refused for want of room: the kinds that need as much of its hosts wait (`refused`). */
	const noRoom = (
		lease: Lease,
		kind: RunnerPool,
		made: { readonly turn?: Turn; readonly createdAt: number },
		reason: string,
		placementReason?: string,
	) =>
		setWait(lease, hostsKey(kind), (wait) => {
			const why = { reason, account: placementReason === "account_limit" };
			return refused(wait, kind, made.turn ?? { as: "free", round: 0 }, made.createdAt, why, now());
		});

	/**
	 * A runner of `key` (`demandKey`) made at `madeAt` failed for a reason of its own: no more are made for it until its
	 * wait is over, then one at a time until one takes a job. Runners made together count as one failure.
	 */
	const failed = (lease: Lease, key: string, madeAt: number, reason: string) =>
		setWait(lease, key, (wait) => {
			if (wait?.at !== undefined && madeAt <= wait.at) return wait;
			const failures = (wait?.failures ?? 0) + 1;
			const delay = Math.min(FAILED_RETRY_MAX_MS, FAILED_RETRY_FIRST_MS * 2 ** Math.min(failures - 1, 16));
			return { until: now() + delay, reason, failures, at: now() };
		});

	/**
	 * Renews the lease this pass holds before an effect: only its own token's, still valid. One that lapsed, was taken
	 * over (by another gateway, or by account cleanup on this one) or went with its integration ends the pass with
	 * `LeaseLost`, and a new pass reads the queue again before it does anything. The token is the pass's own, handed to
	 * every step, never looked up, so no other pass's lease can stand in for it. `change` is written with it.
	 */
	async function hold(
		lease: Lease,
		change: (current: StoredGithubRunners) => StoredGithubRunners = (current) => current,
	): Promise<StoredGithubRunners> {
		const t = now();
		const held = await store.githubRunners.update(
			lease.integrationId,
			(current) =>
				current.lease?.owner === lease.token && !leaseLapsed(current.lease, t)
					? { ...change(current), lease: { owner: lease.token, until: t + LEASE_MS } }
					: undefined,
			lease.record,
		);
		if (held === undefined) throw new LeaseLost(lease.integrationId);
		lease.record = held;
		return held;
	}

	/**
	 * Runs `work`, a step that may outlast `LEASE_MS`, renewing this pass's lease every `LEASE_RENEW_MS` while it runs,
	 * then holds the lease once more: so no other gateway takes the lease from a pass still at work, and a pass whose
	 * lease was lost meanwhile (taken over by account cleanup, or gone with its integration) throws `LeaseLost` before
	 * anything it would do next. `work` itself can't be stopped: what it did stands, and nothing follows from it.
	 */
	async function holding<T>(lease: Lease, work: () => Promise<T>): Promise<T> {
		const renewal = keepRenewed(
			() =>
				hold(lease).then(
					() => true,
					(error: unknown) => {
						if (error instanceof LeaseLost) return false;
						throw error;
					},
				),
			LEASE_RENEW_MS,
			{ what: "renewing a runner lease", about: lease.integrationId, now },
		);
		let result: T;
		try {
			result = await renewal.over(work);
		} catch (error) {
			throw renewal.lost() ? new LeaseLost(lease.integrationId) : error;
		}
		if (renewal.lost()) throw new LeaseLost(lease.integrationId);
		await hold(lease);
		return result;
	}

	/**
	 * Takes the integration's lease for a new pass (`force`: whoever holds it, for account cleanup); undefined when another
	 * pass holds it.
	 */
	async function takeLease(
		integrationId: string,
		force = false,
	): Promise<{ readonly lease: Lease; readonly record: StoredGithubRunners } | undefined> {
		const t = now();
		const token = `${gatewayId}:${randomId("pass")}`;
		const record = await store.githubRunners.update(integrationId, (current) =>
			force || leaseLapsed(current.lease, t) ? { ...current, lease: { owner: token, until: t + LEASE_MS } } : undefined,
		);
		return record === undefined ? undefined : { lease: { integrationId, token, record }, record };
	}

	async function release(lease: Lease): Promise<void> {
		const released = await store.githubRunners
			.update(
				lease.integrationId,
				(current) => {
					if (current.lease?.owner !== lease.token) return undefined;
					const { lease: _lease, ...rest } = lease.leave?.(current) ?? current;
					return rest;
				},
				lease.record,
			)
			.catch(() => undefined);
		if (released !== undefined) lease.record = released;
	}

	return { takeLease, release, hold, holding, noteError, noRoom, failed };
}
