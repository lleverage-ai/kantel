/**
 * What a sandbox's record says of its environment set-up still to do (`pendingProvision`): what each piece is, whose it
 * is and until when, and what is left of it after a set-up's pass. Rules alone: `environment-setup.ts` carries them out.
 *
 * One rule says how long a piece belongs to the gateway at it: until the lease it wrote as it took the piece
 * (`lateAt` on files, `waits.claim` on repositories), which it moves on before each step that may outlast it. Past that
 * the gateway is taken to have gone, and any other takes the piece up. A start's repositories are its caller's to have
 * cloned, so they are left as the clones that wait for a running sandbox's rules are, with what was authorised
 * (`waits.repos`), as the set-up takes them. All of this is for the run it was written in alone: once the sandbox stops,
 * its next start does whatever is left.
 */
import { ANY_TIME, NEVER } from "../due.ts";
import type { FilesWork, PathsWork, ProvisionWork, ReposWork, StoredEnvironment, StoredSandbox } from "../store.ts";
import { randomId } from "../util.ts";
import type { EnvironmentResolution, Winner } from "./environment-resolution.ts";

/** How long a repository's clone may take. */
export const CLONE_TIMEOUT_MS = 10 * 60_000;
/** How long a gateway has to begin a piece, from its sandbox's start or from when it was given it, and to write a file. */
export const SET_UP_LEASE_MS = 2 * 60_000;
/** A clone's lease: past the longest the clone goes on for, as that outlives its gateway. */
export const CLONE_LEASE_MS = CLONE_TIMEOUT_MS + SET_UP_LEASE_MS;

/** What a step of a set-up needs left of its lease to begin, and the lease it is given where it has less. */
export const STEPS = {
	file: { needs: SET_UP_LEASE_MS / 2, lease: SET_UP_LEASE_MS },
	clone: { needs: CLONE_TIMEOUT_MS, lease: CLONE_LEASE_MS },
} as const;

type Pending = Pick<StoredSandbox, "pendingProvision">;
type Run = Pick<StoredSandbox, "state" | "startedAt" | "pendingProvision">;
type Waits = NonNullable<ReposWork["waits"]>;
/** An environment whose repositories a set-up may clone, as the call that asked for it read them. */
export type AuthorisedRepos = Pick<StoredEnvironment, "id" | "repos">;

/** The set-up an environment a sandbox has just been given needs: its files, and its repositories. */
export const workFor = ({ id, files, repos }: StoredEnvironment): ProvisionWork[] => [
	...(files.length > 0 ? [{ id: randomId("pw", 8), kind: "files" as const, environmentId: id }] : []),
	...(repos.length > 0 ? [{ id: randomId("pw", 8), kind: "repos" as const, environmentId: id }] : []),
];

/** `pendingProvision` without an environment's own set-up (its files and repositories). */
export const pendingWithout = (sandbox: Pending, environmentId: string): Pending =>
	pendingOf((sandbox.pendingProvision ?? []).filter((work) => work.environmentId !== environmentId));

const pendingOf = (work: readonly ProvisionWork[]): Pending => ({
	pendingProvision: work.length === 0 ? undefined : work,
});

/** What repositories wait for, or who is at them, where that is of the run their sandbox is in. */
const waitsOf = ({ state, startedAt }: Run, { waits }: ReposWork): Waits | undefined =>
	state === "running" && waits !== undefined && waits.startedAt === startedAt ? waits : undefined;

/** When the lease that comes with a sandbox's start, before any gateway has written one, runs out. */
const begunBy = ({ startedAt = 0 }: Run): number => startedAt + SET_UP_LEASE_MS;

/**
 * Whether a running sandbox's piece waits for its next start, as nobody does it before: a set-up failed at it for now or
 * wasn't allowed it, or the gateway that started the sandbox went before it could write which repositories it was.
 */
export const leftForNextStart = (sandbox: Run, work: ProvisionWork, at: number): boolean => {
	if (sandbox.state !== "running") return false;
	if (work.leftIn !== undefined && work.leftIn === sandbox.startedAt) return true;
	return work.kind === "repos" && waitsOf(sandbox, work) === undefined && at >= begunBy(sandbox);
};

/** When a sandbox's waiting clones may be claimed, of those that go with rules up to `revision`; `NEVER` with none. */
export const waitingDue = (sandbox: Run, revision = Number.POSITIVE_INFINITY): number =>
	(sandbox.pendingProvision ?? []).reduce((soonest, work) => {
		const waits = work.kind === "repos" ? waitsOf(sandbox, work) : undefined;
		if (waits === undefined || waits.revision > revision) return soonest;
		return Math.min(soonest, waits.claim?.until ?? ANY_TIME);
	}, NEVER);

/**
 * When a sandbox's set-up may be any gateway's to take up, the one at it having gone: its clones, of those that go with
 * rules up to `revision`, or its files. `NEVER` with none of either.
 */
export const takenUpDue = (sandbox: Run, revision?: number): number =>
	(sandbox.pendingProvision ?? []).reduce(
		(soonest, work) =>
			sandbox.state !== "running" || !isFiles(work) || work.leftIn === sandbox.startedAt
				? soonest
				: Math.min(soonest, Math.max(work.lateAt ?? 0, begunBy(sandbox))),
		waitingDue(sandbox, revision),
	);

/** Whether a piece is of files to write. One of a kind from a later version is neither that nor repositories. */
export const isFiles = (work: ProvisionWork): work is FilesWork | PathsWork =>
	work.kind === "files" || work.kind === "paths";

