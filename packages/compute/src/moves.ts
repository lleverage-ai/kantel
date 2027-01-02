/**
 * Moving a sandbox to another host in its pool: its dry run, the move itself (planned, begun, sent and committed), what
 * puts the sandbox back where it was, and the settling of a move whose gateway has gone quiet. The backend copies it and
 * starts it there (`BackendMoves.move`); what its record says meanwhile (`moving`) is written here, as
 * `move-outcomes.ts` decides.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError, placementError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import type { AccountFence } from "./accounts/account-fence.ts";
import type { Principal } from "./auth.ts";
import {
	isUpgradeOutcomeUnknown,
	type MoveMemory,
	type MoveStopping,
	type Placement,
	type SandboxBackend,
} from "./backend.ts";
import { type Boots, portsOf, sizingOf } from "./boots.ts";
import { movesOf } from "./capabilities.ts";
import type { SandboxClaim, SandboxClaims } from "./claims.ts";
import type { Commands } from "./commands/commands.ts";
import type { Egress } from "./egress/egress.ts";
import type { EnvironmentSetup } from "./environments/environment-setup.ts";
import { MOVED_ELSEWHERE } from "./hosts/evacuation-outcomes.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import { pooled } from "./hosts/pools.ts";
import type { Idempotency } from "./idempotency.ts";
import { backendMounts } from "./mounts/mount-statuses.ts";
import {
	failedMoveOutcome,
	hostRevoked,
	moveBegun,
	movedMemory,
	movedTo,
	startedAgain,
	stoppedForMove,
	undoneMove,
} from "./move-outcomes.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import { randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type MemberRole = computeSchema.MemberRole;

export const movingConflict = () =>
	new KantelError("conflict", "The sandbox is moving to another host; try again once the move ends");

/**
 * Refuses a sandbox that can't move to another host as it is: not a microVM, moving or upgrading already, not
 * running, stopped or paused, kept to its host by its create, or not on a host yet.
 */
function requireMovable(current: StoredSandbox): void {
	if (current.type !== "microvm") throw new KantelError("not_supported", "Only a microVM moves to another host");
	if (current.moving !== undefined || current.upgrading !== undefined) {
		throw new KantelError("conflict", "The sandbox is being moved or upgraded already");
	}
	if (current.state !== "stopped" && current.state !== "paused" && current.state !== "running") {
		throw new KantelError(
			"conflict",
			`The sandbox is ${current.state}: only a running, stopped or paused sandbox moves to another host`,
		);
	}
	if (current.hostPin !== undefined) {
		throw new KantelError(
			"conflict",
			"The sandbox is kept to its host (its create named the host), so it doesn't move",
		);
	}
	if (current.hostId === undefined)
		throw new KantelError("conflict", "The sandbox isn't on a host yet; start it instead");
}

export interface MovesOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing" | "track">;
	readonly records: Pick<
		SandboxRecords,
		"droppedMemory" | "later" | "mustGetSandbox" | "patchSandbox" | "transition" | "withState"
	>;
	readonly claims: SandboxClaims;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "mayShare" | "poolOfSandbox" | "requireHosts">;
	readonly access: Pick<SandboxAccess, "sandboxFor" | "settledFor">;
	readonly fence: Pick<AccountFence, "holdAccount">;
	readonly egress: Pick<Egress, "backendEgressOf" | "bootEgressFor" | "egressFor">;
	readonly commands: Pick<Commands, "killCommandsOf" | "reconciledCommands" | "sendPendingKills">;
	readonly boots: Pick<Boots, "boot">;
	readonly environmentSetup: EnvironmentSetup;
	readonly once: Idempotency["once"];
	/** The sandbox as the API answers it to a caller. */
	readonly sandboxView: (sandbox: StoredSandbox, principal: Principal) => Promise<computeSchema.Sandbox>;
}

/** A move nothing refuses: its sandbox as it was read, the hosts it may go to, and what was asked. */
interface PlannedMove extends Pick<computeSchema.MoveSandboxBody, "hostId"> {
	readonly current: StoredSandbox;
	readonly hosts: readonly string[];
	readonly keepMemory: boolean;
	/** An evacuation's: only off this host. */
	readonly from: string | undefined;
}

/** A move begun: its operation, the record as that left it, and this gateway's claim on it. */
interface BegunMove {
	readonly operationId: string;
	readonly starting: StoredSandbox;
	readonly claim: SandboxClaim;
}

