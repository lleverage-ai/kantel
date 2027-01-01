/**
 * The clones that wait for a running sandbox's host to have its new rules (`ProvisionWork.waits`), as its record has
 * them: whoever finds the rules in force, on any gateway, claims them in the store and makes them (`setUpWaiting`).
 * They wait for the run they were given in alone: once the sandbox stops, its next start does them as it does the rest.
 */
import { ANY_TIME, NEVER } from "../due.ts";
import type { ProvisionWork, StoredSandbox } from "../store.ts";

/** How long a repository's clone may take. */
export const CLONE_TIMEOUT_MS = 10 * 60_000;
/**
 * How long a claim on waiting clones lasts unless it is renewed, as it is before each clone: past the longest a clone
 * begun under it goes on for, as that outlives its gateway.
 */
export const CLONE_CLAIM_MS = CLONE_TIMEOUT_MS + 2 * 60_000;
/** How long a gateway has to write a running sandbox's files, from its start or from when it was given them. */
export const FILES_LATE_MS = 2 * 60_000;

type Waiting = Pick<StoredSandbox, "state" | "startedAt" | "pendingProvision">;
type Waits = NonNullable<ProvisionWork["waits"]>;

/** What a piece of set-up waits for, where it does in the run its sandbox is in. */
const waitsOf = ({ state, startedAt }: Waiting, { waits }: ProvisionWork): Waits | undefined =>
	state === "running" && waits !== undefined && waits.startedAt === startedAt ? waits : undefined;

/** Whether a piece of set-up is for whoever finds its sandbox's rules in force, and no other set-up. */
export const isWaiting = (sandbox: Waiting, work: ProvisionWork): boolean => waitsOf(sandbox, work) !== undefined;

/** When a sandbox's waiting clones may be claimed, of those that go with rules up to `revision`; `NEVER` with none. */
export const waitingDue = (sandbox: Waiting, revision = Number.POSITIVE_INFINITY): number =>
	(sandbox.pendingProvision ?? []).reduce((soonest, work) => {
		const waits = waitsOf(sandbox, work);
		if (waits === undefined || waits.revision > revision) return soonest;
		return Math.min(soonest, waits.claim?.until ?? ANY_TIME);
	}, NEVER);

/**
 * When a sandbox's set-up may be any gateway's to take up, the one at it having gone: its clones, of those that go with
 * rules up to `revision`, or its files, which whoever published its run was to write at once. `NEVER` with none of either.
 */
export const takenUpDue = (sandbox: Waiting, revision?: number): number =>
	(sandbox.pendingProvision ?? []).reduce(
		(soonest, { kind, lateAt = 0, leftIn }) =>
			sandbox.state !== "running" || kind === "repos" || leftIn === sandbox.startedAt
				? soonest
				: Math.min(soonest, Math.max(lateAt, (sandbox.startedAt ?? 0) + FILES_LATE_MS)),
		waitingDue(sandbox, revision),
	);

/** The repositories a waiting piece may have cloned by the set-up `by`, which has claimed it. */
export const claimedRepos = (sandbox: Waiting, work: ProvisionWork, by: string): Waits["repos"] | undefined => {
	const waits = waitsOf(sandbox, work);
	return waits?.claim?.by === by ? waits.repos : undefined;
};

/** `pendingProvision` with the waiting clones of rules up to `revision` claimed by `by`, but those another holds. */
export const withClaims = (
	sandbox: Waiting,
	{ by, at, revision }: { readonly by: string; readonly at: number; readonly revision: number },
): Pick<StoredSandbox, "pendingProvision"> => ({
	pendingProvision: sandbox.pendingProvision?.map((work) => {
		const waits = waitsOf(sandbox, work);
		if (waits === undefined || waits.revision > revision) return work;
		if (waits.claim !== undefined && waits.claim.by !== by && waits.claim.until > at) return work;
		return { ...work, waits: { ...waits, claim: { by, until: at + CLONE_CLAIM_MS } } };
	}),
});