/** The repositories a piece may have cloned by the set-up `by`, which has claimed it. */
export const claimedRepos = (sandbox: Run, work: ReposWork, by: string): Waits["repos"] | undefined => {
	const waits = waitsOf(sandbox, work);
	return waits?.claim?.by === by ? waits.repos : undefined;
};

/** `pendingProvision` with the waiting clones of rules up to `revision` claimed by `by`, but those another holds. */
export const withClaims = (
	sandbox: Run,
	{ by, at, revision }: { readonly by: string; readonly at: number; readonly revision: number },
): Pending => ({
	pendingProvision: sandbox.pendingProvision?.map((work) => {
		const waits = work.kind === "repos" ? waitsOf(sandbox, work) : undefined;
		if (work.kind !== "repos" || waits === undefined || waits.revision > revision) return work;
		if (waits.claim !== undefined && waits.claim.by !== by && waits.claim.until > at) return work;
		return { ...work, waits: { ...waits, claim: { by, until: at + CLONE_LEASE_MS } } };
	}),
});

/** `pendingProvision` with a start's repositories claimed by `by`, of the environments its caller `authorised`. */
export const withAuthorised = (
	sandbox: Run & Pick<StoredSandbox, "egressApplied">,
	authorised: readonly AuthorisedRepos[],
	{ by, at }: { readonly by: string; readonly at: number },
): Pending => ({
	pendingProvision: sandbox.pendingProvision?.map((work) => {
		if (work.kind !== "repos" || waitsOf(sandbox, work) !== undefined) return work;
		const repos = authorised.find(({ id }) => id === work.environmentId)?.repos;
		if (repos === undefined) return work;
		const claim = { by, until: at + CLONE_LEASE_MS };
		// Its host has the rules it booted with: whoever takes these up needn't wait for any.
		const waits = { revision: sandbox.egressApplied ?? 0, startedAt: sandbox.startedAt, repos, claim };
		return { ...work, waits, leftIn: undefined };
	}),
});

/** One set-up's pass over a sandbox's pending pieces: what its files are ordered by, its claim, and the run it is in. */
export interface Pass {
	readonly fence: number;
	readonly by: string;
	readonly startedAt?: number;
}

/**
 * What became of a piece in a pass: `done`; left `unwritten`, files all but these of whose paths were written; or left
 * whole, its repositories not all cloned, or not this pass's to clone.
 */
export type Outcome = "done" | "left" | { readonly unwritten: readonly string[] };

/** Whether a piece a pass took is still its own to go on with: files until a newer set-up begins, clones by their claim. */
export const isStillAt = (
	sandbox: Run & Pick<StoredSandbox, "provisionFence">,
	id: string,
	{ fence, by }: Pass,
): boolean =>
	sandbox.pendingProvision?.some(
		(work) =>
			work.id === id &&
			(work.kind === "repos"
				? claimedRepos(sandbox, work, by) !== undefined
				: isFiles(work) && sandbox.provisionFence === fence),
	) === true;

/**
 * What is left of a sandbox's set-up after a pass got as far as `outcomes`, by each piece's ID. What is done comes off.
 * What failed for now is the next start's, and no gateway's before, but for what a newer set-up, or another's claim, is at
 * by now. What the pass hasn't come to stays, leased until `until` where it goes on.
 */
export const afterPass = (
	sandbox: Run & Pick<StoredSandbox, "provisionFence">,
	pass: Pass,
	outcomes: ReadonlyMap<string, Outcome>,
	until?: number,
): Pending =>
	pendingOf(
		(sandbox.pendingProvision ?? []).flatMap((work): ProvisionWork[] => {
			const outcome = outcomes.get(work.id);
			if (outcome === "done") return [];
			if (outcome === undefined) {
				return [until !== undefined && isStillAt(sandbox, work.id, pass) ? leased(work, until) : work];
			}
			const leftIn = pass.startedAt;
			if (work.kind === "repos") {
				const waits = waitsOf(sandbox, work);
				return [waits === undefined || waits.claim?.by === pass.by ? { ...work, waits: undefined, leftIn } : work];
			}
			if (sandbox.provisionFence !== pass.fence) return [work];
			if (outcome === "left") return [{ ...work, leftIn }];
			// The next start writes over none of those that were written.
			return [{ ...work, kind: "paths", paths: outcome.unwritten, leftIn }];
		}),
	);

const leased = (work: ProvisionWork, until: number): ProvisionWork => {
	if (work.kind !== "repos") return { ...work, lateAt: until };
	const { waits } = work;
	return waits?.claim === undefined ? work : { ...work, waits: { ...waits, claim: { ...waits.claim, until } } };
};

/**
 * The files each piece of `work` writes, by its ID: an environment's at the paths it wins, or whatever wins the paths a
 * move changed. Each path is the last piece's to name it, so a pass writes it once, and a host that has that piece's write
 * of it already (`BackendFiles`' `piece`) is asked for no other's.
 */
export function filesOf(
	work: readonly ProvisionWork[],
	{ files }: Pick<EnvironmentResolution, "files">,
): ReadonlyMap<string, readonly Winner<StoredEnvironment["files"][number]>[]> {
	const byPath = new Map<string, string>();
	for (const item of work) {
		if (item.kind === "paths") for (const path of item.paths) byPath.set(path, item.id);
		if (item.kind !== "files") continue;
		for (const [path, { environment }] of files) if (environment.id === item.environmentId) byPath.set(path, item.id);
	}
	return new Map(
		work.map(({ id }) => [id, [...files].flatMap(([path, winner]) => (byPath.get(path) === id ? [winner] : []))]),
	);
}
