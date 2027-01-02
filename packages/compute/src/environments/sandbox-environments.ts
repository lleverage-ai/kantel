/**
 * The environments a sandbox has: those a create names, those it is given or loses later, and what follows from a change
 * in the sandbox: its env worked out again, its versions moved past what its host holds, and its host told.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { type Principal, requireScope } from "../auth.ts";
import type { SandboxBackend } from "../backend.ts";
import type { Egress } from "../egress/egress.ts";
import { rulesPending } from "../egress/egress-delivery.ts";
import type { Events } from "../events.ts";
import { isServedBy } from "../hosts/serving-host.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { ComputeStore, ProvisionWork, StoredEnvironment, StoredSandbox } from "../store.ts";
import { notFound, randomId, unique } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { clonePath, newPlaceholder, nextSecretsVersion } from "./environment-forms.ts";
import type { EnvironmentRecords } from "./environment-records.ts";
import {
	composeEnv,
	type EnvironmentResolution,
	environmentFields,
	environmentIdsOf,
	envLayersOf,
	MAX_SANDBOX_ENVIRONMENTS,
	protectedClashes,
	secretsVersionOf,
	shadowedOf,
	signingVersionOf,
} from "./environment-resolution.ts";
import type { EnvironmentSetup } from "./environment-setup.ts";
import { leftForNextStart, pendingWithout, SET_UP_LEASE_MS, workFor } from "./pending-set-up.ts";

/** Whether two lists of IDs are the same, in the same order. */
const sameIds = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && a.every((id, index) => id === b[index]);

/** The secret file paths whose winning environment differs between two resolutions, and that one of `after` wins. */
const changedWinners = (before: EnvironmentResolution, after: EnvironmentResolution): string[] =>
	[...after.files.entries()]
		.filter(([path, winner]) => before.files.get(path)?.environment.id !== winner.environment.id)
		.map(([path]) => path);

type SandboxEnvironmentRoutes = "listSandboxEnvironments" | "attachSandboxEnvironment" | "detachSandboxEnvironment";

export interface SandboxEnvironmentsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing" | "track">;
	readonly records: Pick<SandboxRecords, "later" | "patchSandbox">;
	readonly access: Pick<SandboxAccess, "sandboxFor">;
	readonly egress: Pick<
		Egress,
		| "environmentsOf"
		| "hasPendingSigning"
		| "pushedEgress"
		| "pushSecrets"
		| "requireEnforcing"
		| "requireSigningCapable"
		| "resolved"
	>;
	readonly saying: Events["saying"];
	/** Puts the files and repositories a running sandbox has just been given in place. */
	readonly provision: EnvironmentSetup["provision"];
	readonly environments: Pick<EnvironmentRecords, "environmentIn">;
}

export interface SandboxEnvironments {
	readonly handlers: Pick<RouteHandlers<SignedInComputeRoutes, Principal>, SandboxEnvironmentRoutes>;
	/** The environments a create names, one or several, in order: `not_found` for one the account hasn't. */
	environmentsNamed(
		accountId: string,
		one: string | undefined,
		many: readonly string[] | undefined,
	): Promise<StoredEnvironment[]>;
	refuseProtectedClashes(
		own: { readonly [name: string]: string },
		resolution: EnvironmentResolution,
		count: number,
	): void;
	/** A sandbox's env, for its host (`ComputeService.sandboxEnv`). */
	sandboxEnv(hostId: string, sandboxId: string): Promise<{ env: { [name: string]: string } } | undefined>;
}

