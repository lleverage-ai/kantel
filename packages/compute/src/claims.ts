/**
 * Claims: how one gateway at a time holds work that its record's other gateways can see, and how another takes it over
 * once the first has gone. What is written is the record's own field, which gateways of other releases read too; what a
 * claim does with it is here.
 *
 * - A sandbox's lifecycle work (`createSandboxClaims`) is claimed by the write that begins it, which says when its
 *   gateway was last at it. It is said again while the work goes on, and one gone quiet may be taken over.
 * - A lease names its holder's token and when it runs out (evacuations, deletions, runners' passes). Each is taken with
 *   conditions of its own, in the module that owns the record; when it has lapsed (`leaseLapsed`) is the same for all.
 *
 * Either is renewed by `keepRenewed`, the one timer.
 */
import { loggedAs } from "@kantel/contracts/failure-log";
import { STOP_LEASE_MS, UPGRADE_STALE_MS } from "./due.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { StoredSandbox } from "./store.ts";

/** How often a gateway at a sandbox's lifecycle work says it is: well within the time after which that is stale. */
export const UPGRADE_HEARTBEAT_MS = 20_000;
/**
 * Consecutive renewal failures before logging once: a claim outlasts a single blip, but several in a row put it near
 * takeover.
 */
export const RENEWAL_LOG_AFTER_FAILURES = 2;

/** A claim renewed while its holder works. */
export interface Renewal {
	/** Whether a renewal has found the claim no longer the holder's (taken over, or its work ended by another call). */
	lost(): boolean;
	/** How many consecutive renewal attempts have failed since the last successful renewal. */
	consecutiveFailures(): number;
	/** When the claim was last renewed (`undefined` before the first successful renewal). */
	lastRenewedAt(): number | undefined;
	/** Stops renewing it. */
	end(): void;
	/** Does `work`, renewing the claim until it ends, however it ends. */
	over<T>(work: () => Promise<T>): Promise<T>;
}

/** Optional observability and clock settings for `keepRenewed`. */
export interface KeepRenewedOptions {
	/** Short description of the claim being renewed, used in the failure log. */
	readonly what?: string;
	/** Record ID being renewed, used in the failure log (must be a Kantel ID, never user input). */
	readonly about?: string;
	/** Clock used to stamp `lastRenewedAt` (default `Date.now`). */
	readonly now?: () => number;
	/** Called once per failure streak when consecutive failures reach `RENEWAL_LOG_AFTER_FAILURES`. */
	readonly onFailure?: (error: unknown) => void;
}

/**
 * Renews a claim every `everyMs` from now with `renew`, which answers whether it is still its holder's. At most one
 * renewal runs at a time, so a stalled store never piles up overlapping updates. A single failure is retried on the
 * next turn; `RENEWAL_LOG_AFTER_FAILURES` consecutive failures are logged once until a renewal succeeds again. One
 * answered `false` is the last.
 */
export function keepRenewed(renew: () => Promise<boolean>, everyMs: number, options?: KeepRenewedOptions): Renewal {
	let lost = false;
	let ended = false;
	let renewing = false;
	let failures = 0;
	let logged = false;
	let renewedAt: number | undefined;
	const now = options?.now ?? Date.now;
	const onFailure = options?.onFailure ?? loggedAs(options?.what ?? "renewing a claim", options?.about);
	const end = () => {
		ended = true;
		clearInterval(timer);
	};
	const timer = setInterval(() => {
		if (ended || renewing) return;
		renewing = true;
		let attempt: Promise<boolean>;
		try {
			attempt = renew();
		} catch (error) {
			attempt = Promise.reject(error);
		}
		attempt.then(
			(mine) => {
				renewing = false;
				if (mine) {
					failures = 0;
					logged = false;
					renewedAt = now();
					return;
				}
				lost = true;
				end();
			},
			(error: unknown) => {
				renewing = false;
				failures += 1;
				if (!ended && !logged && failures >= RENEWAL_LOG_AFTER_FAILURES) {
					logged = true;
					onFailure(error);
				}
			},
		);
	}, everyMs);
	(timer as { unref?: () => void }).unref?.();
	return {
		lost: () => lost,
		consecutiveFailures: () => failures,
		lastRenewedAt: () => renewedAt,
		end,
		async over(work) {
			try {
				return await work();
			} finally {
				end();
			}
		},
	};
}

