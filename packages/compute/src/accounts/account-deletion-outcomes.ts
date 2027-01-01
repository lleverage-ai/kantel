/**
 * How a deletion of a person or an organisation goes from pass to pass, and what it keeps of them. Nothing here reads or
 * writes: the rules are in one place for `account-deletion.ts` and the modules beside it to carry out, and for
 * `test/account-deletion-outcomes.test.ts` to go through one by one.
 */
import { personalAccountIdOf } from "../auth.ts";
import { leaseLapsed } from "../claims.ts";
import { NEVER } from "../due.ts";
import type { DeletionJob, StoredAccount, StoredDeletion, StoredDeparture, StoredUser } from "../store.ts";
import { messageOf } from "../util.ts";

/**
 * An account deletion's last pass comes this long after its first: long enough for any write already under way when
 * the account closed (a request in flight, a host registering) to have landed, so that pass clears it.
 */
const DELETION_LAST_PASS_MS = 10 * 60_000;
/**
 * How long a deletion waits for its account's hosts to finish removing its data before revoking them all
 * the same: long enough for a host that is away for a while to come back, not so long a host gone for good holds the
 * deletion up for ever.
 */
const DELETION_HOST_WAIT_MS = 24 * 60 * 60_000;
/** How long one gateway carries on a deletion before another may (should it have died). */
export const DELETION_LEASE_MS = 5 * 60_000;
/** A failed pass is tried again after this, doubling to at most `DELETION_RETRY_MAX_MS`. */
const DELETION_RETRY_MS = 30_000;
const DELETION_RETRY_MAX_MS = 15 * 60_000;

/** Either kind of deletion, as its passes carry it on. */
type Job = DeletionJob & { readonly stage: StoredDeletion["stage"] };

/**
 * A deletion as the gateway with `token` takes its pass. Undefined where there is none to take: it is done, its pass
 * isn't due, or another gateway is making it. Asked of it as it is stored now, so a caller holding an older copy can't
 * bring its last pass forward, nor take one another gateway is carrying on.
 */
export const passTaken = <T extends Job>(current: T, token: string, at: number): T | undefined =>
	current.stage !== "running" || current.dueAt > at || !leaseLapsed(current.lease, at)
		? undefined
		: { ...current, lease: { token, until: at + DELETION_LEASE_MS } };

/** Whether a pass whose lease runs until `until` is to renew it: once half of it has gone. */
export const leaseToRenew = (until: number, at: number): boolean => until - at <= DELETION_LEASE_MS / 2;

const released = <T extends Job>({ lease: _lease, ...current }: T) => current as T;

/** A deletion whose pass, the `attempts`th in a row, failed with `error`: due again, later each time. */
export const passFailed = <T extends Job>(current: T, attempts: number, error: unknown, at: number): T => ({
	...released(current),
	attempts,
	lastError: messageOf(error),
	dueAt: at + Math.min(DELETION_RETRY_MS * 2 ** (attempts - 1), DELETION_RETRY_MAX_MS),
});

/** A deletion whose first pass has cleared everything: its last is due once writes already under way have landed. */
export function firstPassDone<T extends Job>(current: T, at: number): T {
	const { lastError: _error, ...rest } = released(current);
	return { ...rest, clearedAt: at, dueAt: at + DELETION_LAST_PASS_MS, attempts: 0 } as T;
}

/** What is kept of a person's deletion for good: their user ID alone, so it is never let in or made afresh again. */
export const personGone = ({ id, personalAccountId, startedAt }: StoredDeletion, at: number): StoredDeletion => ({
	id,
	stage: "done",
	personalAccountId,
	name: "",
	startedAt,
	clearedAt: at,
	dueAt: Number.MAX_SAFE_INTEGER,
	attempts: 0,
});

/**
 * The soonest the next pass of a running deletion, or of a member's removal, can be taken, or `NEVER` with none: its due
 * time, or, while a pass holds it, when that pass's lease runs out (should it die, the next takes over then).
 */
export const deletionsDueAt = (
	deletions: readonly Pick<DeletionJob, "dueAt" | "lease">[],
	departures: readonly Pick<StoredDeparture, "dueAt">[],
): number =>
	Math.min(
		NEVER,
		...deletions.map(({ dueAt, lease }) => Math.max(dueAt, lease?.until ?? 0)),
		...departures.map(({ dueAt }) => dueAt),
	);

/** Whether a deletion begun at `startedAt` still waits for its account's own hosts to remove what they have of it. */
export const waitsForHosts = (startedAt: number, at: number): boolean => at - startedAt < DELETION_HOST_WAIT_MS;

/** A person's record once they are retired: nothing of theirs but their ID. `current` is none where theirs is missing. */
export const retiredUser = (job: StoredDeletion, current: StoredUser | undefined, at: number): StoredUser => ({
	id: job.id,
	name: "",
	superAdmin: false,
	personalAccountId: current?.personalAccountId ?? job.personalAccountId,
	createdAt: current?.createdAt ?? job.startedAt,
	retiredAt: at,
});

/**
 * Every personal account of someone being deleted: the one the deletion began with, the one a sign-in racing it would
 * make (`personalAccountIdOf`, written before the deletion was recorded, as one written after undid itself), and any
 * other their memberships name, one that has gone included: its memberships go just after it, in a pass that may fail.
 */
export function personalAccountsOf(
	job: Pick<StoredDeletion, "id" | "personalAccountId">,
	named: readonly { readonly accountId: string; readonly account: Pick<StoredAccount, "kind"> | undefined }[],
): ReadonlySet<string> {
	const personal = new Set([job.personalAccountId, personalAccountIdOf(job.id)]);
	for (const { accountId, account } of named) {
		if (account === undefined || account.kind === "personal") personal.add(accountId);
	}
	return personal;
}
