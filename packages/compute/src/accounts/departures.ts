/**
 * A member's departure from an organisation, whether they left, were removed or are being deleted: written down as their
 * membership goes, then carried on, by any gateway, until their keys there are revoked and their private sandboxes
 * stopped. What each of those needs is `departure-outcomes.ts`'s to say.
 */
import { KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import { memberId, type Principal } from "../auth.ts";
import { MAY_RUN_STATES } from "../egress/egress-delivery.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { Stops } from "../stops.ts";
import type { ComputeStore, MemberWritten, StoredDeparture, StoredMember, StoredSandbox } from "../store.ts";
import type { GatewayWork } from "../work.ts";
import {
	endedKeys,
	leaversSandbox,
	movedOn,
	PERSON_LEFT,
	stillOwes,
	stopOwed,
	stopToBegin,
} from "./departure-outcomes.ts";

/**
 * A member's removal is taken up by the sweep this long after a gateway last took it, if it isn't finished: longer than
 * any pass takes, so another gateway's is never cut across.
 */
const DEPARTURE_RETRY_MS = 60_000;
/** How many times a sandbox that keeps changing as its stop is written down is looked at before it is left for later. */
const STOP_ATTEMPTS = 5;

export interface DeparturesOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "patchSandbox">;
	/** Asks the deployment to wake at a time, for the next pass. */
	readonly wake: (at: number) => Promise<void>;
	/** Asks it to wake for the soonest of what is left to carry on. */
	readonly wakeForNext: () => Promise<void>;
	readonly beginStop: Stops["beginStop"];
}

export interface Departures {
	/**
	 * Takes a member out of an organisation, if `should` (given) approves it as it is now, and does what follows
	 * (`finishDeparture`).
	 */
	depart(
		member: StoredMember,
		principal: Principal,
		should?: (current: StoredMember) => boolean,
	): Promise<MemberWritten>;
	finishDeparture(departure: StoredDeparture, principal: Principal | undefined): Promise<void>;
	/** Takes up a member's removal whose gateway stopped before it finished, unless another gateway has. */
	carryOnDeparture(id: string): Promise<void>;
	revokeEndedKeys(accountId: string, userId: string): Promise<void>;
}

