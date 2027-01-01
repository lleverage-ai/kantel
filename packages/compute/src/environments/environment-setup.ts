/**
 * A sandbox's environment set-up: the secret files and repositories its environments give it, put in place once it runs
 * (`pendingProvision`), and what whoever starts it must be allowed for that. What is still to do is recorded by whatever
 * makes it needed (a create, an attach, a move).
 */

import type { computeSchema } from "@kantel/api";
import { loggedAs } from "@kantel/contracts/failure-log";
import { type Principal, requireScope } from "../auth.ts";
import type { SandboxBackend } from "../backend.ts";
import type { Egress } from "../egress/egress.ts";
import { type RulesHeld, rulesPending } from "../egress/egress-delivery.ts";
import type { Events } from "../events.ts";
import { neverPlaced, type SandboxRecords } from "../sandbox-records.ts";
import type { Sealer } from "../secrets.ts";
import type { ComputeStore, ProvisionWork, StoredEnvironment, StoredEnvironmentFile, StoredSandbox } from "../store.ts";
import { clip, messageOf, randomId } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { cloneCommand, clonePath, fileAad, gitCredentialArgs, repoCredential } from "./environment-forms.ts";
import { protectedWinners } from "./environment-resolution.ts";
import {
	CLONE_CLAIM_MS,
	CLONE_TIMEOUT_MS,
	claimedRepos,
	FILES_LATE_MS,
	isWaiting,
	takenUpDue,
	waitingDue,
	withClaims,
} from "./waiting-clones.ts";

type MemberRole = computeSchema.MemberRole;

/** The environments whose repositories a boot's set-up may clone once it runs, as the call read them. */
export interface Provisioning {
	readonly environments: readonly StoredEnvironment[];
}
/** An environment whose repositories a set-up may clone, as the call that asked for it read them. */
export type AuthorisedRepos = Pick<StoredEnvironment, "id" | "repos">;
/**
 * How long after it began a set-up may still write a file, however long its clones take. The host forgets a path's fence
 * once no write has come for longer than this (`fencesKept` in apps/host/internal/agent/env.go).
 */
export const SET_UP_WRITES_MS = 24 * 60 * 60_000;
/**
 * How long a set-up's writes go on before it looks again whether a newer one has begun. Hosts order the writes that
 * cross within that time.
 */
const NEWER_SET_UP_CHECK_MS = 1_000;

/** Whether a running sandbox's piece of set-up waits for its next start, as nothing does it before. */
export const leftForNextStart = ({ state, startedAt }: StoredSandbox, { leftIn }: ProvisionWork): boolean =>
	state === "running" && leftIn !== undefined && leftIn === startedAt;

/** `pendingProvision` without an environment's own set-up (its files and repositories). */
export const pendingWithout = (
	sandbox: Pick<StoredSandbox, "pendingProvision">,
	environmentId: string,
): Pick<StoredSandbox, "pendingProvision"> => {
	const pending = (sandbox.pendingProvision ?? []).filter((work) => work.environmentId !== environmentId);
	return { pendingProvision: pending.length === 0 ? undefined : pending };
};

/** The set-up an environment a sandbox has just been given needs: its files, and its repositories. */
export const workFor = (environment: StoredEnvironment): ProvisionWork[] => [
	...(environment.files.length > 0
		? [{ id: randomId("pw", 8), kind: "files" as const, environmentId: environment.id }]
		: []),
	...(environment.repos.length > 0
		? [{ id: randomId("pw", 8), kind: "repos" as const, environmentId: environment.id }]
		: []),
];

export interface EnvironmentSetupOptions {
	readonly store: Pick<ComputeStore, "sandboxes">;
	readonly backend: SandboxBackend;
	readonly requireSealer: () => Sealer;
	readonly records: Pick<SandboxRecords, "patchSandbox">;
	readonly egress: Pick<Egress, "environmentsOf" | "resolved" | "whenHeld">;
	readonly work: Pick<GatewayWork, "givingWay" | "keepGoing" | "track">;
	readonly emit: Events["emit"];
	readonly now: () => number;
}

