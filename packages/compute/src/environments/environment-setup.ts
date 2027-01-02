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
import type {
	ComputeStore,
	FilesWork,
	PathsWork,
	ReposWork,
	SetUpSandbox,
	StoredEnvironment,
	StoredEnvironmentFile,
	StoredSandbox,
} from "../store.ts";
import { clip, messageOf, randomId } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { cloneCommand, clonePath, fileAad, gitCredentialArgs, repoCredential } from "./environment-forms.ts";
import { environmentIdsOf, protectedWinners, type Winner } from "./environment-resolution.ts";
import {
	type AuthorisedRepos,
	afterPass,
	CLONE_TIMEOUT_MS,
	claimedRepos,
	filesOf,
	isFiles,
	isStillAt,
	type Outcome,
	type Pass,
	STEPS,
	takenUpDue,
	waitingDue,
	withAuthorised,
	withClaims,
	workFor,
} from "./pending-set-up.ts";

type MemberRole = computeSchema.MemberRole;

/** The environments whose repositories a boot's set-up may clone once it runs, as the call read them. */
export interface Provisioning {
	readonly environments: readonly StoredEnvironment[];
}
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
	 * host to have its rules (`pending-set-up.ts`). What it doesn't do is the next start's. Without `authorised`, its files
	 * alone: its repositories are left to whoever is at them. Never rejects: a failure is logged, as the sandbox runs on.
	 */
	provision(sandboxId: string, authorised?: readonly AuthorisedRepos[]): Promise<void>;
	/**
	 * Takes up, in the background, a running sandbox's set-up that is due (`setUpDue`), as the gateway that was at it has
	 * gone: its clones that waited for rules its host has by now, and its files. A clone that fails stays pending, as its
	 * guest isn't known to trust those rules.
	 */
	setUpWaiting(sandbox: SetUpSandbox): void;
	/** When a sandbox's set-up may be taken up by any gateway, its clones' rules being on its host; `NEVER` with none. */
	setUpDue(sandbox: SetUpSandbox): number;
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
	 * Does a running sandbox's pending environment set-up (`pendingProvision`), a piece at a time in order: writes the
	 * secret files each names, and clones an environment's repositories through the sandbox's egress proxy (so a protected
	 * token bound to a repository's host is swapped in). Whose a piece is, for how long, and what is left of it, is
	 * `pending-set-up.ts`'s to say; this carries it out. A failure is an event on the sandbox, which keeps running: what
	 * failed is named, never a file's contents.
	 *
	 * Each piece comes off by its ID once done, never before, so a set-up that stops leaves the rest to whoever takes it
	 * up, and never takes off one another change added. Each set-up takes a fence past every earlier one's (in the store),
	 * which its writes carry: the host drops one below a fence it has taken, so an older set-up's write, however late it
	 * lands, never overwrites a newer one's. Every change that moves a file's winner records the piece that writes it, so
	 * the newest set-up writes the newest winner. With it goes the piece's ID, as it does with a clone: what the host, or
	 * the guest, has of that piece already is left as the sandbox has made of it since.
	 *
	 * `authorised` is the environments whose repositories the call that started it may have cloned (its caller may run
	 * commands, and a clone runs with the sandbox's env), as it read them: not any added since. Those that wait for their
	 * sandbox's rules are for the set-up `waited`.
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
		const by = waited?.by ?? randomId("psu");
		/** When the lease this pass has on all it is still to do runs out. */
		let leasedUntil = 0;
		const taken = await patchSandbox(sandboxId, (latest) => {
			if (latest.state !== "running") return undefined;
			const at = now();
			const claimed: StoredSandbox = {
				...latest,
				...(waited === undefined
					? withAuthorised(latest, authorised ?? [], { by, at })
					: withClaims(latest, { by, at, revision: heldRevision(latest) })),
			};
			const work = claimed.pendingProvision ?? [];
			const steps = work.flatMap((item) =>
				isFiles(item)
					? ["file" as const]
					: item.kind === "repos" && claimedRepos(claimed, item, by)
						? ["clone" as const]
						: [],
			);
			if (work.length === 0 || (waited !== undefined && !steps.includes("clone"))) return undefined;
			leasedUntil = at + STEPS[steps[0] ?? "file"].lease;
			return {
				...claimed,
				provisionFence: (latest.provisionFence ?? 0) + 1,
				pendingProvision: work.map((item) => (isFiles(item) ? { ...item, lateAt: leasedUntil } : item)),
			};
		});
		if (taken === undefined) return;
		const pass: Pass = { fence: taken.provisionFence ?? 1, by, startedAt: taken.startedAt };
		const trusted = waited === undefined || (taken.egressRevision ?? 0) <= (waited.trusts ?? Number.NEGATIVE_INFINITY);
		const work = taken.pendingProvision ?? [];
		const mayClone = new Map(
			work.flatMap((item) => {
				const repos = item.kind === "repos" ? claimedRepos(taken, item, by) : undefined;
				return repos === undefined ? [] : [[item.environmentId, repos]];
			}),
		);
		const environments = await environmentsOf(taken);
		const resolution = resolved(
			environments.map((latest) => ({ ...latest, repos: mayClone.get(latest.id) ?? latest.repos })),
		);
		const files = filesOf(work, resolution);
		const credentials = { variables: protectedWinners(taken, resolution).map(({ winner }) => winner.item) };

		const outcomes = new Map<string, Outcome>();
		/** How many of `outcomes` the record has. */
		let recorded = 0;
		let lastStep: keyof typeof STEPS | undefined;
		/**
		 * Whether this pass may go on to a step of a piece, for one of its environments: not once a newer set-up, or
		 * another's claim, has the piece, nor once the sandbox has lost the environment, which a move's piece outlives. Asked
		 * of the record before every step, as a lease says only that nobody else is at it. Written down where the lease may
		 * not outlast the step, and, before clones that follow files or files that follow clones, with what has been done:
		 * should this gateway go meanwhile, a host from before pieces isn't asked for those files again.
		 */
		const begins = async (
			step: keyof typeof STEPS,
			{ id }: { readonly id: string },
			{ environment }: { readonly environment: StoredEnvironment },
		): Promise<boolean> => {
			const { needs, lease } = STEPS[step];
			const mayGoOn = (latest: StoredSandbox) =>
				isStillAt(latest, id, pass) && environmentIdsOf(latest).includes(environment.id);
			const turns = step !== lastStep && outcomes.size > recorded;
			if (turns || leasedUntil - now() < needs) {
				const until = now() + lease;
				const written = await patchSandbox(sandboxId, (latest) =>
					mayGoOn(latest) ? { ...latest, ...afterPass(latest, pass, outcomes, until) } : undefined,
				);
				if (written === undefined) return false;
				leasedUntil = until;
				recorded = outcomes.size;
			} else {
				const latest = await store.sandboxes.get(sandboxId);
				if (latest === undefined || !mayGoOn(latest)) return false;
			}
			lastStep = step;
			return true;
		};

		const degraded = (reason: string) =>
			emit("sandbox.degraded", taken.accountId, { sandbox: taken, data: { reason } }).catch(() => undefined);
		const label = (environment: StoredEnvironment) =>
			environments.length > 1 ? `The environment ${environment.name}'s` : "The environment's";

		/** Writes a file; false when it couldn't be decrypted (another key may yet) or its outcome is unknown. */
		const write = async ({ environment, item: file }: Winner<StoredEnvironmentFile>, piece: string) => {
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
				// Fenced (dropped by its host): a newer set-up's write of this path landed, whose winner is newer than this
				// one's, so this piece's part there is done.
				await backend.writeFile(sandboxId, file.path, bytes, file.mode, { fence: pass.fence, piece });
				return true;
			} catch (error) {
				await degraded(`${label(environment)} secret file ${file.path} wasn't written: ${messageOf(error)}`);
				return false;
			}
		};
		/** Undefined once the piece isn't this pass's to go on with: what is left of it is as its record has it. */
		const writeFiles = async (item: FilesWork | PathsWork): Promise<Outcome | undefined> => {
			const unwritten: string[] = [];
			for (const target of files.get(item.id) ?? []) {
				if (!(await begins("file", item, target))) return undefined;
				if (!(await write(target, item.id))) unwritten.push(target.item.path);
			}
			return unwritten.length === 0 ? "done" : { unwritten };
		};

		/** Whether the sandbox may be going by other rules than its own, which a clone may have failed for. */
		const lacksRules = async () => {
			if (!trusted) return true;
			const latest = await store.sandboxes.get(sandboxId).catch(() => undefined);
			return latest !== undefined && rulesPending(backend, latest);
		};
		/** Clones a repository; false when its outcome is unknown, it lacked its rules or it was cut off. */
		const clone = async (
			{ environment, item: repo }: Winner<computeSchema.EnvironmentRepo>,
			piece: string,
			cut: AbortSignal,
		) => {
			if (cut.aborted) return false;
			const path = clonePath(repo);
			// Git reads no token from the environment: a credential helper answers with the placeholder of the protected
			// variable bound to the repository, which the host's proxy swaps for the token inside Basic auth.
			const credential = repoCredential(credentials, repo, taken.placeholders ?? {});
			const command = cloneCommand(repo, {
				credential: credential === undefined ? [] : gitCredentialArgs(credential),
				piece,
				attempt: pass.fence,
			});
			try {
				const result = await backend.exec(sandboxId, {
					command,
					// No terminal to ask on: a repository that wants a login fails at once, saying so.
					env: { ...taken.env, GIT_TERMINAL_PROMPT: "0" },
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
		const cloneRepos = async (item: ReposWork): Promise<Outcome> => {
			let outcome: Outcome = "done";
			for (const winner of resolution.repos.values()) {
				if (winner.environment.id !== item.environmentId) continue;
				if (!(await begins("clone", item, winner))) return "left";
				if (!(await givingWay(sandboxId, (cut) => clone(winner, item.id, cut)))) outcome = "left";
			}
			return outcome;
		};

		for (const item of work) {
			switch (item.kind) {
				case "files":
				case "paths": {
					const outcome = await writeFiles(item);
					if (outcome !== undefined) outcomes.set(item.id, outcome);
					break;
				}
				case "repos":
					if (claimedRepos(taken, item, by) !== undefined) outcomes.set(item.id, await cloneRepos(item));
					// A start whose caller may not have them cloned leaves them for one who may. Not what another is at, nor by a
					// set-up of files alone, or of what waited: whoever is at the rest may be yet.
					else if (authorised !== undefined) outcomes.set(item.id, "left");
			}
		}
		if (outcomes.size > recorded) {
			await patchSandbox(sandboxId, (latest) => ({ ...latest, ...afterPass(latest, pass, outcomes) }));
		}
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