/** Whether a lease is anyone's to take at `at`: none is held, or its holder has let it run out. */
export const leaseLapsed = (lease: { readonly until: number } | undefined, at: number): boolean =>
	lease === undefined || lease.until <= at;

/** How a kind of lifecycle work is claimed on a sandbox's record. */
interface ClaimKind {
	/** When the gateway at it last said so. Undefined: none is under way. */
	readonly saidAt: (sandbox: StoredSandbox) => number | undefined;
	/** The record with that said at `at`. Undefined: none is under way. */
	readonly say: (sandbox: StoredSandbox, at: number) => StoredSandbox | undefined;
	/** Whether the work under way on `current` is the work `began` has. */
	readonly same: (began: StoredSandbox, current: StoredSandbox) => boolean;
	/** How long after it was last said its gateway is taken to be gone. */
	readonly staleMs: number;
}

const sameRun = (state: StoredSandbox["state"]) => (began: StoredSandbox, current: StoredSandbox) =>
	current.state === state && (current.lifecycle ?? 0) === (began.lifecycle ?? 0);

const KINDS = {
	/** An ordinary boot: a start, resume, recovery or restart. */
	booting: {
		saidAt: ({ booting }) => booting?.heartbeatAt,
		say: (sandbox, at) =>
			sandbox.booting === undefined ? undefined : { ...sandbox, booting: { ...sandbox.booting, heartbeatAt: at } },
		same: sameRun("starting"),
		staleMs: UPGRADE_STALE_MS,
	},
	/** The making again of a lost sandbox on another host. */
	recreating: {
		saidAt: ({ recreating }) => recreating?.heartbeatAt,
		say: (sandbox, at) =>
			sandbox.recreating === undefined
				? undefined
				: { ...sandbox, recreating: { ...sandbox.recreating, heartbeatAt: at } },
		same: (began, current) =>
			sameRun("starting")(began, current) && current.recreating?.eventId === began.recreating?.eventId,
		staleMs: UPGRADE_STALE_MS,
	},
	/** A move to another host, whose sandbox changes state as it goes: known by its operation alone. */
	moving: {
		saidAt: ({ moving }) => moving?.heartbeatAt,
		say: (sandbox, at) =>
			sandbox.moving === undefined ? undefined : { ...sandbox, moving: { ...sandbox.moving, heartbeatAt: at } },
		same: (began, current) => current.moving?.operationId === began.moving?.operationId,
		staleMs: UPGRADE_STALE_MS,
	},
	/** An isolate's upgrade to a microVM. */
	upgrading: {
		saidAt: ({ upgrading }) => upgrading?.heartbeatAt,
		say: (sandbox, at) =>
			sandbox.upgrading === undefined
				? undefined
				: { ...sandbox, upgrading: { ...sandbox.upgrading, heartbeatAt: at } },
		same: (began, current) => current.upgrading?.operationId === began.upgrading?.operationId,
		staleMs: UPGRADE_STALE_MS,
	},
	/** A stop or a pause. The sweep takes one gone quiet over by handing the sandbox back as running, to be stopped. */
	stopping: {
		saidAt: ({ stopClaimedAt }) => stopClaimedAt,
		say: (sandbox, at) => ({ ...sandbox, stopClaimedAt: at }),
		same: sameRun("stopping"),
		staleMs: STOP_LEASE_MS,
	},
	/** A delete. One owed with no claim is from a gateway from before they were kept: anyone's. */
	deleting: {
		saidAt: ({ deleteOwed }) => (deleteOwed === undefined ? undefined : (deleteOwed.claimedAt ?? 0)),
		say: (sandbox, at) =>
			sandbox.deleteOwed === undefined
				? undefined
				: { ...sandbox, deleteOwed: { ...sandbox.deleteOwed, claimedAt: at } },
		same: sameRun("deleting"),
		staleMs: STOP_LEASE_MS,
	},
} satisfies { readonly [kind: string]: ClaimKind };

export type SandboxWork = keyof typeof KINDS;

/** A gateway's claim on a sandbox's lifecycle work, renewed until it is ended. */
export interface SandboxClaim extends Renewal {
	/** Whether the work is this claim's still, on a record as read or as it is being written. */
	mine(current: StoredSandbox): boolean;
}

