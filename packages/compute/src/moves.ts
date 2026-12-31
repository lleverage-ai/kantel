/**
 * Moving a sandbox to another host in its pool: its dry run, the move itself, what puts the sandbox back where it was, and
 * the settling of a move whose gateway has gone quiet. The backend copies it and starts it there
 * (`SandboxBackend.move`); what its record says meanwhile (`moving`) is written here.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError, placementError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import type { Principal } from "./auth.ts";
import { isUpgradeOutcomeUnknown, type MoveOutcome, type Placement, type SandboxBackend } from "./backend.ts";
import { type Boots, sizingOf } from "./boots.ts";
import type { SandboxClaims } from "./claims.ts";
import type { Commands } from "./commands.ts";
import type { Egress } from "./egress.ts";
import type { EnvironmentSetup, Provisioning } from "./environment-setup.ts";
import { MOVE_OUTCOME_UNKNOWN, MOVE_UNSUPPORTED, MOVED_ELSEWHERE } from "./evacuations.ts";
import { HOST_REVOKED_REASON } from "./host-admin.ts";
import type { HostRegistry } from "./host-registry.ts";
import type { Idempotency } from "./idempotency.ts";
import { backendMounts, pendingMounts } from "./mounts-service.ts";
import { pooled } from "./pools.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "./store.ts";
import { messageOf, randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type MemberRole = computeSchema.MemberRole;

/** The stop a move owed its sandbox (`moving.stopAfter`), as its `stopFor` once it runs again; none kept otherwise. */
const owedStop = (sandbox: StoredSandbox): Pick<StoredSandbox, "stopFor"> =>
	sandbox.moving?.stopAfter === undefined || sandbox.stopFor !== undefined ? {} : { stopFor: sandbox.moving.stopAfter };

export const movingConflict = () =>
	new KantelError("conflict", "The sandbox is moving to another host; try again once the move ends");

/** Why a command ended with its sandbox's move to another host that restarted it, `reason` its move's restartReason. */
const restartedByMove = (reason: string | undefined): string =>
	`kantel: killed: the sandbox moved to another host and restarted there (${restartWhy(reason)}), which ended its processes\n`;

