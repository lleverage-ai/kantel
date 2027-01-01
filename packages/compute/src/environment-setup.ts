/**
 * A sandbox's environment set-up: the secret files and repositories its environments give it, put in place once it runs
 * (`pendingProvision`), and what whoever starts it must be allowed for that. What is still to do is recorded by whatever
 * makes it needed (a create, an attach, a move).
 */
import type { computeSchema } from "@kantel/api";
import { type Principal, requireScope } from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import type { Egress } from "./egress.ts";
import { rulesPending } from "./egress-delivery.ts";
import { clonePath, fileAad, gitCredentialArgs, repoCredential, shellWord } from "./environment-forms.ts";
import { protectedWinners } from "./environment-resolution.ts";
import type { Events } from "./events.ts";
import { neverPlaced, type SandboxRecords } from "./sandbox-records.ts";
import type { Sealer } from "./secrets.ts";
import type { ComputeStore, ProvisionWork, StoredEnvironment, StoredEnvironmentFile, StoredSandbox } from "./store.ts";
import { clip, messageOf, randomId } from "./util.ts";

type MemberRole = computeSchema.MemberRole;

/** The environments whose repositories a boot's set-up may clone once it runs, as the call read them. */
export interface Provisioning {
	readonly environments: readonly StoredEnvironment[];
}
/** An environment whose repositories a set-up may clone, as the call that asked for it read them. */
export interface AuthorisedRepos extends Pick<StoredEnvironment, "id" | "repos"> {
	/** The one item of pending work it is for, where it may come after that was taken off and the environment given again. */
	readonly workId?: string;
}
/** How long a repository's clone may take when a sandbox starts. */
const CLONE_TIMEOUT_MS = 10 * 60_000;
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
	readonly egress: Pick<Egress, "environmentsOf" | "resolved">;
	readonly emit: Events["emit"];
	readonly now: () => number;
}

export interface EnvironmentSetup {
	/**
	 * Does what set-up a running sandbox has pending, cloning only `authorised`'s repositories. Not `trusted`: its guest may
	 * not trust the certificates its rules need yet, so a clone that fails stays pending.
	 */
	provision(
		sandboxId: string,
		authorised: readonly AuthorisedRepos[],
		how?: { readonly trusted: boolean },
	): Promise<void>;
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
	const { environmentsOf, resolved } = options.egress;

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
	 * newest set-up writes the newest winner. A host knows only the fences taken since it started, and a sandbox's new
	 * host none of them, so one whose clones took a while writes nothing more once a newer one has begun: that has every
	 * item this one hasn't taken off.
	 *
	 * `authorised` is the environments whose repositories the call that started it may have cloned (its caller may run
	 * commands, and a clone runs with the sandbox's env), as it read them: not any added since. A repositories item of
	 * another environment waits for a set-up that may.
	 *
	 * A clone that fails is done with, as it may never succeed, but for one that may have failed for want of its sandbox's
	 * rules: its guest not known to trust their certificates (`trusted`), or later ones still on their way to its host. That
	 * waits for the next start, which boots it with them.
	 */
	async function provision(
		sandboxId: string,
		authorised: readonly AuthorisedRepos[],
		{ trusted }: { readonly trusted: boolean } = { trusted: true },
	): Promise<void> {
		const began = now();
		const fenced = await patchSandbox(sandboxId, (latest) =>
			latest.state === "running" && (latest.pendingProvision?.length ?? 0) > 0
				? { ...latest, provisionFence: (latest.provisionFence ?? 0) + 1 }
				: undefined,
		);
		if (fenced === undefined) return;
		const fence = fenced.provisionFence ?? 1;
		const work = fenced.pendingProvision ?? [];
		const asAuthorised = new Map(authorised.map((environment) => [environment.id, environment]));
		const environments = await environmentsOf(fenced);
		const resolution = resolved(
			environments.map((latest) => {
				const read = asAuthorised.get(latest.id);
				return read === undefined ? latest : { ...latest, repos: read.repos };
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
		 * Writes a file; false when its outcome is unknown (it failed in flight) or it is a newer set-up's to write, so
		 * its item stays pending.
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
				await degraded(`${label(environment)} secret file ${file.path} wasn't written: ${messageOf(error)}`);
				return true;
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
		/** Clones a repository; false when its outcome is unknown or it lacked its rules, so its item stays pending. */
		const clone = async ({
			environment,
			item: repo,
		}: {
			environment: StoredEnvironment;
			item: computeSchema.EnvironmentRepo;
		}) => {
			const path = clonePath(repo);
			// Git reads no token from the environment: a credential helper answers with the placeholder of the protected
			// variable bound to the repository, which the host's proxy swaps for the token inside Basic auth.
			const credential = repoCredential(credentials, repo, fenced.placeholders ?? {});
			const command = [
				"git",
				...(credential === undefined ? [] : gitCredentialArgs(credential)),
				"clone --depth 1",
				...(repo.ref === undefined ? [] : [`--branch ${shellWord(repo.ref)}`]),
				"--",
				shellWord(repo.url),
				shellWord(path),
			].join(" ");
			try {
				const result = await backend.exec(sandboxId, {
					command,
					// No terminal to ask on: a repository that wants a login fails at once, saying so.
					env: { ...fenced.env, GIT_TERMINAL_PROMPT: "0" },
					timeoutMs: CLONE_TIMEOUT_MS,
				});
				if (result.exitCode !== 0 || result.timedOut) {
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
				await degraded(`${label(environment)} repository ${repo.url} wasn't cloned into ${path}: ${messageOf(error)}`);
				return false;
			}
		};
		const done: string[] = [];
		for (const item of work) {
			let finished = true;
			if (item.kind === "repos") {
				// Only for a set-up a caller who may run commands started; otherwise it waits for one.
				const may = item.environmentId === undefined ? undefined : asAuthorised.get(item.environmentId);
				if (may === undefined || (may.workId ?? item.id) !== item.id) continue;
				for (const winner of resolution.repos.values()) {
					if (winner.environment.id === item.environmentId && !(await clone(winner))) finished = false;
				}
			} else {
				const targets =
					item.kind === "files"
						? [...resolution.files.values()].filter((winner) => winner.environment.id === item.environmentId)
						: (item.paths ?? []).flatMap((path) => {
								const winner = resolution.files.get(path);
								return winner === undefined ? [] : [winner];
							});
				for (const target of targets) if (!(await write(target))) finished = false;
			}
			if (finished) done.push(item.id);
		}
		if (done.length === 0) return;
		await patchSandbox(sandboxId, (latest) => {
			const pending = (latest.pendingProvision ?? []).filter((item) => !done.includes(item.id));
			return { ...latest, pendingProvision: pending.length === 0 ? undefined : pending };
		});
	}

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

	return { provision, provisionedAgain, requireSetupScope };
}