/** A claim taken over from a gateway gone quiet: its own only while what is said on the record is what it said. */
export interface TakenClaim extends SandboxClaim {
	/** The sandbox as it was taken over. */
	readonly sandbox: StoredSandbox;
	/** Ends it unfinished: gone quiet as it was found, for the next sweep on any gateway. */
	letGo(): Promise<void>;
}

export interface SandboxClaims {
	/** When the gateway at a sandbox's work, as just read, last said it was at it. Undefined where no such work is under way. */
	saidAt(work: SandboxWork, sandbox: StoredSandbox): number | undefined;
	/** Whether the gateway at a sandbox's work, as just read, has gone quiet. Never where no such work is under way. */
	stale(work: SandboxWork, sandbox: StoredSandbox): boolean;
	/** Keeps the claim on the work that `began`, the record as the write that began it left it, has under way. */
	keep(work: SandboxWork, began: StoredSandbox): SandboxClaim;
	/**
	 * Takes over work gone quiet, as `read` has it, while `still` holds. Undefined: it isn't stale, or its gateway, or
	 * another taking it over, has said it is at it since. The gateway it was taken from may yet come back to it, and says
	 * so: the claim is that gateway's again from then.
	 */
	takeOver(
		work: SandboxWork,
		read: StoredSandbox,
		still?: (current: StoredSandbox) => boolean,
	): Promise<TakenClaim | undefined>;
}

export function createSandboxClaims(options: {
	readonly now: () => number;
	readonly records: Pick<SandboxRecords, "patchSandbox">;
}): SandboxClaims {
	const { now } = options;
	const { patchSandbox } = options.records;

	const stale: SandboxClaims["stale"] = (work, sandbox) => {
		const { saidAt, staleMs }: ClaimKind = KINDS[work];
		const at = saidAt(sandbox);
		return at !== undefined && at + staleMs <= now();
	};

	/** Says at `at` that this gateway is at it, while it is `mine`: never earlier than what is said, by a slower clock. */
	const renew = async (
		{ saidAt, say }: ClaimKind,
		sandboxId: string,
		mine: SandboxClaim["mine"],
		at: number,
	): Promise<boolean> => {
		const written = await patchSandbox(sandboxId, (latest) =>
			mine(latest) ? say(latest, Math.max(at, saidAt(latest) ?? 0)) : undefined,
		);
		return written !== undefined;
	};

	return {
		saidAt: (work, sandbox) => KINDS[work].saidAt(sandbox),
		stale,

		keep(work, began) {
			const kind: ClaimKind = KINDS[work];
			const mine = (current: StoredSandbox) => kind.same(began, current);
			return {
				...keepRenewed(() => renew(kind, began.id, mine, now()), UPGRADE_HEARTBEAT_MS, {
					what: "renewing a sandbox claim",
					about: began.id,
					now,
				}),
				mine,
			};
		},

		async takeOver(work, read, still = () => true) {
			const kind: ClaimKind = KINDS[work];
			const quietAt = kind.saidAt(read);
			if (quietAt === undefined || !stale(work, read)) return undefined;
			const under = (current: StoredSandbox) => kind.same(read, current) && still(current);
			const takenAt = now();
			const sandbox = await patchSandbox(read.id, (latest) =>
				under(latest) && kind.saidAt(latest) === quietAt ? kind.say(latest, takenAt) : undefined,
			);
			if (sandbox === undefined) return undefined;
			// What this claim has said, or may have: a renewal counts as it is sent, since one whose answer is late, or
			// lost, may have landed.
			const said = new Set([takenAt]);
			const mine = (current: StoredSandbox) => under(current) && said.has(kind.saidAt(current) ?? Number.NaN);
			const renewal = keepRenewed(
				async () => {
					const at = now();
					said.add(at);
					const renewed = await renew(kind, read.id, mine, at);
					if (!renewed) said.clear();
					return renewed;
				},
				UPGRADE_HEARTBEAT_MS,
				{ what: "renewing a sandbox claim", about: read.id, now },
			);
			return {
				...renewal,
				sandbox,
				mine,
				async letGo() {
					renewal.end();
					await patchSandbox(read.id, (latest) => (mine(latest) ? kind.say(latest, quietAt) : undefined)).catch(
						() => undefined,
					);
				},
			};
		},
	};
}