/** Why a move restarted a sandbox, as a clause: its restartReason, or that it was asked to. */
const restartWhy = (reason: string | undefined): string =>
	reason === undefined ? "the move was asked to restart it" : `${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;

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

export interface Moves {
	readonly handlers: Pick<RouteHandlers<SignedInComputeRoutes, Principal>, "moveSandbox" | "planSandboxMove">;
	/** `POST /sandboxes/{id}/move`. `from`: an evacuation's move, only off that host. */
	moveToHost(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.MoveSandboxBody,
		settled?: boolean,
		from?: string,
	): Promise<StoredSandbox>;
	/** `GET /sandboxes/{id}/move`: the hosts it may move to, and what a move to each does with its memory. */
	planMoveOf(principal: Principal, role: MemberRole, sandboxId: string): Promise<computeSchema.SandboxMovePlan>;
	/** Settles a move whose gateway has gone quiet with its backend: published, or put back. */
	settleStuckMove(sandbox: StoredSandbox): Promise<void>;
	/** What a running command's failure adds while its sandbox is being moved. */
	moveNote(sandboxId: string): Promise<string | undefined>;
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
	 * What a running command's failure adds when its sandbox was being moved, from its stop on (`moving.phase` past
	 * `copying`): its call may have broken with that stop, which a move that restarts the sandbox makes to end its
	 * processes, and which a move that keeps its memory carries commands on through, except on a host or guest image from
	 * before that. Undefined while it isn't being moved so. Said beside the failure, never instead of it: the failure
	 * may be the command's own.
	 */
	async function moveNote(sandboxId: string): Promise<string | undefined> {
		const moving = (await store.sandboxes.get(sandboxId).catch(() => undefined))?.moving;
		if (moving === undefined || moving.from !== "running" || moving.phase === "copying") return undefined;
		if (moving.keepMemory !== true) {
			return `kantel: the sandbox's move to another host was stopping it to restart it there (${restartWhy(moving.restartReason)}) as this command ended\n`;
		}
		return "kantel: the sandbox's move to another host was stopping it, keeping its memory, as this command ended; a kantel-host or guest image from before commands carried on across a move ends a command so\n";
	}

	/**
	 * The hosts a sandbox may move to, as a start would choose them: its labels and its pool kept (it never leaves its
	 * pool), its own host among them, which its backend leaves out.
	 */
	async function moveHostsOf(principal: Principal, current: StoredSandbox): Promise<readonly string[]> {
		return requireHosts(
			await ensureHosts(),
			current.accountId,
			"microvm",
			{ ...current.hostLabels },
			current.hostId === undefined ? [] : [current.hostId],
			await mayShare(principal),
			undefined,
			await poolOfSandbox(current),
		);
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
		const current = await settledFor(principal, sandboxId);
		if (backend.move === undefined) throw new KantelError("not_supported", MOVE_UNSUPPORTED);
		requireMovable(current);
		requireSetupScope(principal, role, current);
		const hosts = await moveHostsOf(principal, current);
		const own = current.hostId;
		const { gitSigning } = await egressFor(current.accountId, current);
		const options = await backend.planMove?.(current.id, {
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
	 * `POST /sandboxes/{id}/move`: a microVM moved to another host in its pool, with its ID, settings and URLs, and
	 * started there on its disk.
	 *
	 * The record goes `starting` with its move (`moving`: an operation ID its backend does at most once, and what the
	 * record was), so its commands and file calls wait for it as for a start, every other lifecycle call queues behind it
	 * (`track`), and a gateway that dies meanwhile leaves it for the sweep to settle (`settleStuckMove`). Its backend
	 * copies it, starts it on the new host and only then places it there (`SandboxBackend.move`); it is published as a
	 * boot's is (`commitMove`, through `boot`), its egress reconciled first. A failure the backend is sure of puts the
	 * record back exactly as it was, stopped (or paused) where it was. An outcome the backend can't tell is settled with
	 * it at once where it can say, else left for the sweep. A paused or running sandbox keeps its memory unless
	 * `keepMemory` is `false`, where its new host's CPU and runtime match its own (its backend chooses one that does
	 * first): its backend says which as it chooses the host (`onPlanned`), before anything is copied, and the record's
	 * move says so (`keepMemory`, and `restartReason` where it restarts), its `moved` once it runs there. Answers once it
	 * runs on its new host, or with `wait: false` as soon as it is moving.
	 *
	 * A running sandbox moves with a restart (docs/design/disk-store.md, "Moving a sandbox to another host"): it stays
	 * `running` with its move while its first copy is made, so its commands and files work on, and goes `starting` only
	 * as its backend stops it for its final copy (`onStopping`, conditional on its being running with this move still:
	 * a stop, pause, exit or revocation that landed first ends the move, rolled back, and the record stays as that left
	 * it). Rolled back before it is stopped, it runs on where it was; after, it is started there again (`restoreMove`).
	 */
	async function moveToHost(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.MoveSandboxBody,
		settled = false,
		from?: string,
	): Promise<StoredSandbox> {
		const current = await settledFor(principal, sandboxId);
		const move = backend.move;
		if (move === undefined) throw new KantelError("not_supported", MOVE_UNSUPPORTED);
		if (current.type !== "microvm") throw new KantelError("not_supported", "Only a microVM moves to another host");
		if (claims.stale("moving", current)) {
			// A move gone quiet (its gateway gone), left on it in any state: settled first, once.
			if (settled) {
				throw new KantelError(
					"unavailable",
					"The sandbox's last move can't be settled yet (a host it used doesn't answer); try the move again once it has been",
				);
			}
			await settleStuckMove(current).catch(() => undefined);
			return moveToHost(principal, role, sandboxId, body, true, from);
		}
		// An evacuation's move, only off the host it evacuates: one moved elsewhere meanwhile (another call) is left there.
		if (from !== undefined && current.hostId !== from) throw new KantelError("conflict", MOVED_ELSEWHERE);
		requireMovable(current);
		const running = current.state === "running";
		// Its memory too, unless asked not to: a running or paused one's, where its new host matches its own.
		const keepMemory = body.keepMemory !== false && current.state !== "stopped";
		const hosts = await moveHostsOf(principal, current);
		if (body.hostId !== undefined && !hosts.includes(body.hostId)) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				"The host asked for isn't one this sandbox may use: an online host in its pool, within its host labels and pin, that takes new microVMs",
			);
		}
		if (body.hostId !== undefined && body.hostId === current.hostId) {
			throw new KantelError("invalid", "The sandbox is on that host already");
		}
		requireSetupScope(principal, role, current);
		await provisionedAgain(principal, role, current);
		const operationId = randomId("mov");
		const began = running
			? // Running on while its first copy is made: only its move, and the egress revision its start on the new host
				// sends (an update read before it is older, and loses).
				await transition(
					current.id,
					"running",
					(latest) => {
						const egressRevision = later(latest.egressRevision);
						return {
							...latest,
							egressRevision,
							moving: {
								operationId,
								at: now(),
								heartbeatAt: now(),
								phase: "copying",
								from: "running",
								...(body.hostId === undefined ? {} : { to: body.hostId }),
								before: {},
								egressRevision,
								...(latest.signingFloor === undefined ? {} : { signingVersion: latest.signingFloor }),
								// A stop it owes already (its stop's `stopFor`, which the move's own stop clears): owed still once it ends.
								...(latest.stopFor === undefined ? {} : { stopAfter: latest.stopFor }),
							},
						};
					},
					(latest) =>
						latest.type === "microvm" &&
						latest.lifecycle === current.lifecycle &&
						latest.moving === undefined &&
						latest.upgrading === undefined &&
						(from === undefined || latest.hostId === from),
				)
			: await transition(
					current.id,
					current.state,
					(latest) =>
						withState(latest, "starting", {
							ports: [],
							pausedSnapshotId: undefined,
							...(latest.mounts === undefined ? {} : { mounts: pendingMounts(latest.mounts), mountsAt: undefined }),
							// Its egress is read afresh for its start on the new host: an update read before is older, and loses.
							egressRevision: later(latest.egressRevision),
							moving: {
								operationId,
								at: now(),
								heartbeatAt: now(),
								phase: "copying",
								from: latest.state === "paused" ? "paused" : "stopped",
								...(body.hostId === undefined ? {} : { to: body.hostId }),
								before: {
									...(latest.stoppedAt === undefined ? {} : { stoppedAt: latest.stoppedAt }),
									...(latest.reason === undefined ? {} : { reason: latest.reason }),
									...(latest.pausedSnapshotId === undefined ? {} : { pausedSnapshotId: latest.pausedSnapshotId }),
									...(latest.mounts === undefined ? {} : { mounts: latest.mounts }),
									...(latest.mountsAt === undefined ? {} : { mountsAt: latest.mountsAt }),
								},
								egressRevision: later(latest.egressRevision),
								...(latest.signingFloor === undefined ? {} : { signingVersion: latest.signingFloor }),
							},
						}),
					(latest) =>
						latest.type === "microvm" &&
						latest.lifecycle === current.lifecycle &&
						(from === undefined || latest.hostId === from),
				);
		if (!("moved" in began))
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}; try the move again`);
		const starting = began.moved;
		// Kept from now, its wait for its turn included: a record gone quiet is a gateway gone, settled by the sweep.
		const claim = claims.keep("moving", starting);
		let provisioning: Provisioning | undefined;
		try {
			// An evacuation's is the deployment's, whoever's account the sandbox is in.
			if (from === undefined) {
				await holdAccount(principal, starting.accountId, () => restoreMove(sandboxId, operationId));
			}
			provisioning = await provisionedAgain(principal, role, starting, true);
		} catch (error) {
			claim.end();
			throw error;
		}
		const work = track([current.id], async (): Promise<StoredSandbox> => {
			try {
				let egress: Awaited<ReturnType<typeof egressFor>>;
				try {
					egress = await egressFor(starting.accountId, starting);
				} catch (error) {
					await restoreMove(sandboxId, operationId);
					throw error;
				}
				let placement: Placement;
				// Whether its memory goes too, as its backend chose with the host (`onPlanned`), and why not.
				let keptMemory = false;
				let restartReason: string | undefined;
				// A running one's commands as its stop for a restart found them (`onStopping`), which that stop ends.
				let stoppedWith: StoredCommand[] | undefined;
				try {
					placement = await move(
						current.id,
						{
							accountId: current.accountId,
							env: starting.env,
							eligibleHosts: hosts.filter((hostId) => hostId !== current.hostId),
							...(body.hostId === undefined ? {} : { to: body.hostId }),
							...pooled(current.poolId),
							...backendEgressOf(egress),
							egressRevision: starting.egressRevision,
							...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
							...(running
								? {
										running: true,
										onStopping: async (hostId) => {
											await stopForMove(sandboxId, operationId, hostId);
											// To restart it: its commands brought up to date while its machine still runs, so one that ended
											// keeps its end, and the rest, listed now it is `starting` (none starts until it runs on its new
											// machine), end with its stop (`onFinalCopy`).
											if (!keptMemory) {
												stoppedWith = (await reconciledCommands(sandboxId).catch(() => [])).filter(
													(command) => command.state === "running",
												);
											}
										},
									}
								: {}),
							onFinalCopy: (hostId) => {
								patchSandbox(sandboxId, (latest) =>
									latest.moving?.operationId === operationId
										? { ...latest, moving: { ...latest.moving, phase: "final-copy", to: hostId } }
										: undefined,
								).catch(() => undefined);
								// Its processes ended with its stop, its commands with them; kept in its memory, they carry on. Those its
								// stop found, not asked of its backend again (brought up to date before its stop): the move may place it
								// on its new machine meanwhile, and a command started there is never one of them.
								if (!keptMemory && stoppedWith !== undefined) {
									keepGoing(
										killCommandsOf(sandboxId, {
											listed: stoppedWith,
											note: restartedByMove(restartReason),
											reconcile: false,
										}),
									);
								}
							},
							onStarting: (hostId) => {
								patchSandbox(sandboxId, (latest) =>
									latest.moving?.operationId === operationId
										? { ...latest, moving: { ...latest.moving, phase: "starting", to: hostId } }
										: undefined,
								).catch(() => undefined);
							},
							...(keepMemory ? { keepMemory: true } : {}),
							// Said before anything is copied: where it goes, and whether its memory goes too, or why it restarts.
							// Must land: the record says so, and its commands are kept or ended by it. Its backend gives the move up,
							// nothing sent, if it doesn't.
							onPlanned: async (hostId, memory) => {
								const written = await patchSandbox(sandboxId, (latest) =>
									latest.moving?.operationId === operationId
										? {
												...latest,
												moving: {
													...latest.moving,
													to: hostId,
													keepMemory: memory.kept,
													...(memory.reason === undefined ? {} : { restartReason: memory.reason }),
												},
											}
										: undefined,
								);
								if (written === undefined) throw new KantelError("conflict", "The sandbox changed as its move began");
								keptMemory = memory.kept;
								restartReason = memory.reason;
							},
						},
						operationId,
					);
				} catch (error) {
					if (!isUpgradeOutcomeUnknown(error)) {
						await restoreMove(sandboxId, operationId);
						throw error;
					}
					// Sent, and not answered: asked what became of it, never guessed. One that can't be told yet stays moving, for
					// the sweep to settle once its hosts answer.
					let outcome: MoveOutcome | undefined;
					try {
						outcome = await backend.settleMove?.(sandboxId, operationId);
					} catch {
						throw new KantelError("unavailable", MOVE_OUTCOME_UNKNOWN);
					}
					if (outcome?.state !== "done") {
						await restoreMove(sandboxId, operationId);
						throw new KantelError("unavailable", `The move didn't happen: ${outcome?.reason ?? messageOf(error)}`);
					}
					placement = outcome.placement;
				}
				const committed = await commitMove(
					sandboxId,
					operationId,
					placement,
					egress.signingVersion,
					egress.signingState,
				);
				if (committed?.state === "running" && provisioning !== undefined) {
					await provision(committed.id, provisioning.environments).catch(() => undefined);
				}
				return committed ?? (await mustGetSandbox(sandboxId));
			} finally {
				claim.end();
			}
		});
		if (body.wait === false) {
			keepGoing(work);
			return starting;
		}
		return work;
	}

	/**
	 * A running sandbox's move `operationId` as its backend stops it for its final copy: `starting` from here, as a boot
	 * is (its commands and files wait, its ports' exposures end, its mounts to be made again on its new host), only while
	 * it is running with this move still. Rejects otherwise (a stop, pause, exit or revocation landed first), and its
	 * backend rolls the move back, never stopping it. Asked again for the same move once it is `starting`, it is done.
	 */
	async function stopForMove(sandboxId: string, operationId: string, hostId: string): Promise<void> {
		const stopping = await transition(
			sandboxId,
			["running", "starting"],
			(latest) =>
				latest.state === "starting" || latest.moving === undefined
					? latest
					: withState(latest, "starting", {
							ports: [],
							...(latest.mounts === undefined ? {} : { mounts: pendingMounts(latest.mounts), mountsAt: undefined }),
							moving: { ...latest.moving, phase: "stopping", to: hostId },
						}),
			(latest) =>
				latest.moving?.operationId === operationId &&
				latest.moving.from === "running" &&
				// `starting` only as this move's own stop left it (its phase on from copying), never another's start.
				(latest.state === "running" || latest.moving.phase !== "copying") &&
				// Its source revoked meanwhile: not stopped for a move that can only roll back there.
				!(latest.hostId !== undefined && latest.strandedOn?.includes(latest.hostId) === true),
		);
		if (!("moved" in stopping)) {
			throw new KantelError("conflict", `The sandbox is ${stopping.lost.state} now, so its move was stopped`);
		}
	}

	/**
	 * Puts a moving record back as it was before move `operationId` (stopped or paused, with its stop's time, reason and
	 * mounts), once its backend has said it didn't happen: it never left its host. Nothing happens to one no longer
	 * moving by that operation. A running sandbox's is as its move left it: running still where it was never stopped
	 * for it (or as a stop, pause or exit meanwhile left it), else started there again (`startAfterMove`).
	 */
	async function restoreMove(sandboxId: string, operationId: string): Promise<void> {
		const read = await store.sandboxes.get(sandboxId);
		if (read?.moving?.operationId !== operationId) return;
		if (read.moving.from === "running") {
			if (read.state === "starting") return startAfterMove(sandboxId, operationId);
			// Its move cleared off it, as it is: a record moved to `starting` since is the stop's for this move, and started.
			// Running still on a source revoked while it moved (`strandOn` kept it for this): `error`, as a revocation leaves it.
			const cleared = await patchSandbox(sandboxId, (latest) => {
				if (latest.moving?.operationId !== operationId || latest.state === "starting") return undefined;
				const { moving: _done, ...rest } = latest;
				return latest.state === "running" &&
					latest.hostId !== undefined &&
					latest.strandedOn?.includes(latest.hostId) === true
					? withState(rest, "error", { reason: HOST_REVOKED_REASON, ports: [] })
					: latest.state === "running"
						? { ...rest, ...owedStop(latest) }
						: rest;
			}).catch(() => undefined);
			if (cleared === undefined && (await store.sandboxes.get(sandboxId))?.moving?.operationId === operationId) {
				return startAfterMove(sandboxId, operationId);
			}
			return;
		}
		await transition(
			sandboxId,
			"starting",
			(latest) => {
				const moving = latest.moving;
				if (moving === undefined) return latest;
				const { before } = moving;
				// Back on a source revoked while it moved: that is its state, as a revocation would have left it.
				if (latest.hostId !== undefined && latest.strandedOn?.includes(latest.hostId) === true) {
					return {
						...withState(latest, "error", { reason: HOST_REVOKED_REASON, ports: [] }),
						mounts: before.mounts,
						mountsAt: before.mountsAt,
						moving: undefined,
					};
				}
				return {
					...latest,
					state: moving.from,
					lifecycle: (latest.lifecycle ?? 0) + 1,
					stoppedAt: before.stoppedAt,
					reason: before.reason,
					pausedSnapshotId: before.pausedSnapshotId,
					mounts: before.mounts,
					mountsAt: before.mountsAt,
					moving: undefined,
				};
			},
			(latest) => latest.moving?.operationId === operationId,
		).catch(() => undefined);
	}

	/**
	 * Starts a running sandbox again where it was, once its move `operationId` was rolled back after it was stopped for
	 * it: still `starting`, its egress read afresh, it boots as a start boots it there (`boot`), and is `error` if that
	 * fails. Its move stays on it until that boot is published (cleared with it), so a gateway gone meanwhile leaves it
	 * for the sweep, whose settling finds the move undone and starts it again here. Back on a source revoked meanwhile,
	 * it is `error`, as a revocation leaves it.
	 */
	async function startAfterMove(sandboxId: string, operationId: string): Promise<void> {
		const cleared = await transition(
			sandboxId,
			"starting",
			(latest) => {
				if (latest.hostId !== undefined && latest.strandedOn?.includes(latest.hostId) === true) {
					const { moving: _done, ...rest } = latest;
					return withState(rest, "error", { reason: HOST_REVOKED_REASON, ports: [] });
				}
				return { ...latest, egressRevision: later(latest.egressRevision) };
			},
			(latest) => latest.moving?.operationId === operationId,
		).catch(() => undefined);
		if (cleared === undefined || !("moved" in cleared) || cleared.moved.state !== "starting") return;
		const again = cleared.moved;
		const hostId = again.hostId;
		// Stopped keeping its memory for a move that kept it (its record says so before anything is sent: `onPlanned`
		// must land): resumed from that memory, its programs carrying on. Otherwise started on its disk.
		const resumes = again.moving?.keepMemory === true;
		const egress = await bootEgressFor(again.accountId, again);
		await boot(
			sandboxId,
			async () => {
				if (hostId === undefined) throw new KantelError("unavailable", "The sandbox has no host to start on again");
				const placement = await (resumes ? backend.resume : backend.start).call(backend, sandboxId, {
					...sizingOf(again),
					env: again.env,
					eligibleHosts: [hostId],
					...egress.spec(),
					...(again.mounts === undefined ? {} : { mounts: backendMounts(again.mounts) }),
				});
				// Resumed from its memory: a kill made while it was stopped for the move reaches its command now.
				if (resumes) await sendPendingKills(sandboxId).catch(() => undefined);
				return placement;
			},
			undefined,
			{
				egressRevision: again.egressRevision,
				...egress.signing,
			},
			(latest) => ({ moving: undefined, ...owedStop(latest) }),
		).catch(() => undefined);
		// A boot that failed leaves it `error` with its move, which is undone: cleared, as the error leaves it.
		await patchSandbox(sandboxId, (latest) =>
			latest.moving?.operationId === operationId && latest.state === "error"
				? { ...latest, moving: undefined }
				: undefined,
		).catch(() => undefined);
	}

	/**
	 * Publishes move `operationId`'s sandbox, running on its new host, as a boot publishes one (`boot`): its egress
	 * reconciled before it runs, a delete meanwhile destroying it. Its snapshots from before stay on its old host, its
	 * history: none is what a later start or fork there takes, so its newest snapshot is let go.
	 */
	async function commitMove(
		sandboxId: string,
		operationId: string,
		placement: Placement,
		signingVersion?: number,
		signingState?: string,
	): Promise<StoredSandbox | undefined> {
		const latest = await store.sandboxes.get(sandboxId);
		const moving = latest?.moving;
		if (latest === undefined || moving?.operationId !== operationId) return latest;
		// Restarted there: the memory its commands ran in (a paused one's, a running one's its move stopped) is let go as
		// it is published on its new host, in that write (`memoryDropped`): a command another gateway starts there once it
		// runs is of the new generation, and the commands of the old one are killed, saying why, straight after (`boot`),
		// and by any later read or sweep. Whichever gateway commits the move (its own, or the sweep's for one whose gateway went)
		// does it, and nothing is put back.
		const drops = moving.from !== "stopped" && moving.keepMemory !== true;
		// Its memory kept: a kill made while it was stopped for the move (or paused before it) reaches its command, which
		// runs on its new machine already, before it is published (whatever happens to its publishing).
		if (moving.from !== "stopped" && moving.keepMemory === true)
			await sendPendingKills(sandboxId).catch(() => undefined);
		const sentSigningVersion = signingVersion ?? moving.signingVersion;
		const committed = await boot(
			sandboxId,
			async () => placement,
			undefined,
			{
				egressRevision: moving.egressRevision,
				...(sentSigningVersion === undefined ? {} : { signingVersion: sentSigningVersion }),
				...(signingState === undefined ? {} : { signingState }),
			},
			(latest) => ({
				moving: undefined,
				latestSnapshotId: undefined,
				latestSnapshotAt: undefined,
				pausedSnapshotId: undefined,
				// What became of its memory, as its move said before it began.
				moved: {
					at: now(),
					keptMemory: latest.moving?.keepMemory === true,
					...(latest.moving?.restartReason === undefined ? {} : { restartReason: latest.moving.restartReason }),
				},
				...(drops ? droppedMemory(latest, restartedByMove(moving.restartReason)) : {}),
				...owedStop(latest),
			}),
		);
		return committed;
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
				const outcome: MoveOutcome =
					backend.settleMove === undefined ? { state: "failed" } : await backend.settleMove(sandbox.id, operationId);
				if (outcome.state === "done") await commitMove(sandbox.id, operationId, outcome.placement);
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

	return { handlers, moveToHost, planMoveOf, settleStuckMove, moveNote };
}
