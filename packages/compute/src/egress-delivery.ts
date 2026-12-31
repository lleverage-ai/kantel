/**
 * Changes to sandboxes' egress and Git signing, sent to the hosts they run on: numbered on each sandbox's record first,
 * then sent as they are when sent (`egress-resolution.ts`), and recorded as applied once the host has them. One that
 * doesn't arrive is left behind on the record, for the sweep to send again; a sandbox whose host can't enforce it is
 * stopped (`egress-enforcement.ts`).
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { BackendGitSigning, SandboxBackend } from "./backend.ts";
import { type EgressEnforcement, UNENFORCED, UNSUPPORTED_SIGNING } from "./egress-enforcement.ts";
import type { EgressResolver } from "./egress-resolution.ts";
import { nextSecretsVersion } from "./environment-forms.ts";
import { environmentIdsOf, signingVersionOf } from "./environment-resolution.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeStore, StoredEnvironment, StoredSandbox } from "./store.ts";
import type { GatewayWork } from "./work.ts";

type SandboxState = computeSchema.SandboxState;

/** How long after a host failed to take a sandbox's egress or Git signing it is sent again. */
const PUSH_AGAIN_MS = 10_000;

/**
 * The one answer to whether a sandbox's machine may be running: it runs, is starting or stopping, or is in `error`, which
 * says a step failed and not what its machine does (a pause whose snapshot failed leaves it running). A change to its
 * egress or its Git signing is marked on it in each.
 */
export const MAY_RUN_STATES: ReadonlySet<SandboxState> = new Set(["starting", "running", "stopping", "error"]);

/** An account's sandboxes in those states: the only ones read, as an account keeps many more that are stopped. */
export const liveIn = (store: Pick<ComputeStore, "sandboxes">, accountId: string): Promise<StoredSandbox[]> =>
	store.sandboxes.list({ accountId }, { state: [...MAY_RUN_STATES] });

/** Whether a sandbox's host is sent its Git signing now: a starting one's boot reconciles it before it runs. */
const takesSigning = ({ state, type }: Pick<StoredSandbox, "state" | "type">): boolean =>
	type === "microvm" && state !== "starting" && MAY_RUN_STATES.has(state);

/**
 * Whether a sandbox's host is sent its egress now: as its signing, but not while it stops, as a host refuses a stop from
 * before an egress it has. Should that stop leave its machine running, it is sent then.
 */
const takesEgress = ({ state }: Pick<StoredSandbox, "state">): boolean =>
	state !== "starting" && state !== "stopping" && MAY_RUN_STATES.has(state);

/** A sandbox in `error` its host doesn't have: no machine of it is left to hold what it had, and its next boot reads it. */
const goneFrom = (sandbox: Pick<StoredSandbox, "state">, error: unknown): boolean =>
	sandbox.state === "error" && error instanceof KantelError && error.code === "not_found";

export interface EgressDeliveryOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "later" | "patchSandbox" | "undeleted">;
	/** Asks the deployment to wake at a time, for an update to be sent again. */
	readonly wake: (at: number) => Promise<void>;
	readonly resolver: Pick<EgressResolver, "egressFor" | "environmentsOf" | "resolved" | "signingStateToken">;
	readonly enforcement: Pick<EgressEnforcement, "enforceStop" | "unenforceable">;
}

export interface EgressDelivery {
	// Changes, sent to the hosts of those of the sandboxes whose machine may be running.
	pushEgress(sandboxes: readonly StoredSandbox[]): void;
	pushSigning(sandboxes: readonly StoredSandbox[]): void;
	pushEnvironmentSigning(environment: Pick<StoredEnvironment, "id" | "accountId" | "signingVersion">): Promise<void>;
	deliverEgress(sandbox: StoredSandbox): Promise<void>;
	deliverSigning(sandbox: StoredSandbox): Promise<{ version: number; state: string } | undefined>;
	/** The sandboxes an update is on its way to from this gateway. */
	readonly delivering: { has(sandboxId: string): boolean };
	readonly deliveringSigning: { has(sandboxId: string): boolean };

	// The sandboxes an environment is in.
	sandboxesWith(
		environment: Pick<StoredEnvironment, "id" | "accountId">,
		account?: readonly StoredSandbox[],
	): Promise<StoredSandbox[]>;
	liveFrom(environment: Pick<StoredEnvironment, "id" | "accountId">): Promise<StoredSandbox[]>;
	shadowsProtected(environment: Pick<StoredEnvironment, "id" | "accountId">, name: string): Promise<boolean>;

	markSigningApplied(
		sandboxId: string,
		version: number | undefined,
		state: string | undefined,
	): Promise<StoredSandbox | undefined>;
}