export interface EnvironmentSetup {
	/**
	 * Does what set-up a running sandbox has pending, cloning only `authorised`'s repositories, and none that waits for its
	 * host to have its rules (`waiting-clones.ts`). What it doesn't do is the next start's. Without `authorised`, its files
	 * alone: its repositories are left to whoever is at them. Never rejects: a failure is logged, as the sandbox runs on.
	 */
	provision(sandboxId: string, authorised?: readonly AuthorisedRepos[]): Promise<void>;
	/**
	 * Takes up, in the background, a running sandbox's set-up that is due (`setUpDue`), as the gateway that was at it has
	 * gone: its clones that waited for rules its host has by now, and its files. A clone that fails stays pending, as its
	 * guest isn't known to trust those rules.
	 */
	setUpWaiting(sandbox: StoredSandbox): void;
	/** When a sandbox's set-up may be taken up by any gateway, its clones' rules being on its host; `NEVER` with none. */
	setUpDue(sandbox: StoredSandbox): number;
	/** What `provision` may do once a boot `principal` asked for runs. Undefined: nothing is pending. */
	provisionedAgain(
		principal: Principal,
		role: MemberRole,
		sandbox: StoredSandbox,
		lenient?: boolean,
	): Promise<Provisioning | undefined>;
	/** Refuses a boot that runs a template's setup to a caller that may not run commands. */
	requireSetupScope(principal: Principal, role: MemberRole, sandbox: StoredSandbox): void;
}