export function createDepartures(options: DeparturesOptions): Departures {
	const { store, now, wake, wakeForNext, beginStop } = options;
	const { keepGoing } = options.work;
	const { patchSandbox } = options.records;

	/**
	 * What is to follow is written down as their membership goes, in one write, with a wake for it asked for first. So it
	 * is finished whatever becomes of this gateway, and a removal that isn't made, here or on another gateway, has written
	 * nothing and has nothing to take back.
	 */
	async function depart(
		{ id, accountId, userId }: StoredMember,
		principal: Principal,
		should?: (current: StoredMember) => boolean,
	): Promise<MemberWritten> {
		const startedAt = now();
		const departure: StoredDeparture = { id, accountId, userId, startedAt, dueAt: startedAt + DEPARTURE_RETRY_MS };
		await wake(departure.dueAt);
		const removed = await store.ownerWrites.remove(departure, should);
		if ("kept" in removed) return removed;
		// They are out, and their keys refused, from here: should the rest fail, the sweep carries it on. A wake again
		// then, in case the write took so long that the first has gone.
		await finishDeparture(departure, principal)
			.catch((error: unknown) => {
				loggedAs("a departure", id)(error);
				return wakeForNext();
			})
			.catch(loggedAs("waking for a departure", id));
		return removed;
	}

	async function carryOnDeparture(id: string): Promise<void> {
		const departure = await store.departures.update(id, (current) =>
			current.dueAt > now() ? undefined : { ...current, dueAt: now() + DEPARTURE_RETRY_MS },
		);
		if (departure !== undefined) await finishDeparture(departure, undefined);
	}

	/**
	 * What follows a membership's end (`StoredDeparture`). Every step finds only what is left, so it can be made again, by
	 * two gateways at once too. It touches nothing of a member's, as they may have joined again since. Then it is
	 * forgotten, unless it is a later removal's by now.
	 */
	async function finishDeparture(departure: StoredDeparture, principal: Principal | undefined): Promise<void> {
		// Their keys first: nothing below keeps them working.
		await revokeEndedKeys(departure.accountId, departure.userId);
		await stopPrivateSandboxesOf(departure.accountId, departure.userId, principal);
		await store.departures.deleteIf(departure.id, (current) => current.startedAt === departure.startedAt);
	}

	/**
	 * Revokes a person's keys in an organisation whose membership has ended, never one made under the membership they
	 * have now. The membership is read after the keys: a key listed was made under it or an earlier one, so however long
	 * this takes, and whoever joins again meanwhile, what it revokes had ended.
	 */
	async function revokeEndedKeys(accountId: string, userId: string): Promise<void> {
		const keys = await store.apiKeys.list({ accountId, ownerUserId: userId });
		const member = await store.members.get(memberId(accountId, userId));
		for (const key of endedKeys(keys, member)) {
			await store.apiKeys.update(key.id, (latest) =>
				latest.revokedAt === undefined ? { ...latest, revokedAt: now() } : undefined,
			);
		}
	}

	/**
	 * Stops a person's private sandboxes in an organisation they have left: they stay there, stopped. Those whose machine
	 * may be running are all there are to stop (`MAY_RUN_STATES`). Nothing more is stopped once they are back.
	 */
	async function stopPrivateSandboxesOf(
		accountId: string,
		userId: string,
		principal: Principal | undefined,
	): Promise<void> {
		const theirs = await store.sandboxes.list({ accountId, ownerUserId: userId }, { state: [...MAY_RUN_STATES] });
		const out = async () => (await store.members.get(memberId(accountId, userId))) === undefined;
		let unsettled = false;
		for (const sandbox of theirs) {
			const left = await stopLeavers(sandbox, out, principal);
			if (left === "theirs again") return;
			if (left === "unsettled") unsettled = true;
		}
		// The removal isn't finished: it is kept, and made again.
		if (unsettled) throw new KantelError("unavailable", "Some of their sandboxes are still changing");
	}

	/**
	 * Stops a leaver's sandbox, if it needs it. The stop is written down as owed before it begins (`stopOwed`), so the sweep
	 * carries it out should this gateway stop, or its host be away: only on the sandbox as it was read, and only if they
	 * are `out`, which is asked after that read, so what was read is from before any return of theirs. One that has moved
	 * on is read again, and so is whether they are out.
	 */
	async function stopLeavers(
		sandbox: StoredSandbox,
		out: () => Promise<boolean>,
		principal: Principal | undefined,
	): Promise<"settled" | "unsettled" | "theirs again"> {
		let seen = sandbox;
		for (let attempt = 1; ; attempt++) {
			const needs = leaversSandbox(seen);
			if (needs === "nothing") return "settled";
			if (needs === "a later look") return "unsettled";
			if (!(await out())) return "theirs again";
			let changed = false;
			const due = await patchSandbox(seen.id, (latest) => {
				changed = movedOn(seen, latest);
				return changed ? undefined : stopOwed(latest, now());
			});
			if (!changed) {
				if (due !== undefined && stopToBegin(due)) await beginOwedStop(due, principal);
				return "settled";
			}
			if (attempt === STOP_ATTEMPTS) return "unsettled";
			const latest = await store.sandboxes.get(seen.id);
			if (latest === undefined) return "settled";
			seen = latest;
		}
	}

	/** Begins a stop now rather than at the next sweep, which has it from here if this can't be made or doesn't finish. */
	async function beginOwedStop(due: StoredSandbox, actor: Principal | undefined): Promise<void> {
		const still = (current: StoredSandbox) => stillOwes(due, current);
		const began = await beginStop(due, { reason: PERSON_LEFT, actor, still, handBack: true }).catch(
			loggedAs("a departed person's stop", due.id),
		);
		if (began !== undefined) keepGoing(began.work, "account-delete");
	}

	return { depart, finishDeparture, carryOnDeparture, revokeEndedKeys };
}