export function createEgressDelivery(options: EgressDeliveryOptions): EgressDelivery {
	const { store, backend, now, wake } = options;
	const { keepGoing } = options.work;
	const { later, patchSandbox, undeleted } = options.records;
	const { egressFor, environmentsOf, resolved, signingStateToken } = options.resolver;
	const { enforceStop, unenforceable } = options.enforcement;

	/** Records that a sandbox's backend took its egress at `revision`: `egressApplied` only moves on. */
	const markApplied = (sandboxId: string, revision: number | undefined) =>
		revision === undefined
			? Promise.resolve(undefined)
			: patchSandbox(sandboxId, (current) =>
					(current.egressApplied ?? Number.NEGATIVE_INFINITY) >= revision
						? undefined
						: { ...current, egressApplied: revision },
				);

	/**
	 * Sends a sandbox (as just read) its egress as it is now, and records the revision once its backend has taken it.
	 * What its egress is made of is read after the sandbox, so the revision sent is never later than what was read with
	 * it. A failure leaves `egressApplied` behind, for the sweep to send again, but one that says its machine is gone. (A
	 * host that has it stopped takes it as it does a running one's.)
	 */
	async function deliverEgress(sandbox: StoredSandbox): Promise<void> {
		const update = backend.updateEgress?.bind(backend);
		if (update === undefined) return;
		const { egress } = await egressFor(sandbox.accountId, sandbox);
		await update(sandbox.id, egress, sandbox.egressRevision).catch((error: unknown) => {
			if (!goneFrom(sandbox, error)) throw error;
		});
		await markApplied(sandbox.id, sandbox.egressRevision);
	}

	/** A send a host failed at is tried again soon, by the sweep: until then its sandbox runs on what it had. */
	const againSoon = (error: unknown): never => {
		wake(now() + PUSH_AGAIN_MS).catch(() => undefined);
		throw error;
	};

	/** How many sends of each sandbox's egress are under way, by ID: the sweep leaves those sandboxes be. */
	const delivering = new Map<string, number>();

	/**
	 * Sends each sandbox whose machine may be running its egress as it is now, to the backend, where it can take it while
	 * the sandbox runs (`takesEgress`): the sandbox is read again first. One whose update fails (its host away) is sent
	 * again by the sweep, as it is then.
	 */
	const pushEgress = (sandboxes: readonly StoredSandbox[]) => {
		if (backend.updateEgress === undefined) return;
		for (const sandbox of sandboxes) {
			if (!takesEgress(sandbox)) continue;
			delivering.set(sandbox.id, (delivering.get(sandbox.id) ?? 0) + 1);
			const work = (async () => {
				const current = await store.sandboxes.get(sandbox.id);
				if (current === undefined || !takesEgress(current)) return;
				try {
					await deliverEgress(current);
				} catch (error) {
					if (!unenforceable(error)) throw error;
					// Its host can't enforce what its egress now holds (a grant written as it was placed on a host without the
					// feature): it doesn't run on without it. Stopped, its disk kept; it starts again only where it is enforced.
					await enforceStop(current.id, UNENFORCED, true, current);
				}
			})();
			keepGoing(
				work.catch(againSoon).finally(() => {
					const left = (delivering.get(sandbox.id) ?? 1) - 1;
					if (left > 0) delivering.set(sandbox.id, left);
					else delivering.delete(sandbox.id);
				}),
				"egress-delivery",
			);
		}
	};

	/**
	 * The sandboxes that have an environment, but deleted ones. Environments and their sandboxes share an account:
	 * `account`, the account's sandboxes as `undeleted` read them, when the caller has them already.
	 */
	const sandboxesWith = async (
		environment: Pick<StoredEnvironment, "id" | "accountId">,
		account?: readonly StoredSandbox[],
	) =>
		(account ?? (await undeleted({ accountId: environment.accountId }))).filter(
			(sandbox) => sandbox.state !== "deleted" && environmentIdsOf(sandbox).includes(environment.id),
		);

	/** The sandboxes with an environment that a change to its policy is for now (`MAY_RUN_STATES`). */
	const liveFrom = async (environment: Pick<StoredEnvironment, "id" | "accountId">) =>
		sandboxesWith(environment, await liveIn(store, environment.accountId));

	/**
	 * Whether a variable of this name in an environment decides which protected value a running sandbox's placeholder
	 * stands for: one with other environments has a placeholder of the name, so the variable shadows (or shadowed) one.
	 */
	const shadowsProtected = async (environment: Pick<StoredEnvironment, "id" | "accountId">, name: string) =>
		(await liveFrom(environment)).some(
			(sandbox) => environmentIdsOf(sandbox).length > 1 && Object.hasOwn(sandbox.placeholders ?? {}, name),
		);

	/** Records that a sandbox's backend took its signing config at `version` / `state`: `signingApplied` only moves on. */
	const markSigningApplied = (sandboxId: string, version: number | undefined, state: string | undefined) =>
		version === undefined
			? Promise.resolve(undefined)
			: patchSandbox(sandboxId, (current) => {
					const applied = current.signingApplied ?? Number.NEGATIVE_INFINITY;
					if (applied > version) return undefined;
					const nextState = state === undefined || state === "" ? undefined : state;
					if (applied === version && current.signingAppliedState === nextState) return undefined;
					return { ...current, signingApplied: version, signingAppliedState: nextState };
				});

	/**
	 * Sends a live (or booting) microVM its current host-side Git signing config (or null to clear), and records
	 * `signingApplied` and `signingAppliedState` only once the host acknowledges it. A failure leaves them behind the
	 * committed policy so the sweep retries once the host is reachable again.
	 */
	async function deliverSigning(sandbox: StoredSandbox): Promise<{ version: number; state: string } | undefined> {
		if (sandbox.type !== "microvm") return undefined;
		const update = backend.updateSigning?.bind(backend);
		if (update === undefined) return undefined;
		let current = sandbox;
		let environments = await environmentsOf(current);
		let resolution = resolved(environments);
		let winner = resolution.gitSigning;
		let resolvedVersion = signingVersionOf(environments, current.signingFloor);
		let state = signingStateToken(environments, current.signingFloor);
		const appliedState = current.signingAppliedState ?? "";
		if (winner === undefined && resolvedVersion === undefined && appliedState === "") return undefined;
		// If committed signing inputs changed (e.g. a key or environment deletion committed before `signingFloor` was
		// written, or a lower-versioned attached environment changed under a higher-versioned one) without producing a
		// version strictly past what the host last acknowledged, raise `signingFloor` first so the host rejects older
		// in-flight `signing.fetch` responses and serves this version on any subsequent fetch.
		if (
			state !== appliedState &&
			(resolvedVersion === undefined || resolvedVersion <= (current.signingApplied ?? Number.NEGATIVE_INFINITY))
		) {
			const floor = nextSecretsVersion(
				Math.max(resolvedVersion ?? 0, current.signingApplied ?? 0, current.signingFloor ?? 0),
				now(),
			);
			const bumped = await patchSandbox(current.id, (latest) => ({
				...latest,
				signingFloor: Math.max(floor, latest.signingFloor ?? 0),
			}));
			if (bumped === undefined) return undefined;
			current = bumped;
			environments = await environmentsOf(current);
			resolution = resolved(environments);
			winner = resolution.gitSigning;
			resolvedVersion = signingVersionOf(environments, current.signingFloor);
			state = signingStateToken(environments, current.signingFloor);
		}
		const version = resolvedVersion ?? now();
		const signing: BackendGitSigning | null =
			winner === undefined
				? null
				: {
						format: winner.item.format,
						keyId: winner.item.keyId,
						fingerprint: winner.item.fingerprint,
						publicKey: winner.item.publicKey,
						version,
					};
		try {
			await update(current.id, signing, version);
		} catch (error) {
			if (!goneFrom(current, error)) throw error;
		}
		await markSigningApplied(current.id, version, state);
		return { version, state };
	}

	/** How many sends of each sandbox's Git signing config are under way, by ID: the sweep leaves those sandboxes be. */
	const deliveringSigning = new Map<string, number>();

	const pushSigning = (sandboxes: readonly StoredSandbox[]) => {
		if (backend.updateSigning === undefined) return;
		for (const sandbox of sandboxes) {
			if (!takesSigning(sandbox)) continue;
			deliveringSigning.set(sandbox.id, (deliveringSigning.get(sandbox.id) ?? 0) + 1);
			const work = (async () => {
				const current = await store.sandboxes.get(sandbox.id);
				if (current === undefined || !takesSigning(current)) return;
				try {
					await deliverSigning(current);
				} catch (error) {
					if (!unenforceable(error)) throw error;
					// Its host doesn't support host-side Git signing: don't leave a running VM pretending signing applied.
					if (current.state !== "stopping") await enforceStop(current.id, UNSUPPORTED_SIGNING, true, current);
				}
			})();
			keepGoing(
				work.catch(againSoon).finally(() => {
					const left = (deliveringSigning.get(sandbox.id) ?? 1) - 1;
					if (left > 0) deliveringSigning.set(sandbox.id, left);
					else deliveringSigning.delete(sandbox.id);
				}),
				"signing-delivery",
			);
		}
	};

	/** Moves every potentially live or booting sandbox of `environment` past its previous signing version and pushes to hosts. */
	async function pushEnvironmentSigning(
		environment: Pick<StoredEnvironment, "id" | "accountId" | "signingVersion">,
	): Promise<void> {
		const live = await liveFrom(environment);
		const bumped = (
			await Promise.all(
				live.map(async (sandbox) => {
					const currentVersion = signingVersionOf(await environmentsOf(sandbox), sandbox.signingFloor) ?? 0;
					const floor = nextSecretsVersion(Math.max(currentVersion, environment.signingVersion ?? 0), now());
					return patchSandbox(sandbox.id, (current) => ({
						...current,
						signingFloor: Math.max(floor, current.signingFloor ?? 0),
						egressRevision: later(current.egressRevision),
					}));
				}),
			)
		).filter((sandbox): sandbox is StoredSandbox => sandbox !== undefined);
		pushSigning(bumped);
	}

	return {
		pushEgress,
		pushSigning,
		pushEnvironmentSigning,
		deliverEgress,
		deliverSigning,
		delivering,
		deliveringSigning,
		sandboxesWith,
		liveFrom,
		shadowsProtected,
		markSigningApplied,
	};
}