/** Who asked for a move. */
interface Mover {
	readonly principal: Principal;
	readonly role: MemberRole;
}

type SentEgress = Awaited<ReturnType<Egress["egressFor"]>>;

export interface Moves {
	readonly handlers: Pick<RouteHandlers<SignedInComputeRoutes, Principal>, "moveSandbox" | "planSandboxMove">;
	/** `POST /sandboxes/{id}/move`. `from`: an evacuation's move, only off that host. */
	moveToHost(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.MoveSandboxBody,
		from?: string,
	): Promise<StoredSandbox>;
	/** `GET /sandboxes/{id}/move`: the hosts it may move to, and what a move to each does with its memory. */
	planMoveOf(principal: Principal, role: MemberRole, sandboxId: string): Promise<computeSchema.SandboxMovePlan>;
	/** Settles a move whose gateway has gone quiet with its backend: published, or put back. */
	settleStuckMove(sandbox: StoredSandbox): Promise<void>;
}

export function createMoves(options: MovesOptions): Moves {
	const { store, backend, now, claims, once, sandboxView } = options;
	const { keepGoing, track } = options.work;
	const { droppedMemory, later, mustGetSandbox, patchSandbox, transition, withState } = options.records;
	const { ensureHosts, mayShare, poolOfSandbox, requireHosts } = options.hosts;
	const { sandboxFor, settledFor } = options.access;
	const { holdAccount } = options.fence;
	const { backendEgressOf, bootEgressFor, egressFor } = options.egress;
	const { killCommandsOf, reconciledCommands, sendPendingKills } = options.commands;
	const { boot } = options.boots;
	const { provision, provisionedAgain, requireSetupScope } = options.environmentSetup;

	/**
	 * The hosts a sandbox may move to, as a start would choose them: its labels and its pool kept (it never leaves its
	 * pool), its own host among them, which its backend leaves out.
	 */
	async function moveHostsOf(principal: Principal, current: StoredSandbox): Promise<readonly string[]> {
		return requireHosts(await ensureHosts(), {
			accountId: current.accountId,
			type: "microvm",
			labels: current.hostLabels,
			affine: current.hostId === undefined ? [] : [current.hostId],
			shared: await mayShare(principal),
			pool: await poolOfSandbox(current),
		});
	}

	/**
	 * A move's dry run (`GET /sandboxes/{id}/move`): each host it may move to now, whether a move there keeps its memory
	 * (and why not) and the pause it takes. Refused as the move would be; nothing changes. None for a caller who may not
	 * know its host, as its view leaves its host out.
	 */
	async function planMoveOf(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
	): Promise<computeSchema.SandboxMovePlan> {
		const current = await settledFor(principal, sandboxId, "sandboxes:write");
		const moves = movesOf(backend);
		requireMovable(current);
		requireSetupScope(principal, role, current);
		const hosts = await moveHostsOf(principal, current);
		const own = current.hostId;
		const { gitSigning } = await egressFor(current.accountId, current);
		const options = await moves.plan(current.id, {
			accountId: current.accountId,
			eligibleHosts: hosts.filter((hostId) => hostId !== own),
			...pooled(current.poolId),
			...(current.state === "running" ? { running: true } : {}),
			...(gitSigning === undefined ? {} : { gitSigning }),
		});
		// A backend that can't say answers none: the caller lists hosts as it would without a dry run.
		if (options === undefined) return {};
		if ((await sandboxView(current, principal)).hostId === undefined) return {};
		// A stopped sandbox has no memory: it boots there, as any start does.
		const memory = current.state !== "stopped";
		return {
			targets: options.map((option) => ({
				hostId: option.hostId,
				keepsMemory: memory && option.memory.kept,
				...(memory && option.memory.reason !== undefined ? { restartReason: option.memory.reason } : {}),
				...(memory && option.memory.kept && option.pauseMs !== undefined
					? {
							pauseMs: option.pauseMs,
							...(option.memoryBytes === undefined ? {} : { memoryBytes: option.memoryBytes }),
							...(option.bytesPerSecond === undefined
								? {}
								: { bytesPerSecond: Math.max(1, Math.round(option.bytesPerSecond)) }),
							...(option.rateMeasured === undefined ? {} : { rateMeasured: option.rateMeasured }),
						}
					: {}),
			})),
		};
	}

	/**
	 * The sandbox as it is to be moved. One whose last move has gone quiet (its gateway gone), left on it in any state, has
	 * that settled first, once.
	 */
	async function readToMove(principal: Principal, sandboxId: string, settled = false): Promise<StoredSandbox> {
		const current = await settledFor(principal, sandboxId, "sandboxes:write");
		movesOf(backend);
		if (!claims.stale("moving", current)) return current;
		if (settled) {
			throw new KantelError(
				"unavailable",
				"The sandbox's last move can't be settled yet (a host it used doesn't answer); try the move again once it has been",
			);
		}
		await settleStuckMove(current).catch(() => undefined);
		return readToMove(principal, sandboxId, true);
	}

	/** What a move of `current` comes to, with every refusal before anything of it is written or sent. */
	async function planMove(
		principal: Principal,
		role: MemberRole,
		current: StoredSandbox,
		{ hostId, keepMemory }: computeSchema.MoveSandboxBody,
		from: string | undefined,
	): Promise<PlannedMove> {
		// One moved elsewhere meanwhile (another call) is left there.
		if (from !== undefined && current.type === "microvm" && current.hostId !== from) {
			throw new KantelError("conflict", MOVED_ELSEWHERE);
		}
		requireMovable(current);
		const hosts = await moveHostsOf(principal, current);
		if (hostId !== undefined && !hosts.includes(hostId)) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				"The host asked for isn't one this sandbox may use: an online host in its pool, within its host labels and pin, that takes new microVMs",
			);
		}
		if (hostId !== undefined && hostId === current.hostId) {
			throw new KantelError("invalid", "The sandbox is on that host already");
		}
		requireSetupScope(principal, role, current);
		await provisionedAgain(principal, role, current);
		return { current, hosts, hostId, keepMemory: keepMemory !== false && current.state !== "stopped", from };
	}

	/**
	 * Begins a planned move, only while its sandbox is as it was read: its record with the move on it (`moveBegun`), and
	 * this gateway's claim. Where its account has gone meanwhile, or can't be read, the sandbox is put back, nothing sent.
	 */
	async function beginMove(principal: Principal, { current, hostId, from }: PlannedMove): Promise<BegunMove> {
		const operationId = randomId("mov");
		const began = await transition(
			current.id,
			current.state,
			(latest) => {
				const egressRevision = later(latest.egressRevision);
				const begun = moveBegun(latest, { operationId, at: now(), to: hostId, egressRevision });
				return latest.state === "running" ? { ...latest, ...begun } : withState(latest, "starting", begun);
			},
			(latest) =>
				latest.type === "microvm" &&
				latest.lifecycle === current.lifecycle &&
				latest.moving === undefined &&
				latest.upgrading === undefined &&
				(from === undefined || latest.hostId === from),
		);
		if (!("moved" in began))
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}; try the move again`);
		const starting = began.moved;
		// Kept from now, its wait for its turn included: a record gone quiet is a gateway gone, settled by the sweep.
		const claim = claims.keep("moving", starting);
		try {
			// An evacuation's is the deployment's, whoever's account the sandbox is in.
			if (from === undefined) await holdAccount(principal, starting.accountId);
			return { operationId, starting, claim };
		} catch (error) {
			await restoreMove(current.id, operationId).catch(() => undefined);
			claim.end();
			throw error;
		}
	}

	/** Changes what a record says of move `operationId`, while it is the move it has. */
	const patchMove = (sandboxId: string, operationId: string, change: Partial<StoredSandbox["moving"]>) =>
		patchSandbox(sandboxId, (latest) =>
			latest.moving?.operationId === operationId ? { ...latest, moving: { ...latest.moving, ...change } } : undefined,
		);

	/**
	 * Has the backend copy the sandbox and start it on its new host, with the egress its record says now. One that fails
	 * is put back, asked after or left for the sweep as `failedMoveOutcome` says.
	 */
	async function sendMove(
		{ current, hosts, hostId: to, keepMemory }: PlannedMove,
		{ operationId, starting }: BegunMove,
	): Promise<{ readonly placement: Placement; readonly egress: SentEgress | undefined }> {
		const sandboxId = current.id;
		const moves = movesOf(backend);
		let egress: SentEgress | undefined;
		try {
			egress = await egressFor(starting.accountId, starting);
			const placement = await moves.move(
				sandboxId,
				{
					accountId: current.accountId,
					env: starting.env,
					eligibleHosts: hosts.filter((hostId) => hostId !== current.hostId),
					...(to === undefined ? {} : { to }),
					...pooled(current.poolId),
					...backendEgressOf(egress),
					egressRevision: starting.egressRevision,
					...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
					...portsOf(starting),
					...(keepMemory ? { keepMemory } : {}),
					onPlanned: (hostId, memory) => recordPlanned(sandboxId, operationId, hostId, memory),
					...(current.state === "running"
						? {
								running: true,
								onStopping: async (hostId: string) => {
									const stopping = await stopForMove(sandboxId, operationId, hostId);
									egress = stopping.egress;
									return { ...stopping.boot, ...backendEgressOf(egress), onStopped: stopping.onStopped };
								},
							}
						: {}),
					onStarting: (hostId) => {
						patchMove(sandboxId, operationId, { phase: "starting", to: hostId }).catch(() => undefined);
					},
				},
				operationId,
			);
			return { placement, egress };
		} catch (error) {
			const settled = isUpgradeOutcomeUnknown(error)
				? await moves.settle(sandboxId, operationId).catch(() => undefined)
				: undefined;
			const outcome = failedMoveOutcome(error, settled);
			if ("placement" in outcome) return { placement: outcome.placement, egress };
			if (outcome.undone) await restoreMove(sandboxId, operationId);
			throw outcome.told;
		}
	}

	/**
	 * Records where a move goes and whether its memory goes too, or why it restarts, before anything is copied. It must
	 * land, as its commands are kept or ended by it: its backend gives the move up, nothing sent, where this rejects.
	 */
	async function recordPlanned(sandboxId: string, operationId: string, to: string, memory: MoveMemory): Promise<void> {
		const { kept: keepMemory, reason: restartReason } = memory;
		const written = await patchMove(sandboxId, operationId, { to, keepMemory, restartReason });
		if (written === undefined) throw new KantelError("conflict", "The sandbox changed as its move began");
	}

	/**
	 * A running sandbox's move `operationId` as its backend stops it for its final copy: `starting` from here, as a boot
	 * is (its commands and files wait, its mounts to be made again on its new host), only while it is running with this
	 * move still. Rejects otherwise (a stop, pause, exit or revocation landed first), and its backend rolls the move back,
	 * never stopping it. Asked again for the same move once it is `starting`, it is done.
	 *
	 * Its env and ports are the record's as of this write: an attach or a detach, or a port exposed or hidden, changes them
	 * while it runs, as its first copy is made, and all but a hide are refused while it is `starting`. Its egress and
	 * signing are as this write numbers them, or newer: they may change yet, and are sent before it is published.
	 */
	async function stopForMove(
		sandboxId: string,
		operationId: string,
		to: string,
	): Promise<{
		readonly boot: Pick<MoveStopping, "env" | "ports">;
		readonly egress: SentEgress;
		readonly onStopped: () => void;
	}> {
		const stopping = await transition(
			sandboxId,
			["running", "starting"],
			(latest) =>
				latest.state === "starting" || latest.moving === undefined
					? latest
					: withState(
							latest,
							"starting",
							stoppedForMove(latest, latest.moving, { to, egressRevision: later(latest.egressRevision) }),
						),
			(latest) =>
				latest.moving?.operationId === operationId &&
				latest.moving.from === "running" &&
				// `starting` only as this move's own stop left it (its phase on from copying), never another's start.
				(latest.state === "running" || latest.moving.phase !== "copying") &&
				// Its source revoked meanwhile: not stopped for a move that can only roll back there.
				!hostRevoked(latest),
		);
		if (!("moved" in stopping)) {
			throw new KantelError("conflict", `The sandbox is ${stopping.lost.state} now, so its move was stopped`);
		}
		const { accountId, env, moving } = stopping.moved;
		const egress = await egressFor(accountId, stopping.moved);
		const note = moving === undefined ? undefined : movedMemory(moving).killedSaying;
		// To restart it: its commands brought up to date while its machine still runs, so one that ended keeps its end. The
		// rest end with its stop. None starts until it runs on its new machine, so none of those is ever among them, and
		// its backend, which may have placed it there by then, isn't asked of them again.
		const listed =
			note === undefined
				? []
				: await store
						.unendedCommands(sandboxId)
						.then((unended) => reconciledCommands(unended))
						.catch(() => []);
		const onStopped = () => {
			patchMove(sandboxId, operationId, { phase: "final-copy", to }).catch(() => undefined);
			if (note !== undefined) {
				keepGoing(killCommandsOf(sandboxId, { listed, note, reconcile: false }), "kill-commands");
			}
		};
		return { boot: { env, ...portsOf(stopping.moved) }, egress, onStopped };
	}

	/**
	 * Publishes move `operationId`'s sandbox, running on its new host, as a boot publishes one (`boot`): its egress
	 * reconciled before it runs, a delete meanwhile destroying it. `egress` is what it was sent; absent (the sweep), what
	 * its move says. `by` is who asked; absent (the sweep), its set-up clones nothing.
	 *
	 * Restarted there, the memory its commands ran in is let go in that same write (`memoryDropped`), so a command another
	 * gateway starts there is of the new generation. Those of the old one are killed straight after (`boot`), and by any
	 * later read or sweep. Kept, a kill made while it was stopped for the move (or paused before it) reaches its command,
	 * which runs on its new machine already, before it is published, whatever happens to its publishing.
	 */
	async function commitMove(
		sandboxId: string,
		operationId: string,
		placement: Placement,
		egress?: SentEgress,
		by?: Mover,
	): Promise<StoredSandbox | undefined> {
		const latest = await store.sandboxes.get(sandboxId);
		const moving = latest?.moving;
		if (latest === undefined || moving?.operationId !== operationId) return latest;
		const { kept, killedSaying } = movedMemory(moving);
		if (kept) await sendPendingKills(latest, placement);
		const committed = await boot(latest, async () => placement, {
			sent: {
				egressRevision: moving.egressRevision,
				signingVersion: egress?.signingVersion ?? moving.signingVersion,
				signingState: egress?.signingState,
			},
			publishing: (latest) => ({
				...movedTo(latest, now()),
				...(killedSaying === undefined ? {} : droppedMemory(latest, killedSaying)),
			}),
		});
		await setUp(committed, by);
		return committed;
	}

	/**
	 * Sets up what a sandbox running again is owed of its environments, as its record has it now: one attached as it moved
	 * may not have been set up before its move stopped it. Their repositories are cloned only where `by` may.
	 */
	async function setUp(sandbox: StoredSandbox | undefined, by?: Mover): Promise<void> {
		if (sandbox?.state !== "running" || (sandbox.pendingProvision?.length ?? 0) === 0) return;
		try {
			const may = by && (await provisionedAgain(by.principal, by.role, sandbox, true));
			await provision(sandbox.id, may?.environments ?? []);
		} catch (error) {
			// Owed still, for its next start.
			loggedAs("environment set-up", sandbox.id)(error);
		}
	}

	/**
	 * `POST /sandboxes/{id}/move`: a microVM moved to another host in its pool, with its ID, settings and URLs, and
	 * started there on its disk. A paused or running one keeps its memory unless `keepMemory` is `false`, where its new
	 * host's CPU and runtime match its own (its backend chooses one that does first).
	 *
	 * The record has its move (`moving`: an operation ID its backend does at most once, and what the record was), so every
	 * other lifecycle call queues behind it (`track`), and a gateway that dies meanwhile leaves it for the sweep to settle
	 * (`settleStuckMove`). A stopped or paused one is `starting` from the first, so its commands and file calls wait as for
	 * a start. A running one (docs/design/disk-store.md, "Moving a sandbox to another host") works on while its first copy
	 * is made, and is `starting` only as its backend stops it for its final copy (`stopForMove`).
	 *
	 * It is placed on its new host only once it runs there, and then published (`commitMove`). A move that didn't happen
	 * leaves it where it was, as it was (`restoreMove`). Answers once it runs on its new host, or with `wait: false` as
	 * soon as it is moving.
	 */
	async function moveToHost(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.MoveSandboxBody,
		from?: string,
	): Promise<StoredSandbox> {
		const current = await readToMove(principal, sandboxId);
		const plan = await planMove(principal, role, current, body, from);
		const begun = await beginMove(principal, plan);
		const { operationId, starting, claim } = begun;
		const moving = async (): Promise<StoredSandbox> => {
			const { placement, egress } = await sendMove(plan, begun);
			const committed = await commitMove(sandboxId, operationId, placement, egress, { principal, role });
			return committed ?? (await mustGetSandbox(sandboxId));
		};
		const work = track([sandboxId], () => claim.over(moving));
		if (body.wait === false) {
			keepGoing(work, "move");
			return starting;
		}
		return work;
	}

	/**
	 * Leaves the sandbox of move `operationId`, which its backend has said didn't happen, as `undoneMove` says: as it was,
	 * or started again where it was stopped for the move. Nothing happens to one no longer moving by that operation.
	 */
	async function restoreMove(sandboxId: string, operationId: string): Promise<void> {
		const ours = (sandbox: StoredSandbox | undefined) => sandbox?.moving?.operationId === operationId;
		if (!ours(await store.sandboxes.get(sandboxId))) return;
		const left = await patchSandbox(sandboxId, (latest) => {
			const undone = ours(latest) ? undoneMove(latest) : undefined;
			if (undone === undefined) return undefined;
			if (undone.is === "revoked") return withState(latest, "error", undone.changes);
			// Its egress is read afresh for its start: an update read before is older, and loses.
			const egress = undone.is === "to start" ? { egressRevision: later(latest.egressRevision) } : {};
			return { ...latest, ...undone.changes, ...egress };
		}).catch(() => undefined);
		if (left?.state === "starting") await startAgain(left, operationId);
	}

	/**
	 * Starts a running sandbox again where it was, its move `operationId` undone after it was stopped for it: as a start
	 * boots it there (`boot`), and `error` if that fails. Its move stays on it until that boot is published (cleared with
	 * it), so a gateway gone meanwhile leaves it for the sweep, whose settling finds the move undone and starts it here.
	 */
	async function startAgain(again: StoredSandbox, operationId: string): Promise<void> {
		const { id: sandboxId, hostId, moving } = again;
		// Stopped keeping its memory, for a move that kept it: resumed from that, its programs carrying on.
		const resumes = moving !== undefined && movedMemory(moving).kept;
		const egress = await bootEgressFor(again.accountId, again);
		const started = await boot(
			again,
			async () => {
				if (hostId === undefined) throw new KantelError("unavailable", "The sandbox has no host to start on again");
				const placement = await (resumes ? backend.resume : backend.start).call(backend, sandboxId, {
					...sizingOf(again),
					env: again.env,
					eligibleHosts: [hostId],
					...egress.spec(),
					...(again.mounts === undefined ? {} : { mounts: backendMounts(again.mounts) }),
					...portsOf(again),
				});
				// A kill made while it was stopped for the move reaches its command now.
				if (resumes) await sendPendingKills(again, placement);
				return placement;
			},
			{ sent: { egressRevision: again.egressRevision, ...egress.signing }, publishing: startedAgain },
		).catch(() => undefined);
		await setUp(started);
		// A boot that failed leaves it `error` with its move, which is undone: cleared, as the error leaves it.
		await patchSandbox(sandboxId, (latest) =>
			latest.moving?.operationId === operationId && latest.state === "error"
				? { ...latest, moving: undefined }
				: undefined,
		).catch(() => undefined);
	}

	/**
	 * The sweep's settling of a move whose gateway has gone quiet (`moving.heartbeatAt`), or whose outcome its backend
	 * couldn't tell, as `settleStuckUpgrade` settles an upgrade: done, published; failed, put back; one its backend still
	 * can't tell left for next time. Taken on by moving its heartbeat on from the quiet one read, so one gateway settles it.
	 */
	async function settleStuckMove(sandbox: StoredSandbox): Promise<void> {
		const moving = sandbox.moving;
		if (moving === undefined) return;
		const { operationId } = moving;
		const claim = await claims.takeOver("moving", sandbox);
		if (claim === undefined) return;
		try {
			await track([sandbox.id], async () => {
				const outcome = await backend.moves?.settle(sandbox.id, operationId);
				if (outcome?.state === "done") await commitMove(sandbox.id, operationId, outcome.placement);
				else await restoreMove(sandbox.id, operationId);
			});
		} catch (error) {
			await claim.letGo();
			throw error;
		} finally {
			claim.end();
		}
	}

	const handlers: Moves["handlers"] = {
		planSandboxMove: async (principal, { params }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			return planMoveOf(principal, role, sandbox.id);
		},

		moveSandbox: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			return once(principal, "moveSandbox", { params, body, idempotencyKey }, async () =>
				sandboxView(await moveToHost(principal, role, sandbox.id, body), principal),
			);
		},
	};

	return { handlers, moveToHost, planMoveOf, settleStuckMove };
}
