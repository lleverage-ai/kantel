/**
 * The deletion of a person or an organisation, and a member's departure from one: each written down first, then carried
 * on in passes that find only what is left, by any gateway, until nothing is.
 *
 * The order, and why: whoever could act goes first, so nobody does while the rest goes (`personPass`,
 * `organisationPass`); then what an account owns, its hosts after what only they can delete (`clearAccount`); and last
 * the records a later pass finds its way by. A first pass clears everything; a last, once writes already under way have
 * landed, clears what those left and checks that nothing is (`stillOwned`). Here is who makes a pass, when, and what
 * follows one.
 */
import { KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import { NEVER } from "../due.ts";
import type { Collection, StoredDeletion, StoredDeparture, StoredOrganisationDeletion } from "../store.ts";
import { randomSlug } from "../util.ts";
import { type AccountClearingOptions, createAccountClearing, type HoldDeletion } from "./account-clearing.ts";
import {
	DELETION_LEASE_MS,
	deletionsDueAt,
	firstPassDone,
	leaseToRenew,
	passFailed,
	passTaken,
	personGone,
} from "./account-deletion-outcomes.ts";
import { createDepartures, type Departures, type DeparturesOptions } from "./departures.ts";
import {
	createOrganisationDeletion,
	type OrganisationDeletion,
	type OrganisationDeletionOptions,
} from "./organisation-deletion.ts";
import { createPersonDeletion, type PersonDeletionOptions } from "./person-deletion.ts";

export type AccountDeletionOptions = AccountClearingOptions &
	Omit<DeparturesOptions, "wakeForNext"> &
	Omit<PersonDeletionOptions, "clearing" | "departures"> &
	Omit<OrganisationDeletionOptions, "clearing">;

export interface AccountDeletion
	extends Pick<Departures, "depart" | "finishDeparture" | "revokeEndedKeys">,
		Pick<OrganisationDeletion, "holdsItsPeoples"> {
	/** Makes the pass of a person's deletion that is due. */
	carryOnDeletion(userId: string): Promise<void>;
	/** Makes the pass of an organisation's deletion that is due. */
	carryOnOrganisationDeletion(accountId: string, accepted?: () => void): Promise<void>;
	/** Carries on every deletion and departure that is due, and answers when the next is (`NEVER` with none). */
	carryOnDeletions(): Promise<number>;
}

export function createAccountDeletion(options: AccountDeletionOptions): AccountDeletion {
	const { store, now, wake } = options;
	const clearing = createAccountClearing(options);
	const departures = createDepartures({ ...options, wakeForNext });
	const { personPass } = createPersonDeletion({ ...options, clearing, departures });
	const { holdsItsPeoples, organisationPass } = createOrganisationDeletion({ ...options, clearing });

	/** Every deletion and departure still to be carried on. */
	async function running() {
		const [people, organisations, leavers] = await Promise.all([
			store.deletions.list({ stage: "running" }),
			store.organisationDeletions.list(),
			store.departures.list(),
		]);
		return { people, organisations, leavers, nextAt: deletionsDueAt([...people, ...organisations], leavers) };
	}

	/** Carries on every deletion, and every member's removal, whose pass is due: all at once, each on one gateway. */
	async function carryOnDeletions(): Promise<number> {
		const at = now();
		const { people, organisations, leavers, nextAt } = await running();
		const due = (
			records: readonly Pick<StoredDeparture, "id" | "dueAt">[],
			carryOnOne: (id: string) => Promise<void>,
		) =>
			records
				.filter((record) => record.dueAt <= at)
				.map((record) => carryOnOne(record.id).catch(loggedAs("a deletion", record.id)));
		const work = [
			...due(people, carryOnDeletion),
			...due(organisations, carryOnOrganisationDeletion),
			...due(leavers, departures.carryOnDeparture),
		];
		if (work.length === 0) return nextAt;
		await Promise.all(work);
		return (await running()).nextAt;
	}

	/** Asks the deployment to wake for the soonest next deletion pass. */
	async function wakeForNext(): Promise<void> {
		const { nextAt } = await running();
		if (nextAt !== NEVER) await wake(nextAt);
	}

	const carryOnDeletion = (userId: string): Promise<void> =>
		carryOn(store.deletions, userId, personPass, async (mine) => {
			await store.deletions.update(userId, (current) => (mine(current) ? personGone(current, now()) : undefined));
		});

	const carryOnOrganisationDeletion = (accountId: string, accepted?: () => void): Promise<void> =>
		carryOn(
			store.organisationDeletions,
			accountId,
			(job, hold) => organisationPass(job, hold, accepted),
			async (mine) => {
				await store.organisationDeletions.deleteIf(accountId, mine);
			},
		);

	/**
	 * Makes a deletion's pass, if one is due and no other gateway has it: its first, which clears everything, then, once
	 * writes already under way have landed, its last, after which `finish` ends it. One that fails is made again later.
	 */
	async function carryOn<T extends StoredDeletion | StoredOrganisationDeletion>(
		jobs: Collection<T>,
		id: string,
		pass: (job: T, hold: HoldDeletion) => Promise<void>,
		finish: (mine: (current: T) => boolean) => Promise<void>,
	): Promise<void> {
		const token = randomSlug(12);
		const job = await jobs.update(id, (current) => passTaken(current, token, now()));
		if (job === undefined) return;
		const mine = (current: T) => current.lease?.token === token;
		// A wake for when this lease runs out, before any work: should this pass die, the next takes over then.
		let until = job.lease?.until ?? now() + DELETION_LEASE_MS;
		await wake(until);
		// A long pass keeps its lease; one that has lost it stops at its next step, for the gateway that took it over.
		const hold: HoldDeletion = async () => {
			if (!leaseToRenew(until, now())) return;
			const next = now() + DELETION_LEASE_MS;
			const held = await jobs.update(id, (current) =>
				mine(current) ? { ...current, lease: { token, until: next } } : undefined,
			);
			if (held === undefined) throw new KantelError("unavailable", "Another gateway has taken the deletion over");
			until = next;
			await wake(until);
		};
		try {
			await pass(job, hold);
		} catch (error) {
			await jobs.update(id, (current) =>
				mine(current) ? passFailed(current, job.attempts + 1, error, now()) : undefined,
			);
			await wakeForNext();
			throw error;
		}
		if (job.clearedAt !== undefined) return finish(mine);
		await jobs.update(id, (current) => (mine(current) ? firstPassDone(current, now()) : undefined));
		await wakeForNext();
	}

	return {
		carryOnDeletion,
		carryOnOrganisationDeletion,
		holdsItsPeoples,
		depart: departures.depart,
		finishDeparture: departures.finishDeparture,
		revokeEndedKeys: departures.revokeEndedKeys,
		carryOnDeletions,
	};
}