export function createSandboxEnvironments(options: SandboxEnvironmentsOptions): SandboxEnvironments {
	const { store, backend, now, saying, provision } = options;
	const { keepGoing, track } = options.work;
	const { later, patchSandbox } = options.records;
	const { sandboxFor } = options.access;
	const { environmentsOf, hasPendingSigning, resolved } = options.egress;
	const { pushedEgress, pushSecrets, requireEnforcing, requireSigningCapable } = options.egress;
	const { environmentIn } = options.environments;

	/** The environments a create names, `environment` or `environments`, in order; each once. */
	async function environmentsNamed(
		accountId: string,
		one: string | undefined,
		many: readonly string[] | undefined,
	): Promise<StoredEnvironment[]> {
		if (one !== undefined && many !== undefined) {
			throw new KantelError("invalid", "Give environment or environments, not both");
		}
		const refs = many ?? (one === undefined ? [] : [one]);
		if (refs.length > MAX_SANDBOX_ENVIRONMENTS) {
			throw new KantelError("invalid", `A sandbox has at most ${MAX_SANDBOX_ENVIRONMENTS} environments`);
		}
		const environments = await Promise.all(refs.map((ref) => environmentIn(accountId, ref)));
		const seen = new Set<string>();
		for (const environment of environments) {
			if (seen.has(environment.id))
				throw new KantelError("invalid", `The environment ${environment.name} is named twice`);
			seen.add(environment.id);
		}
		return environments;
	}

	/** Refuses a sandbox's own variable that would hide a protected variable of its environments. */
	function refuseProtectedClashes(
		own: { readonly [name: string]: string },
		resolution: EnvironmentResolution,
		count: number,
	): void {
		const [name] = protectedClashes(own, resolution);
		if (name === undefined) return;
		const of =
			count > 1 ? `of the environment ${resolution.variables.get(name)?.environment.name}` : "of the environment";
		throw new KantelError("invalid", `${name} is a protected variable ${of}; leave it out of env`);
	}

	/** A sandbox's `environments`, in order, with what each gives it and whether its files and repositories are to come. */
	function sandboxEnvironmentsView(
		sandbox: StoredSandbox,
		environments: readonly StoredEnvironment[],
	): computeSchema.SandboxEnvironments {
		const resolution = resolved(environments);
		const { own } = envLayersOf(sandbox);
		// Pending: its own files or repositories, or a path a move gave it whose file isn't written yet.
		const pendingOf = (pieces: readonly ProvisionWork[]) =>
			new Set(
				pieces.flatMap((work) =>
					work.kind === "paths"
						? work.paths.map((path) => resolution.files.get(path)?.environment.id)
						: [work.environmentId],
				),
			);
		const work = sandbox.pendingProvision ?? [];
		const at = now();
		const pending = pendingOf(work);
		const underWay = pendingOf(work.filter((item) => !leftForNextStart(sandbox, item, at)));
		return {
			sandboxId: sandbox.id,
			environments: environments.map((environment) => ({
				id: environment.id,
				name: environment.name,
				shadowed: shadowedOf(environment, resolution, own, clonePath),
				pending: pending.has(environment.id),
				...(pending.has(environment.id) && !underWay.has(environment.id) ? { pendingUntilStart: true } : {}),
			})),
			...(resolution.gitSigning === undefined
				? {}
				: {
						gitSigning: {
							environmentId: resolution.gitSigning.environment.id,
							format: resolution.gitSigning.item.format,
							keyId: resolution.gitSigning.item.keyId,
							fingerprint: resolution.gitSigning.item.fingerprint,
							allowedEmails: [...resolution.gitSigning.item.allowedEmails],
						},
					}),
			...(rulesPending(backend, sandbox, hasPendingSigning(sandbox, environments)) ? { rulesPending: true } : {}),
		};
	}

	/** The event of one attached or detached, written with the change. */
	const changedBy = (how: { readonly attached: string } | { readonly detached: string }) =>
		saying((written) => [
			{ type: "sandbox.environments_changed", data: { ...how, environmentIds: [...environmentIdsOf(written)] } },
		]);

	/**
	 * Gives a sandbox the environments `change` makes of its own, then works its env out again from them as they are now
	 * (its own variables over them), and moves its egress and its protected values' version on. A running sandbox takes
	 * the change at once: its egress and protected values, its env (for new shells, where its host can), and an attached
	 * environment's secret files and repositories, set up in the background. A stopped one gets those when it next runs.
	 */
	async function changeSandboxEnvironments(
		sandbox: StoredSandbox,
		change: (ids: string[]) => string[],
		how: { attached: StoredEnvironment } | { detached: string },
	): Promise<computeSchema.SandboxEnvironments> {
		const before = environmentIdsOf(sandbox);
		const ids = change([...before]);
		if (ids.length > MAX_SANDBOX_ENVIRONMENTS) {
			throw new KantelError("invalid", `A sandbox has at most ${MAX_SANDBOX_ENVIRONMENTS} environments`);
		}
		const settled = ["running", "stopped", "paused", "error"];
		if (!settled.includes(sandbox.state)) throw new KantelError("conflict", `The sandbox is ${sandbox.state}`);
		/** Those it had and those it gets, as they are now, in one read. */
		const readAll = async () => {
			const read = await environmentsOf({ environmentIds: unique([...before, ...ids]) });
			const among = (wanted: readonly string[]) => wanted.flatMap((id) => read.find((each) => each.id === id) ?? []);
			return { had: among(before), environments: among(ids) };
		};
		// What it had says the version its host was last given: the new floor goes past it, so no fetch answers below what
		// it holds.
		const { had, environments } = await readAll();
		const given = secretsVersionOf(had, sandbox.secretsFloor) ?? 0;
		const hadSigning = signingVersionOf(had, sandbox.signingFloor);
		const resolution = resolved(environments);
		const signingTouched =
			hadSigning !== undefined ||
			had.some((environment) => environment.gitSigning !== undefined) ||
			resolution.gitSigning !== undefined;
		const attached = "attached" in how ? how.attached : undefined;
		const moved = attached !== undefined && before.includes(attached.id);
		// The set-up it needs, recorded with the change: a newly attached environment's files and repositories, and the
		// paths whose winning file another environment now has (a move). A detach needs none: what it wrote stays.
		const newly = attached !== undefined && !moved ? workFor(attached) : [];
		const repaths = changedWinners(resolved(had), resolution).filter(
			(path) => moved || resolution.files.get(path)?.environment.id !== attached?.id,
		);
		const work: ProvisionWork[] = [
			...newly,
			...(attached !== undefined && repaths.length > 0
				? [{ id: randomId("pw", 8), kind: "paths" as const, paths: repaths }]
				: []),
		];
		if (attached !== undefined) {
			refuseProtectedClashes(envLayersOf(sandbox).own, resolution, environments.length);
			const enforced = attached.grants.length > 0 || attached.variables.some((variable) => variable.protected);
			if (enforced) await requireEnforcing([sandbox]);
			if (attached.gitSigning !== undefined) await requireSigningCapable([sandbox]);
		}
		const attachOrDetach = (current: StoredSandbox): StoredSandbox => {
			if (!sameIds(environmentIdsOf(current), before)) {
				throw new KantelError("conflict", "The sandbox's environments changed meanwhile; try again");
			}
			if (!settled.includes(current.state)) throw new KantelError("conflict", `The sandbox is ${current.state}`);
			const envLayers = envLayersOf(current);
			const { env, placeholders } = composeEnv(envLayers, resolution, current.placeholders ?? {}, newPlaceholder);
			// Pending until a set-up has done it, running or not: if a stop gets there first, its next start does it.
			const kept =
				"detached" in how ? pendingWithout(current, how.detached).pendingProvision : current.pendingProvision;
			// Past its start too, by whichever gateway's clock: the sweep looks for set-up to take up by that.
			const revision = later(Math.max(current.egressRevision ?? 0, current.startedAt ?? 0));
			// Its repositories once its host has the rules it is given here, as a private one is cloned with a credential they
			// carry: those this call read, which the caller (who may run commands) authorised, by any gateway.
			const waits =
				attached === undefined || current.state !== "running"
					? {}
					: { waits: { revision, startedAt: current.startedAt, repos: attached.repos } };
			// Its files are written at once, by this gateway unless it goes first.
			const late = current.state === "running" ? { lateAt: now() + SET_UP_LEASE_MS } : {};
			const pending = [
				...(kept ?? []),
				...work.map((item) => ({ ...item, ...(item.kind === "repos" ? waits : late) })),
			];
			return {
				...current,
				...environmentFields(environments.map((environment) => environment.id)),
				pendingProvision: pending.length === 0 ? undefined : pending,
				env,
				envLayers,
				placeholders,
				// Past any version its host was given: it drops what it held, and fetches them again as they are now.
				secretsFloor: nextSecretsVersion(Math.max(given, current.secretsFloor ?? 0), now()),
				...(signingTouched
					? { signingFloor: nextSecretsVersion(Math.max(hadSigning ?? 0, current.signingFloor ?? 0), now()) }
					: {}),
				egressRevision: revision,
				envRevision: revision,
			};
		};
		const says = changedBy("attached" in how ? { attached: how.attached.id } : how);
		let changed = await patchSandbox(sandbox.id, attachOrDetach, undefined, says);
		if (changed === undefined) throw notFound("sandbox");
		// Read again now that it is written, which the two below need; then passed along.
		const written = await readAll();
		// Deleted while it was being attached, after the delete looked for its sandboxes: taken off again here, as the
		// delete would have, with the floor moved past what it may have given.
		const gone = attached !== undefined && !written.environments.some(({ id }) => id === attached.id);
		// One it had may have been changed on another gateway since it was read, and its host given that until this was
		// written: read again, as it can have been given nothing later.
		const since = secretsVersionOf(written.had, attached?.secretsVersion) ?? 0;
		if (gone || since >= (changed.secretsFloor ?? 0)) {
			const floor = nextSecretsVersion(Math.max(since, changed.secretsFloor ?? 0), now());
			const settle = (current: StoredSandbox): StoredSandbox => ({
				...current,
				...(gone
					? {
							...environmentFields(environmentIdsOf(current).filter((id) => id !== attached.id)),
							...pendingWithout(current, attached.id),
						}
					: {}),
				secretsFloor: Math.max(floor, current.secretsFloor ?? 0),
				...(gone && signingTouched
					? {
							signingFloor: nextSecretsVersion(
								Math.max(hadSigning ?? 0, attached.signingVersion ?? 0, current.signingFloor ?? 0),
								now(),
							),
						}
					: {}),
				egressRevision: later(current.egressRevision),
			});
			// Said even where the delete took it off first, which says nothing: what was said last is then how it is.
			changed = await patchSandbox(
				sandbox.id,
				settle,
				undefined,
				gone ? changedBy({ detached: attached.id }) : undefined,
			);
			if (changed === undefined) throw notFound("sandbox");
		}
		const done = changed;
		pushSecrets([done]);
		if (done.state === "running" && !gone && work.some(({ kind }) => kind !== "repos")) {
			keepGoing(
				track([done.id], () => provision(done.id)),
				"provision",
			);
		}
		const pushed = await pushedEgress(done, { signing: signingTouched });
		// The second write may have taken one off, or found others another change gave it since.
		const same = sameIds(environmentIdsOf(pushed), ids);
		return sandboxEnvironmentsView(pushed, same ? written.environments : await environmentsOf(pushed));
	}

	const handlers: SandboxEnvironments["handlers"] = {
		listSandboxEnvironments: async (principal, { params }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:read");
			return sandboxEnvironmentsView(sandbox, await environmentsOf(sandbox));
		},

		attachSandboxEnvironment: async (principal, { params, body }) => {
			// An environment's variables reach every command it runs, and its repositories are cloned with its env: as a
			// command it runs, so only for a caller that may run commands.
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "exec");
			const environment = await environmentIn(sandbox.accountId, body.environment);
			return changeSandboxEnvironments(
				sandbox,
				(ids) => {
					const others = ids.filter((id) => id !== environment.id);
					others.splice(Math.min(body.position ?? others.length, others.length), 0, environment.id);
					return others;
				},
				{ attached: environment },
			);
		},

		detachSandboxEnvironment: async (principal, { params }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "exec");
			if (!environmentIdsOf(sandbox).includes(params.environmentId)) throw notFound("environment on the sandbox");
			// Its deny grants are egress rules only an admin may change (as its grants and the sandbox's own are): taking
			// them off the sandbox needs that too.
			const environment = await store.environments.get(params.environmentId);
			if (environment?.grants.some((grant) => grant.action === "deny")) requireScope(principal, "account:admin", role);
			return changeSandboxEnvironments(sandbox, (ids) => ids.filter((id) => id !== params.environmentId), {
				detached: params.environmentId,
			});
		},
	};

	return {
		handlers,
		environmentsNamed,
		refuseProtectedClashes,

		async sandboxEnv(hostId, sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || !(await isServedBy(backend, hostId, sandbox))) return undefined;
			return { env: { ...sandbox.env } };
		},
	};
}