export function createEnvironmentSetup(options: EnvironmentSetupOptions): EnvironmentSetup {
	const { store, backend, requireSealer, emit, now } = options;
	const { patchSandbox } = options.records;
	const { givingWay, keepGoing, track } = options.work;
	const { environmentsOf, resolved, whenHeld } = options.egress;

	/** The latest of a sandbox's rules that its host has: all of them, where its backend keeps none. */
	const heldRevision = ({ egressApplied }: Pick<StoredSandbox, "egressApplied">): number =>
		backend.policyUpdates === undefined ? Number.POSITIVE_INFINITY : (egressApplied ?? Number.NEGATIVE_INFINITY);

	/**
	 * Does a running sandbox's pending environment set-up (`pendingProvision`): writes the secret files each item names
	 * (an environment's, at the paths it wins; or whatever wins the paths a move changed), and clones an environment's
	 * repositories through the sandbox's egress proxy (so a protected token bound to a repository's host is swapped in).
	 * A failure is an event on the sandbox, which keeps running: what failed is named, never a file's contents.
	 *
	 * Each item comes off by its ID once done, never before, so a set-up that stops leaves the rest for the next start,
	 * and never one another change added. Each set-up takes a fence past every earlier one's (in the store), which its
	 * writes carry: the host drops one below a fence it has taken, so an older set-up's write, however late it lands,
	 * never overwrites a newer one's. Every change that moves a file's winner records the item that writes it, so the
	 * newest set-up writes the newest winner. A host keeps the fences it has taken with the sandbox, through its own
	 * restart and the sandbox's moves, but one from before hosts did forgets them at either: so a set-up whose clones took
	 * a while writes nothing more once a newer one has begun, which has every item this one hasn't taken off.
	 *
	 * `authorised` is the environments whose repositories the call that started it may have cloned (its caller may run
	 * commands, and a clone runs with the sandbox's env), as it read them: not any added since. A repositories item of
	 * another environment waits for a set-up that may, and one that waits for its sandbox's rules for the set-up `waited`,
	 * which claims it: of two gateways that find them in force, one clones it.
	 *
	 * A clone that fails is done with, as it may never succeed, but for one that may have failed for want of its sandbox's
	 * rules: its guest not known to trust their certificates (`waited.trusts`), or later ones still on their way to its
	 * host. That waits for the next start, which boots it with them, as does one cut off for its sandbox to be stopped,
	 * paused or deleted (`givingWay`): those wait for this in its queue, and a clone may take long.
	 */
	async function provision(
		sandboxId: string,
		authorised: readonly AuthorisedRepos[] | undefined,
		waited?: Parameters<RulesHeld>[1],
	): Promise<void> {
		const began = now();
		const claimed = (latest: StoredSandbox): StoredSandbox =>
			waited === undefined
				? latest
				: { ...latest, ...withClaims(latest, { by: waited.by, at: now(), revision: heldRevision(latest) }) };
		/** The repositories a piece of set-up may have cloned here; none of one that is another set-up's to do. */
		const mayClone = (latest: StoredSandbox, item: ProvisionWork): AuthorisedRepos["repos"] | undefined => {
			if (item.kind !== "repos") return undefined;
			if (waited !== undefined) return claimedRepos(latest, item, waited.by);
			if (isWaiting(latest, item)) return undefined;
			return authorised?.find(({ id }) => id === item.environmentId)?.repos;
		};
		const fenced = await patchSandbox(sandboxId, (latest) => {
			if (latest.state !== "running" || (latest.pendingProvision?.length ?? 0) === 0) return undefined;
			const taken = claimed(latest);
			if (waited !== undefined && !taken.pendingProvision?.some((item) => mayClone(taken, item))) return undefined;
			// Its files are this set-up's for as long as the clones among them may take.
			const clones = (taken.pendingProvision ?? []).reduce(
				(sum, item) => sum + (mayClone(taken, item)?.length ?? 0),
				0,
			);
			const lateAt = now() + FILES_LATE_MS + clones * CLONE_TIMEOUT_MS;
			return {
				...taken,
				provisionFence: (latest.provisionFence ?? 0) + 1,
				pendingProvision: taken.pendingProvision?.map((item) => (item.kind === "repos" ? item : { ...item, lateAt })),
			};
		});
		if (fenced === undefined) return;
		const trusted = waited === undefined || (fenced.egressRevision ?? 0) <= (waited.trusts ?? Number.NEGATIVE_INFINITY);
		const fence = fenced.provisionFence ?? 1;
		const work = fenced.pendingProvision ?? [];
		const cloning = new Map(work.map((item) => [item.id, mayClone(fenced, item)]));
		const asAuthorised = new Map(
			work.flatMap(({ id, environmentId }) => {
				const repos = cloning.get(id);
				return repos === undefined ? [] : [[environmentId, repos]];
			}),
		);
		const environments = await environmentsOf(fenced);
		const resolution = resolved(
			environments.map((latest) => {
				const repos = asAuthorised.get(latest.id);
				return repos === undefined ? latest : { ...latest, repos };
			}),
		);
		let checked = began;
		let newer = false;
		const newerBegan = async () => {
			if (!newer && now() - checked >= NEWER_SET_UP_CHECK_MS) {
				checked = now();
				newer = ((await store.sandboxes.get(sandboxId))?.provisionFence ?? 0) > fence;
			}
			return newer;
		};
		const degraded = (reason: string) =>
			emit("sandbox.degraded", fenced.accountId, { sandbox: fenced, data: { reason } }).catch(() => undefined);
		const label = (environment: StoredEnvironment) =>
			environments.length > 1 ? `The environment ${environment.name}'s` : "The environment's";
		const credentials = { variables: protectedWinners(fenced, resolution).map(({ winner }) => winner.item) };
		/**
		 * Writes a file; false when it couldn't be decrypted (another key may yet), its outcome is unknown (it failed in
		 * flight) or it is a newer set-up's to write, so it stays pending.
		 */
		const write = async ({
			environment,
			item: file,
		}: {
			environment: StoredEnvironment;
			item: StoredEnvironmentFile;
		}) => {
			if (now() - began >= SET_UP_WRITES_MS) {
				await degraded(
					`${label(environment)} secret file ${file.path} wasn't written: the set-up took too long. It is written the next time the sandbox starts`,
				);
				return false;
			}
			let bytes: Uint8Array;
			try {
				bytes = await requireSealer().open(file.sealed, fileAad(environment.id, file.path));
			} catch (error) {
				await degraded(
					`${label(environment)} secret file ${file.path} wasn't written: ${messageOf(error)}. It is tried again the next time the sandbox starts`,
				);
				return false;
			}
			try {
				if (await newerBegan()) return false;
				// Fenced (dropped by its host): a newer set-up's write of this path landed, whose winner is newer than this
				// one's, so this item's part there is done.
				await backend.writeFile(sandboxId, file.path, bytes, file.mode, { fence });
				return true;
			} catch (error) {
				await degraded(`${label(environment)} secret file ${file.path} wasn't written: ${messageOf(error)}`);
				return false;
			}
		};
		/** Whether the sandbox may be going by other rules than its own, which a clone may have failed for. */
		const lacksRules = async () => {
			if (!trusted) return true;
			const latest = await store.sandboxes.get(sandboxId).catch(() => undefined);
			return latest !== undefined && rulesPending(backend, latest);
		};
		/** The record as this set-up last claimed what waited, and when that was. */
		let held = { as: fenced, at: began };
		/** Whether a clone begun now ends within this set-up's claim on a piece that waited, renewed where it has run a while. */
		const holdsClaim = async ({ id }: ProvisionWork): Promise<boolean> => {
			if (waited === undefined) return true;
			const holds = (sandbox: StoredSandbox) =>
				sandbox.pendingProvision?.some(
					(item) => item.id === id && claimedRepos(sandbox, item, waited.by) !== undefined,
				) === true;
			if (now() - held.at >= CLONE_CLAIM_MS - CLONE_TIMEOUT_MS) {
				const at = now();
				const renewed = await patchSandbox(sandboxId, (latest) => (holds(latest) ? claimed(latest) : undefined));
				if (renewed === undefined) return false;
				held = { as: renewed, at };
			}
			return holds(held.as);
		};
		/**
		 * Clones a repository; false when its outcome is unknown, it lacked its rules or it was cut off, so its item stays
		 * pending.
		 */
		const clone = async (
			{ environment, item: repo }: { environment: StoredEnvironment; item: computeSchema.EnvironmentRepo },
			piece: string,
			cut: AbortSignal,
		) => {
			if (cut.aborted) return false;
			const path = clonePath(repo);
			// Git reads no token from the environment: a credential helper answers with the placeholder of the protected
			// variable bound to the repository, which the host's proxy swaps for the token inside Basic auth.
			const credential = repoCredential(credentials, repo, fenced.placeholders ?? {});
			const command = cloneCommand(repo, {
				credential: credential === undefined ? [] : gitCredentialArgs(credential),
				piece,
				attempt: fence,
			});
			try {
				const result = await backend.exec(sandboxId, {
					command,
					// No terminal to ask on: a repository that wants a login fails at once, saying so.
					env: { ...fenced.env, GIT_TERMINAL_PROMPT: "0" },
					timeoutMs: CLONE_TIMEOUT_MS,
					signal: cut,
				});
				if (result.exitCode !== 0 || result.timedOut) {
					if (cut.aborted) return false;
					const why = result.timedOut
						? "it took too long"
						: clip(result.stderr.trim(), 500) || `exit ${result.exitCode}`;
					const again = !result.timedOut && (await lacksRules());
					await degraded(
						`${label(environment)} repository ${repo.url} wasn't cloned into ${path}: ${why}${again ? ". It is cloned the next time the sandbox starts" : ""}`,
					);
					return !again;
				}
				return true;
			} catch (error) {
				if (cut.aborted) return false;
				await degraded(`${label(environment)} repository ${repo.url} wasn't cloned into ${path}: ${messageOf(error)}`);
				return false;
			}
		};
		const done: string[] = [];
		const left: string[] = [];
		/** The files each piece couldn't write: all that is left of it, so the next start writes over none of the others. */
		const unwritten = new Map<string, string[]>();
		let recorded = 0;
		/** Takes what is done off the sandbox's record, and leaves what failed for now to its next start. */
		const record = async () => {
			if (recorded === done.length + left.length) return;
			recorded = done.length + left.length;
			await patchSandbox(sandboxId, (latest) => {
				/** Whether a piece this didn't finish is the next start's: not one a newer set-up, or another's claim, is at. */
				const leaves = (item: ProvisionWork) =>
					left.includes(item.id) &&
					(item.kind !== "repos"
						? latest.provisionFence === fence
						: waited === undefined
							? !isWaiting(latest, item)
							: item.waits?.claim?.by === waited.by);
				const pending = (latest.pendingProvision ?? [])
					.filter((item) => !done.includes(item.id))
					// What failed for now no gateway takes up again in this run.
					.map((item) => {
						if (!leaves(item)) return item;
						const paths = unwritten.get(item.id);
						const rest = paths === undefined ? item : { ...item, kind: "paths" as const, paths };
						return { ...rest, waits: undefined, leftIn: fenced.startedAt };
					});
				return { ...latest, pendingProvision: pending.length === 0 ? undefined : pending };
			});
		};
		for (const item of work) {
			let finished = true;
			if (item.kind === "repos") {
				// Only for a set-up a caller who may run commands started; otherwise it waits for one.
				if (cloning.get(item.id) === undefined) {
					// Not by a set-up of files alone, or of what waited: whoever is at the rest may be yet.
					if (authorised !== undefined && !isWaiting(fenced, item)) left.push(item.id);
					continue;
				}
				// Before a clone, which may take long: should this gateway go meanwhile, the files it wrote, which may have been
				// changed since, aren't written again.
				await record();
				for (const winner of resolution.repos.values()) {
					if (winner.environment.id !== item.environmentId) continue;
					// Another set-up's by now, or nobody's: none of the rest of it is cloned here.
					if (!(await holdsClaim(item))) {
						finished = false;
						break;
					}
					if (!(await givingWay(sandboxId, (cut) => clone(winner, item.id, cut)))) finished = false;
				}
			} else {
				const targets =
					item.kind === "files"
						? [...resolution.files.values()].filter((winner) => winner.environment.id === item.environmentId)
						: (item.paths ?? []).flatMap((path) => {
								const winner = resolution.files.get(path);
								return winner === undefined ? [] : [winner];
							});
				const failed: string[] = [];
				for (const target of targets) if (!(await write(target))) failed.push(target.item.path);
				unwritten.set(item.id, failed);
				finished = failed.length === 0;
			}
			(finished ? done : left).push(item.id);
		}
		await record();
	}

	const cloneWaiting: RulesHeld = (sandboxId, how) =>
		keepGoing(
			track([sandboxId], () => provision(sandboxId, undefined, how)),
			"provision",
			sandboxId,
		);
	whenHeld(cloneWaiting);

	const setUpWaiting: EnvironmentSetup["setUpWaiting"] = (sandbox) => {
		// With its clones go its files.
		if (waitingDue(sandbox, heldRevision(sandbox)) <= now()) cloneWaiting(sandbox.id, { by: randomId("psu") });
		else
			keepGoing(
				track([sandbox.id], () => provision(sandbox.id, undefined)),
				"provision",
				sandbox.id,
			);
	};

	/**
	 * What a boot's set-up may do once the sandbox runs, if it has any pending (`pendingProvision`): the environments whose
	 * repositories it may clone, checked as a create checks it (only a caller that may run commands has repositories
	 * cloned; `lenient` leaves them pending for one that may, rather than refuse). A sandbox made before set-up was
	 * recorded, whose create never placed it, has its environments' set-up recorded now.
	 */
	async function provisionedAgain(
		principal: Principal,
		role: MemberRole,
		sandbox: StoredSandbox,
		lenient = false,
	): Promise<Provisioning | undefined> {
		let pending = sandbox.pendingProvision ?? [];
		const older = sandbox.envLayers === undefined && neverPlaced(sandbox) && sandbox.source === undefined;
		if (pending.length === 0 && !older) return undefined;
		const environments = await environmentsOf(sandbox);
		if (pending.length === 0) {
			const work = environments.flatMap(workFor);
			if (work.length === 0) return undefined;
			await patchSandbox(sandbox.id, (latest) =>
				(latest.pendingProvision?.length ?? 0) > 0 ? undefined : { ...latest, pendingProvision: work },
			);
			pending = work;
		}
		const cloning = new Set(pending.filter((work) => work.kind === "repos").map((work) => work.environmentId));
		let authorised = environments.filter((environment) => cloning.has(environment.id));
		if (authorised.length > 0) {
			if (!lenient) requireScope(principal, "exec", role);
			else if (!mayScope(principal, "exec", role)) authorised = [];
		}
		return { environments: authorised };
	}

	/** Whether a caller may act with `scope`, as `requireScope` would let them. */
	function mayScope(principal: Principal, scope: computeSchema.ApiKeyScope, role: MemberRole): boolean {
		try {
			requireScope(principal, scope, role);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Refuses a start, recovery or restart on latest that makes a sandbox again from its template (`bootAgain`), running
	 * the template's setup with its env, to a caller that may not run commands, as its create does.
	 */
	function requireSetupScope(principal: Principal, role: MemberRole, sandbox: StoredSandbox): void {
		if (!neverPlaced(sandbox) || sandbox.source !== undefined || sandbox.templateBoot?.setup === undefined) return;
		requireScope(principal, "exec", role);
	}

	return {
		provision: (sandboxId, authorised) =>
			provision(sandboxId, authorised).catch(loggedAs("environment set-up", sandboxId)),
		setUpWaiting,
		setUpDue: (sandbox) => takenUpDue(sandbox, heldRevision(sandbox)),
		provisionedAgain,
		requireSetupScope,
	};
}
