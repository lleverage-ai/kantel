/**
 * Changes to sandboxes' egress, env and Git signing, sent to the hosts they run on: numbered on each sandbox's record
 * first, then sent as they are when sent (`egress-resolution.ts`), and recorded as applied once the host has them. One that
 * doesn't arrive is left behind on the record, for the sweep to send again; a sandbox whose host can't enforce it is
 * stopped (`egress-enforcement.ts`).
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { BackendGitSigning, SandboxBackend } from "../backend.ts";
import { NEVER } from "../due.ts";
import { nextSecretsVersion } from "../environments/environment-forms.ts";
import { environmentIdsOf, signingVersionOf } from "../environments/environment-resolution.ts";
import { WAITING_SWEPT_MS, waitingDue, withClaims } from "../environments/waiting-clones.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { ComputeStore, StoredEnvironment, StoredSandbox } from "../store.ts";
import { createLanes, randomId } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { type EgressEnforcement, UNENFORCED, UNSUPPORTED_SIGNING } from "./egress-enforcement.ts";
import type { EgressResolver } from "./egress-resolution.ts";

type SandboxState = computeSchema.SandboxState;

/** How long after a host failed to take a sandbox's egress or Git signing it is sent again. */
const PUSH_AGAIN_MS = 10_000;

/**
 * How long a call that changes one sandbox's egress waits for its host to have it. A host that is there takes
 * milliseconds, or the time its guest takes to trust a new certificate; past this it is slow or away, and the caller is
 * told so rather than kept.
 */
const TAKEN_WITHIN_MS = 2_000;

/**
 * How many sandboxes of an account are marked at once, and how many sends a host is given at once: until it has each, not
 * until that one's guest does, which takes as long as the guest likes. A host that can't say when it has one is waited for.
 */
const AT_ONCE = 8;

/**
 * The one answer to whether a sandbox's machine may be running, `error` and `deleting` included, as either says a step
 * failed or is under way and not what its machine does; and, in each such state, what its host is sent at once. A change
 * to its egress or its Git signing is marked on it in all of them, and is sent once it is in a state that says so.
 */
const SENT_AT_ONCE: { readonly [state in SandboxState]?: readonly ("egress" | "signing")[] } = {
	running: ["egress", "signing"],
	error: ["egress", "signing"],
	// Not its egress, as a host refuses a stop from before an egress it has.
	stopping: ["signing"],
	// Its boot reconciles both before it runs.
	starting: [],
	// As a stop's. Should its delete fail and leave it in `error`, both are sent then.
	deleting: [],
};
export const MAY_RUN_STATES: ReadonlySet<SandboxState> = new Set(Object.keys(SENT_AT_ONCE) as SandboxState[]);

/** An account's sandboxes in those states: the only ones read, as an account keeps many more that are stopped. */
export const liveIn = (store: Pick<ComputeStore, "sandboxes">, accountId: string): Promise<StoredSandbox[]> =>
	store.sandboxes.list({ accountId }, { state: [...MAY_RUN_STATES] });

/** Whether a sandbox's egress has changed since the last its host is known to have taken. */
export const egressBehind = ({
	egressRevision,
	egressApplied,
}: Pick<StoredSandbox, "egressRevision" | "egressApplied">): boolean =>
	egressRevision !== undefined && (egressApplied ?? Number.NEGATIVE_INFINITY) < egressRevision;

/**
 * Whether its env has changed since the last its host is known to have: every change of it moves its egress on too, and
 * is applied with that. Not of one that starts, as every boot takes its env along.
 */
const envBehind = ({
	state,
	envRevision,
	egressApplied,
}: Pick<StoredSandbox, "state" | "envRevision" | "egressApplied">): boolean =>
	state !== "starting" && envRevision !== undefined && (egressApplied ?? Number.NEGATIVE_INFINITY) < envRevision;

const takesEgress = ({ state }: StoredSandbox): boolean => SENT_AT_ONCE[state]?.includes("egress") === true;
const takesSigning = ({ state, type }: StoredSandbox): boolean =>
	type === "microvm" && SENT_AT_ONCE[state]?.includes("signing") === true;
/**
 * Whether a sandbox may be going by earlier rules than its latest, which its host is being sent: what the API answers as
 * `pending` with its egress and, with whether its signing is behind (`hasPendingSigning`), as `rulesPending` with its
 * environments. Not one with no host, as a create that couldn't be placed leaves it: its next boot reads them.
 */
export const rulesPending = (
	backend: Pick<SandboxBackend, "policyUpdates">,
	sandbox: StoredSandbox,
	signingBehind = false,
): boolean =>
	backend.policyUpdates !== undefined &&
	sandbox.hostId !== undefined &&
	((takesEgress(sandbox) && egressBehind(sandbox)) || (takesSigning(sandbox) && signingBehind));

const noSuchSandbox = (error: unknown): boolean => error instanceof KantelError && error.code === "not_found";

/** A sandbox in `error` its host doesn't have: no machine of it is left to hold what it had, and its next boot reads it. */
const goneFrom = (sandbox: Pick<StoredSandbox, "state">, error: unknown): boolean =>
	sandbox.state === "error" && noSuchSandbox(error);

export interface EgressDeliveryOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "atMost" | "closed" | "keepGoing">;
	readonly records: Pick<SandboxRecords, "later" | "patchSandbox">;
	/** Asks the deployment to wake at a time, for an update to be sent again. */
	readonly wake: (at: number) => Promise<void>;
	readonly resolver: Pick<EgressResolver, "egressFor" | "environmentsOf" | "resolved" | "signingStateToken">;
	readonly enforcement: Pick<EgressEnforcement, "enforceStop" | "unenforceable">;
}

/** Makes the clones that waited for the rules a sandbox's host now has (`EgressDelivery.whenHeld`). */
export type RulesHeld = (sandboxId: string, how: { readonly by: string; readonly trusts?: number }) => void;

export interface EgressDelivery {
	// Changes, sent to the hosts of those of the sandboxes whose machine may be running.
	pushEgress(sandboxes: readonly StoredSandbox[]): void;
	pushSigning(sandboxes: readonly StoredSandbox[]): void;
	/**
	 * `pushEgress` for the one sandbox a call changed (its env too, and with `signing`, its Git signing), waiting a while for its host
	 * to have it (`TAKEN_WITHIN_MS`). Answers the sandbox with what its host has; what it hasn't is still on its way.
	 */
	pushedEgress(sandbox: StoredSandbox, how?: { readonly signing?: boolean }): Promise<StoredSandbox>;
	/**
	 * Has `setUp` called whenever this gateway has given a sandbox's host the rules its clones wait for
	 * (`waiting-clones.ts`), which are claimed as `by`. `trusts`: the revision its guest is heard to trust the
	 * certificates of; none where it may not yet, as its host has the rules and sees to that.
	 */
	whenHeld(setUp: RulesHeld): void;
	/** Has the hosts of those that run drop the protected values they hold, for the ones of each one's `secretsFloor`. */
	pushSecrets(sandboxes: readonly StoredSandbox[]): void;
	pushEnvironmentSigning(environment: Pick<StoredEnvironment, "id" | "accountId" | "signingVersion">): Promise<void>;
	/** `taken`: called once the host has it, its guest perhaps not yet, and that is recorded. */
	deliverEgress(sandbox: StoredSandbox, taken?: () => void): Promise<void>;
	deliverSigning(sandbox: StoredSandbox, taken?: () => void): Promise<{ version: number; state: string } | undefined>;
	/** Marks each of an account's sandboxes with a change, a few at a time, and answers those written. */
	markEach(
		sandboxes: readonly StoredSandbox[],
		mark: (sandbox: StoredSandbox) => Promise<StoredSandbox | undefined>,
	): Promise<StoredSandbox[]>;
	/** The sandboxes an update is on its way to from this gateway, or waits its turn for. */
	readonly delivering: { has(sandboxId: string): boolean };
	readonly deliveringSigning: { has(sandboxId: string): boolean };

	// The sandboxes an environment is in.
	liveFrom(environment: Pick<StoredEnvironment, "id" | "accountId">): Promise<StoredSandbox[]>;

	markSigningApplied(
		sandboxId: string,
		version: number | undefined,
		state: string | undefined,
	): Promise<StoredSandbox | undefined>;
}

export function createEgressDelivery(options: EgressDeliveryOptions): EgressDelivery {
	const { store, backend, now, wake } = options;
	const { atMost, closed, keepGoing } = options.work;
	const { later, patchSandbox } = options.records;
	const { egressFor, environmentsOf, resolved, signingStateToken } = options.resolver;
	const { enforceStop, unenforceable } = options.enforcement;

	const inLane = createLanes(AT_ONCE);

	const markEach: EgressDelivery["markEach"] = async (sandboxes, mark) => {
		const marked = await Promise.all(
			sandboxes.map((sandbox) => inLane(`account ${sandbox.accountId}`, () => mark(sandbox))),
		);
		return marked.filter((sandbox): sandbox is StoredSandbox => sandbox !== undefined);
	};

	/**
	 * Sends a sandbox's host something in its turn, so that a host slow to answer holds up only its own sandboxes'. What
	 * hasn't had its turn as this gateway closes is left to the sweep.
	 */
	const toHostOf = <T>(sandbox: StoredSandbox, send: () => Promise<T>): Promise<T | undefined> =>
		inLane(`host ${sandbox.hostId ?? ""}`, async () => (closed.aborted ? undefined : send()));

	let setUp: RulesHeld = () => undefined;

	/** Whether a sandbox has clones that wait for its host to have its rules. */
	const clonesWait = (sandbox: StoredSandbox): boolean => waitingDue(sandbox) !== NEVER;

	/**
	 * Records that a sandbox's backend took its egress at `revision`: `egressApplied` only moves on. The clones that waited
	 * for it are claimed as `by` in the same write, so no other gateway makes them before this one's guest answers.
	 */
	const markApplied = (sandboxId: string, revision: number | undefined, by: string) =>
		revision === undefined
			? Promise.resolve(undefined)
			: patchSandbox(sandboxId, (current) =>
					(current.egressApplied ?? Number.NEGATIVE_INFINITY) >= revision
						? undefined
						: {
								...current,
								...(clonesWait(current) ? withClaims(current, { by, at: now(), revision }) : {}),
								egressApplied: revision,
							},
				);

	/**
	 * Gives a sandbox's host its env, until that host has it, its guest perhaps not yet: a host that says so sees to the
	 * rest. It applies the env Kantel has as it takes this (`sandboxEnv`, over its link), not the one sent, so however late
	 * one lands it never puts an older env back. A host that can't change an env has the next boot's.
	 */
	const giveEnv = (sandbox: StoredSandbox): Promise<void> =>
		new Promise((had, failed) => {
			backend.updateEnv(sandbox.id, sandbox.env, had).then(had, (error: unknown) => {
				if (unenforceable(error) || goneFrom(sandbox, error)) had();
				else failed(error);
			});
		});

	/**
	 * Sends a sandbox (as just read) its egress as it is now, and its env where its host is behind on it, and records the
	 * revision once its backend has taken both, which it may say before its answer: the rules are in force then, and the
	 * rest is the host's to see to.
	 * What its egress is made of is read after the sandbox, so the revision sent is never later than what was read with
	 * it. A failure leaves `egressApplied` behind, for the sweep to send again, but one that says its machine is gone. (A
	 * host that has it stopped takes it as it does a running one's.)
	 *
	 * One with clones that wait for it is numbered anew where it changed a while ago (its host was away): the sweep looks
	 * for clones whose gateway went only for so long after a change (`WAITING_SWEPT_MS`). Only in the run it was read in:
	 * a stop that has begun since goes by the revision it read, and its host refuses one older than it has.
	 */
	async function deliverEgress(read: StoredSandbox, taken: () => void = () => undefined): Promise<void> {
		const updates = backend.policyUpdates;
		if (updates === undefined) return;
		const old = (read.egressRevision ?? 0) < now() - WAITING_SWEPT_MS / 2;
		const numbered =
			old && clonesWait(read)
				? await patchSandbox(read.id, (current) =>
						current.state === read.state && current.startedAt === read.startedAt
							? { ...current, egressRevision: later(current.egressRevision) }
							: undefined,
					)
				: undefined;
		const sandbox = numbered ?? read;
		const by = randomId("psu");
		const { egress } = await egressFor(sandbox.accountId, sandbox);
		const env = envBehind(sandbox) ? giveEnv(sandbox) : Promise.resolve();
		// Its failure is thrown below, after the egress's own.
		env.catch(() => undefined);
		const mark = () => markApplied(sandbox.id, sandbox.egressRevision, by);
		// Whether it was recorded early: one that couldn't be then is once it is answered.
		let recorded = Promise.resolve(false);
		const early = () => {
			recorded = env.then(mark).then(
				() => true,
				() => false,
			);
			void recorded.then((done) => done && taken());
		};
		await updates.egress(sandbox.id, egress, sandbox.egressRevision, early).catch(async (error: unknown) => {
			if (goneFrom(sandbox, error)) return;
			// Recorded, so it isn't sent again: this is the last heard of it.
			if ((await recorded) && clonesWait(sandbox)) setUp(sandbox.id, { by });
			throw error;
		});
		await env;
		if (!(await recorded)) await mark();
		if (clonesWait(sandbox)) setUp(sandbox.id, { by, trusts: sandbox.egressRevision });
	}

	/** A send a host failed at is tried again soon, by the sweep: until then its sandbox runs on what it had. */
	const againSoon = (error: unknown): never => {
		wake(now() + PUSH_AGAIN_MS).catch(() => undefined);
		throw error;
	};

	/** A sandbox's send: whether its host has it now, and whether it took all of it, never rejecting. */
	interface Push {
		had: boolean;
		readonly answered: Promise<boolean>;
	}

	/**
	 * One kind of update on its way to hosts: `push` sends each sandbox that `takes` it now what it is then, each read
	 * again as its turn comes. One whose send fails (its host away) is sent again by the sweep, as it is then. `settles`:
	 * one its host has is done with, though its guest hasn't taken it yet: the host sees to that.
	 */
	function sender(
		name: string,
		takes: (sandbox: StoredSandbox) => boolean,
		deliver: (sandbox: StoredSandbox, taken: () => void) => Promise<unknown>,
		{ unsupported, settles }: { readonly unsupported: string; readonly settles: boolean },
	) {
		/** How many sends of each sandbox's are waiting or under way, by ID: the sweep leaves those sandboxes be. */
		const delivering = new Map<string, number>();
		/** The sends that haven't had their turn, which will send any change made until then too. */
		const waiting = new Map<string, Push>();
		/** Whether its host took it, or the sandbox where its host can't take what it was sent. */
		const send = async ({ id }: StoredSandbox, taken: () => void): Promise<StoredSandbox | boolean> => {
			waiting.delete(id);
			const current = await store.sandboxes.get(id);
			if (current === undefined || !takes(current)) return false;
			try {
				await deliver(current, taken);
				return true;
			} catch (error) {
				if (unenforceable(error)) return current;
				// Deleted or stopped as it was sent: no machine of it is left that goes by what it had.
				if (!noSuchSandbox(error)) throw error;
				const left = await store.sandboxes.get(id);
				if (left !== undefined && takes(left)) throw error;
				return false;
			}
		};
		/** Sends a sandbox's host what it is now, in the background. */
		const push = (sandbox: StoredSandbox): Push => {
			const { id } = sandbox;
			if (!takes(sandbox)) return { had: false, answered: Promise.resolve(false) };
			const due = waiting.get(id);
			if (due !== undefined) return due;
			delivering.set(id, (delivering.get(id) ?? 0) + 1);
			let counted = true;
			const delivered = () => {
				if (!counted) return;
				counted = false;
				const left = (delivering.get(id) ?? 1) - 1;
				if (left > 0) delivering.set(id, left);
				else delivering.delete(id);
			};
			const work = async () => {
				// Its turn is over once its host has it: what is left is its own guest's, which no other sandbox waits for.
				const turn = await toHostOf(
					sandbox,
					() =>
						new Promise<{ readonly answer: Promise<StoredSandbox | boolean> }>((done) => {
							const over = () => done({ answer });
							const answer = send(sandbox, () => {
								if (settles) {
									sent.had = true;
									delivered();
								}
								over();
							});
							answer.then(over, over);
						}),
				);
				const answer = await turn?.answer;
				if (answer === undefined || typeof answer === "boolean") {
					sent.had ||= answer === true;
					return answer === true;
				}
				// Its host can't enforce what its egress now holds (a grant written as it was placed on a host without the
				// feature), or sign: it doesn't run on without it. Stopped, its disk kept; it starts again only where it is
				// enforced. After its turn, as a stop saves that disk.
				if (answer.state !== "stopping") await enforceStop(answer, { reason: unsupported, wait: true });
				return false;
			};
			// Begun once it is in `waiting`, which its turn, at once in a free lane, takes it out of.
			const working = Promise.resolve().then(work).catch(againSoon).finally(delivered);
			keepGoing(working, name);
			const sent: Push = { had: false, answered: working.catch(() => false) };
			waiting.set(id, sent);
			return sent;
		};
		return { push, delivering };
	}

	/** The sandboxes with an environment that a change to its policy is for now (`MAY_RUN_STATES`). */
	const liveFrom = async (environment: Pick<StoredEnvironment, "id" | "accountId">) =>
		(await liveIn(store, environment.accountId)).filter(
			(sandbox) => sandbox.state !== "deleted" && environmentIdsOf(sandbox).includes(environment.id),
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
	async function deliverSigning(
		sandbox: StoredSandbox,
		taken?: () => void,
	): Promise<{ version: number; state: string } | undefined> {
		if (sandbox.type !== "microvm") return undefined;
		const updates = backend.policyUpdates;
		if (updates === undefined) return undefined;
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
			await updates.signing(current.id, signing, version, taken);
		} catch (error) {
			if (!goneFrom(current, error)) throw error;
		}
		await markSigningApplied(current.id, version, state);
		return { version, state };
	}

	const egress = sender("egress-delivery", takesEgress, deliverEgress, {
		unsupported: UNENFORCED,
		settles: true,
	});
	const signing = sender("signing-delivery", takesSigning, deliverSigning, {
		unsupported: UNSUPPORTED_SIGNING,
		settles: false,
	});
	const pushEgress = (sandboxes: readonly StoredSandbox[]) => {
		if (backend.policyUpdates !== undefined) for (const sandbox of sandboxes) void egress.push(sandbox);
	};
	const pushSigning = (sandboxes: readonly StoredSandbox[]) => {
		if (backend.policyUpdates !== undefined) for (const sandbox of sandboxes) void signing.push(sandbox);
	};
	const pushedEgress: EgressDelivery["pushedEgress"] = async (sandbox, how) => {
		if (backend.policyUpdates === undefined) {
			// Its env is all such a backend (the stub) takes while it runs.
			if (takesEgress(sandbox) && envBehind(sandbox)) await giveEnv(sandbox).catch(() => undefined);
			if (clonesWait(sandbox)) setUp(sandbox.id, { by: randomId("psu"), trusts: sandbox.egressRevision });
			return sandbox;
		}
		const signs = how?.signing === true;
		const sent = egress.push(sandbox);
		const signed = signs ? signing.push(sandbox).answered : undefined;
		// For its guest too, as a request to a host newly intercepted fails until that trusts the certificate.
		await atMost(Promise.all([sent.answered, signed]), TAKEN_WITHIN_MS);
		const held = sent.had ? { ...sandbox, egressApplied: sandbox.egressRevision } : sandbox;
		// What its host has of its signing, and the floor that was sent with it, are only on the record.
		const latest = signs ? await store.sandboxes.get(sandbox.id) : undefined;
		if (latest === undefined) return held;
		const { signingFloor, signingApplied, signingAppliedState } = latest;
		return { ...held, signingFloor, signingApplied, signingAppliedState };
	};

	const pushSecrets = (sandboxes: readonly StoredSandbox[]) => {
		const updates = backend.policyUpdates;
		if (updates === undefined) return;
		for (const sandbox of sandboxes) {
			const { id, secretsFloor, state } = sandbox;
			if (state !== "running" || secretsFloor === undefined) continue;
			keepGoing(
				toHostOf(sandbox, () => updates.secrets(id, secretsFloor)),
				"secrets-delivery",
			);
		}
	};

	/**
	 * Moves every potentially live or booting microVM of `environment` past its previous signing version and pushes to hosts,
	 * an isolate being made one included. Its egress is as it was: hosts order a signing key by its own version, and a boot
	 * tells by `signingFloor` that its machine lacks one.
	 */
	async function pushEnvironmentSigning(
		environment: Pick<StoredEnvironment, "id" | "accountId" | "signingVersion">,
	): Promise<void> {
		const signers = (await liveFrom(environment)).filter(
			({ type, upgrading }) => type === "microvm" || upgrading !== undefined,
		);
		const bumped = await markEach(signers, async (sandbox) => {
			const currentVersion = signingVersionOf(await environmentsOf(sandbox), sandbox.signingFloor) ?? 0;
			const floor = nextSecretsVersion(Math.max(currentVersion, environment.signingVersion ?? 0), now());
			return patchSandbox(sandbox.id, (current) => ({
				...current,
				signingFloor: Math.max(floor, current.signingFloor ?? 0),
			}));
		});
		pushSigning(bumped);
	}

	return {
		pushEgress,
		pushSigning,
		pushedEgress,
		whenHeld: (then) => {
			setUp = then;
		},
		pushSecrets,
		pushEnvironmentSigning,
		markEach,
		deliverEgress,
		deliverSigning,
		delivering: egress.delivering,
		deliveringSigning: signing.delivering,
		liveFrom,
		markSigningApplied,
	};
}
