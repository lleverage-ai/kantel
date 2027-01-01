/**
 * Boots: a sandbox in `starting` booted by its backend and published as it runs (or in `error`, saying why). The calls
 * that move it to `starting` are `starts.ts`'s, and the creates', moves', upgrades' and recreations'. What a start or
 * recovery boots it from and where is `boot-sources.ts`'s, and settling a boot whose gateway has gone quiet
 * `stuck-starts.ts`'s.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import { type BootOptions, isStartedCold, type Placement, type SandboxBackend } from "./backend.ts";
import {
	failedBootOutcome,
	lacking,
	lostMemorySaying,
	memoryLetGo,
	publishedState,
	type Sending,
	type SentConfig,
	sameAttempt,
	stoppedForLacking,
	unpublishedMachine,
} from "./boot-outcomes.ts";
import type { Commands } from "./commands/commands.ts";
import type { StickyDisks } from "./disks/sticky-disks.ts";
import type { Egress } from "./egress/egress.ts";
import { signingIn } from "./egress/egress-resolution.ts";
import { environmentIdsOf } from "./environments/environment-resolution.ts";
import type { EnvironmentSetup, Provisioning } from "./environments/environment-setup.ts";
import type { Events, Said } from "./events.ts";
import type { Failures } from "./failures.ts";
import { HOST_REVOKED_REASON } from "./hosts/host-admin.ts";
import { pooled } from "./hosts/pools.ts";
import { laterMountsAt, mountsAfter } from "./mounts/mount-statuses.ts";
import { portsAfter } from "./ports-kept.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import { placedBase } from "./templates/base-status.ts";
import { templateBootImage } from "./templates/templates.ts";
import type { GatewayWork } from "./work.ts";

/**
 * Why a sandbox whose guest agent stopped answering is in `error`: the host's words (how long, whether it is out of
 * memory), and what to do, which a host's reason may already say.
 */
export function unresponsiveReason(reported: string | undefined): string {
	const said = reported?.trim().replace(/\.$/, "") ?? "";
	const why = said === "" ? "Its guest agent stopped answering" : said;
	return /\brecover\b/i.test(why) ? why : `${why}. Recover it: a restart that keeps its disk`;
}

/** How many times a boot sends egress changed while it started (or tries again), before it is stopped instead. */
export const BOOT_RECONCILE_ROUNDS = 5;

/**
 * Template snapshot and image provenance as a placement outcome reports it (both live creates and lost-create
 * settlements, running or ended): a fresh boot clears the snapshot and uses the resolved base; a secondary runtime's
 * snapshot updates both `template.snapshotId` and (for base-image templates) `image`.
 */
export const placedTemplate = (
	sandbox: StoredSandbox,
	placement: Placement,
): Partial<Pick<StoredSandbox, "template" | "image">> => {
	if (placement.bootedFresh === true) {
		return {
			...(sandbox.template === undefined
				? {}
				: {
						template: (() => {
							const { snapshotId: _none, ...rest } = sandbox.template;
							return { ...rest, start: "boot" as const };
						})(),
					}),
			...(sandbox.templateBoot === undefined ? {} : { image: templateBootImage(sandbox.templateBoot) }),
		};
	}
	if (placement.templateSnapshotId !== undefined && sandbox.template !== undefined) {
		return {
			template: { ...sandbox.template, snapshotId: placement.templateSnapshotId, start: "snapshot" as const },
			...(placement.templateImage !== undefined && sandbox.templateBoot?.rootfsKey === undefined
				? { image: placement.templateImage }
				: {}),
		};
	}
	return {};
};

/**
 * What a sandbox's record says of the machine it runs as on `placement`, which has `has`. What its host doesn't say is
 * left as it was, and what the record says was applied only moves on.
 */
export function runningOn(sandbox: StoredSandbox, placement: Placement, has: SentConfig): Partial<StoredSandbox> {
	const { egressRevision: applied, signingVersion: signingApplied, signingState } = has;
	const outrun = signingApplied !== undefined && (sandbox.signingApplied ?? Number.NEGATIVE_INFINITY) > signingApplied;
	return {
		hostId: placement.hostId,
		// The pool its host was in as its backend admitted it there, where it says: the one it was kept to, or for one
		// from before pools, the one it landed in.
		...pooled(placement.poolId),
		// This run's machine, which fences a late report of an earlier one's exit (`reportExit`); none where not said.
		machineAt: placement.machineAt,
		resources: placement.resources ?? sandbox.resources,
		// A microVM's shape is what its machine runs as, where its backend says: a host that can't resize a stopped or
		// live-forked machine keeps the one it had, and its next restart, fork or revival reads that, not a size it asked for.
		...(sandbox.type === "microvm" && placement.resources !== undefined
			? {
					shape: {
						vcpus: placement.resources.vcpus,
						memoryMb: placement.resources.memoryMb,
						// Its disk too, so a fork or a start from its snapshot asks for the disk it has.
						...(placement.resources.diskGb > 0 ? { diskGb: placement.resources.diskGb } : {}),
					},
				}
			: {}),
		...placedTemplate(sandbox, placement),
		capabilities: placement.capabilities,
		// A fresh boot's agent answers; a machine that ran before this answer (a settled create) is as its host said.
		...(placement.reportedHealth?.unresponsive === true
			? { health: "unresponsive" as const, reason: unresponsiveReason(placement.reportedHealth.reason) }
			: { health: "ok" as const }),
		...(placement.reportedHealth?.healthAt === undefined ? {} : { healthAt: placement.reportedHealth.healthAt }),
		// What its root file system is now (a rebase moves it on); a backend that doesn't say leaves what it was.
		...placedBase(placement),
		...(sandbox.mounts === undefined
			? {}
			: {
					mounts: mountsAfter(sandbox.mounts, placement.mounts, {
						stored: sandbox.mountsAt,
						reported: placement.mountsAt,
					}),
					mountsAt: laterMountsAt(sandbox.mountsAt, placement.mountsAt),
				}),
		...(applied === undefined || (sandbox.egressApplied ?? Number.NEGATIVE_INFINITY) >= applied
			? {}
			: { egressApplied: applied }),
		...(outrun || signingApplied === undefined ? {} : { signingApplied }),
		...(outrun || signingState === undefined
			? {}
			: { signingAppliedState: signingState === "" ? undefined : signingState }),
	};
}

/** A boot's sizing from the record as it moved: its named size and, where it has one, its shape. */
export const sizingOf = (sandbox: StoredSandbox): Pick<BootOptions, "size" | "shape"> => ({
	...(sandbox.size === undefined ? {} : { size: sandbox.size }),
	...(sandbox.shape === undefined ? {} : { shape: sandbox.shape }),
});

/** The ports a boot keeps exposed as they were: those its sandbox's record lists. */
export const portsOf = ({ ports }: Pick<StoredSandbox, "ports">): Pick<BootOptions, "ports"> =>
	ports.length === 0 ? {} : { ports: ports.map(({ port }) => port) };

const FAILED_BOOT = "the sandbox failed to start";
type Transitioned = Awaited<ReturnType<SandboxRecords["transition"]>>;

export interface BootsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "droppedMemory" | "patchSandbox" | "transition" | "withState">;
	readonly commands: Pick<Commands, "killDroppedOf">;
	readonly egress: Pick<
		Egress,
		"deliverEgress" | "deliverSigning" | "enforceStop" | "hasPendingSigning" | "pushSigning" | "unenforceable"
	>;
	readonly environmentSetup: Pick<EnvironmentSetup, "provision">;
	readonly stickyDisks: Pick<StickyDisks, "noteStickyRuns" | "stickyAfter">;
	readonly failures: Failures;
	readonly saying: Events["saying"];
}

/** How a boot's sandbox is published once it runs. */
export interface BootPublishing {
	/** What `run` sent, read before it. */
	readonly sent: SentConfig;
	/** The record as this gateway last wrote it, where it did: its publishing may skip reading it (`transition`). */
	readonly written?: StoredSandbox;
	/** What else changes as it is published (an upgrade's microVM: its type, size and image). */
	readonly publishing?: (sandbox: StoredSandbox) => Partial<StoredSandbox>;
	/** Only while this holds is it published or its egress sent (a settlement's claim, `settleLostCreate`). */
	readonly still?: (sandbox: StoredSandbox) => boolean;
	/** What its publishing says after `sandbox.running`. */
	readonly says?: () => readonly Said[];
}

/** A machine a boot made, for its sandbox to be published by. */
interface BootedMachine {
	readonly sandboxId: string;
	readonly placement: Placement;
	readonly startup: computeSchema.SandboxStartup | undefined;
	/** What it has: what the boot sent, or what was sent since. */
	has: SentConfig;
	/**
	 * A record with what its publishing changes, which goes with every outcome once its machine exists: running, stopped
	 * for its egress, or `error` with its host revoked. An upgrade's isolate is gone by then, so none of them may say it
	 * is one. A drop of its memory (`memoryLetGo`) is written with it: its machine booted fresh.
	 */
	readonly published: (stored: StoredSandbox) => StoredSandbox;
	/** Whether a record is still this boot's to publish or stop. */
	readonly fence: (sandbox: StoredSandbox) => boolean;
	readonly says: () => readonly Said[];
}

export interface Boots {
	/**
	 * Boots a sandbox with `run`: `began` is the record as it was moved to (or read in) `starting` for this boot. Answers
	 * it running; undefined where it isn't, whatever became of it.
	 */
	boot(began: StoredSandbox, run: () => Promise<Placement>, how: BootPublishing): Promise<StoredSandbox | undefined>;
	/**
	 * `boot`, with the environments' set-up a start or recovery may do once it runs. `began` is the record as this gateway
	 * last wrote it.
	 */
	bootProvisioned(
		began: StoredSandbox,
		run: () => Promise<Placement>,
		provisioning: Provisioning | undefined,
		sent: SentConfig,
	): Promise<StoredSandbox | undefined>;
	/** The lease an ordinary boot's move to `starting` writes. */
	bootLease(latest: StoredSandbox): Pick<StoredSandbox, "booting">;
}

export function createBoots(options: BootsOptions): Boots {
	const { store, backend, now, saying } = options;
	const { keepGoing } = options.work;
	const { droppedMemory, patchSandbox, transition, withState } = options.records;
	const { killDroppedOf } = options.commands;
	const { fail } = options.failures;
	const { deliverEgress, deliverSigning, enforceStop, hasPendingSigning, pushSigning, unenforceable } = options.egress;
	const { provision } = options.environmentSetup;
	const { noteStickyRuns, stickyAfter } = options.stickyDisks;

	/**
	 * An ordinary boot's lease (`StoredSandbox.booting`), written with its move to `starting` from `latest`: said now, with
	 * the state it is booted from, and, from paused, what it was paused as, for its settling to put back. Kept from that move on (`claims.keep`), through the
	 * boot's preparation, queueing and publishing, so the sweep, on any gateway, never settles a boot this gateway is still
	 * at. Once it ends with the sandbox still `starting` (its preparation or publish failed, its host's answer was lost),
	 * the lease goes quiet, and the sweep settles it from what its host has (`settleStuckStart`).
	 */
	const bootLease = (latest: StoredSandbox): Pick<StoredSandbox, "booting"> => ({
		booting: {
			heartbeatAt: now(),
			from: latest.state,
			...(latest.state === "paused"
				? {
						paused: {
							...(latest.stoppedAt === undefined ? {} : { stoppedAt: latest.stoppedAt }),
							...(latest.pausedSnapshotId === undefined ? {} : { pausedSnapshotId: latest.pausedSnapshotId }),
							...(latest.size === undefined ? {} : { size: latest.size }),
							...(latest.shape === undefined ? {} : { shape: latest.shape }),
							...(latest.mounts === undefined ? {} : { mounts: latest.mounts }),
							...(latest.mountsAt === undefined ? {} : { mountsAt: latest.mountsAt }),
						},
					}
				: {}),
		},
	});

	/** `boot`, then, once it runs, the provisioning its create would have done (`provisionedAgain`). */
	async function bootProvisioned(
		began: StoredSandbox,
		run: () => Promise<Placement>,
		provisioning: Provisioning | undefined,
		sent: SentConfig,
	): Promise<StoredSandbox | undefined> {
		const booted = await boot(began, run, { sent, written: began });
		if (booted?.state === "running" && provisioning !== undefined)
			await provision(booted.id, provisioning.environments);
		return booted;
	}

	/** `lacking`, of a machine whose boot is to be published: none of what this backend can't send one that runs. */
	const lackingOf = ({ has, published }: BootedMachine, sandbox: StoredSandbox) =>
		lacking(published(sandbox), has, backend.policyUpdates !== undefined);

	/**
	 * Boots a sandbox in `starting` with `run`, and records `running`, or `error` when the boot fails. Either is recorded
	 * only while the sandbox is still `starting` in the lifecycle `began` has. A delete that landed meanwhile, on any
	 * gateway, therefore stands, and a later start of the sandbox is never overwritten by this one.
	 */
	async function boot(
		began: StoredSandbox,
		run: () => Promise<Placement>,
		{ sent, written, publishing, still = () => true, says = () => [] }: BootPublishing,
	): Promise<StoredSandbox | undefined> {
		let placement: Placement;
		const calledAt = now();
		try {
			placement = await run();
		} catch (error) {
			return bootFailed(began, error);
		}
		const machine: BootedMachine = {
			sandboxId: began.id,
			placement,
			// Its machine's phases, from this start: none where its backend didn't say, not a previous start's.
			startup:
				placement.startup === undefined
					? undefined
					: { ...placement.startup, totalMs: Math.max(placement.startup.hostMs, now() - calledAt) },
			has: sent,
			published: (stored) => {
				const why = memoryLetGo(stored, placement);
				const dropped =
					why === undefined ? stored : { ...stored, ...droppedMemory(stored, why), memoryDropping: undefined };
				return publishing === undefined ? dropped : { ...dropped, ...publishing(dropped) };
			},
			fence: (sandbox) => sameAttempt(began, sandbox) && still(sandbox),
			says,
		};
		let result: Transitioned | { readonly lost: undefined } | undefined;
		try {
			result = await publishOnceSent(machine, written);
		} catch (error) {
			if (!(error instanceof KantelError && error.code === "not_found")) {
				if (placement.bootedCold === true) await keepLetGo(began);
				throw error;
			}
			result = { lost: undefined };
		}
		if (result === undefined) return undefined;
		if ("lost" in result) {
			const becomes = unpublishedMachine(began, result.lost);
			if (becomes !== "left") {
				const only = becomes === "attempt destroyed" ? { attempt: began.lifecycle ?? 0 } : undefined;
				await backend.destroy(began.id, only).catch(loggedAs("destroying an unpublished machine", began.id));
			}
			return undefined;
		}
		const { moved, was } = result;
		if (moved.state === "error") return undefined;
		await nowRunning(moved, was);
		return moved;
	}

	/**
	 * Keeps, on a boot its host answered and the sweep is to settle, that its machine was booted from its disk, so the
	 * commands of the memory it had end as it is settled: a host that stamps no boots (`Placement.bootedAt`) said so only
	 * in that answer.
	 */
	const keepLetGo = (began: StoredSandbox) =>
		patchSandbox(began.id, (current) => {
			if (!sameAttempt(began, current) || current.state !== "starting" || current.memoryDropping !== undefined) {
				return undefined;
			}
			const memoryDropping = memoryLetGo(current, { bootedCold: true });
			return memoryDropping === undefined ? undefined : { ...current, memoryDropping };
		}).catch(loggedAs("keeping that memory went", began.id));

	/** Leaves the sandbox of a boot that failed as `failedBootOutcome` says, and answers it where that is in `error`. */
	async function bootFailed(began: StoredSandbox, error: unknown): Promise<StoredSandbox | undefined> {
		if (isStartedCold(error)) await keepLetGo(began);
		const failed = await fail(
			began.id,
			error,
			"starting",
			(current) => sameAttempt(began, current) && failedBootOutcome(error, current) !== "starting",
			// Written with its `error`, as its publishing would have. A resume had no drop pending, nor has a retry from
			// `error` of a start that failed before the drop: the backend's word is that the memory went.
			(current) =>
				failedBootOutcome(error, current) === "memory lost"
					? droppedMemory(current, current.memoryDropping ?? lostMemorySaying(FAILED_BOOT, current))
					: {},
		);
		if (failed !== undefined && failedBootOutcome(error, failed) === "memory lost") {
			await killDroppedOf(failed).catch(() => undefined);
		}
		return failed;
	}

	/**
	 * Publishes a booted machine's sandbox as `publishedState` says, on every try only while what it is published with is
	 * what its machine has: the usual case, in one write. `written` is its record as this gateway last wrote it.
	 */
	function publish(machine: BootedMachine, written?: StoredSandbox): Promise<Transitioned> {
		const { sandboxId, placement, startup, published, fence, says } = machine;
		const stateOf = (sandbox: StoredSandbox) => publishedState(sandbox, placement.hostId, lackingOf(machine, sandbox));
		return transition(
			sandboxId,
			"starting",
			(stored) => {
				const sandbox = published(stored);
				if (stateOf(stored) === "running") {
					return withState(sandbox, "running", {
						...runningOn(sandbox, placement, machine.has),
						startup,
						...(placement.stickyDisks === undefined
							? {}
							: { stickyDisks: stickyAfter(sandbox.stickyDisks ?? [], placement.stickyDisks) }),
					});
				}
				return withState(sandbox, "error", {
					reason: HOST_REVOKED_REASON,
					...portsAfter("host revoked"),
					// A move's record names the host it left until now. One never placed stays so, for a start to make it again.
					...(stored.hostId === undefined ? {} : { hostId: placement.hostId }),
				});
			},
			(sandbox) => fence(sandbox) && stateOf(sandbox) !== undefined,
			saying((next) =>
				next.state === "error"
					? [{ type: "sandbox.error", data: { previousState: "starting", reason: HOST_REVOKED_REASON } }]
					: [
							{
								type: "sandbox.running",
								data: { previousState: "starting", ...(startup === undefined ? {} : { startup }) },
							},
							// Running with an agent its host said doesn't answer (a settled create): said as `reportHealth` says it.
							...(next.health === "unresponsive"
								? [{ type: "sandbox.degraded" as const, data: { reason: next.reason } }]
								: []),
							...says(),
						],
			),
			written,
		);
	}

	/**
	 * Publishes a booted machine's sandbox once the machine has the sandbox's egress and Git signing as they are now. A
	 * change to either (a grant, an environment, the proxy settings, a signing key) isn't sent to a sandbox that is
	 * `starting`, so this sends what changed during the boot, and then what changed during that sending. Answers the last
	 * try's outcome. A machine that can't be given them (`stoppedForLacking`) is stopped rather than published, and the
	 * answer is undefined.
	 */
	async function publishOnceSent(
		machine: BootedMachine,
		written: StoredSandbox | undefined,
	): Promise<Transitioned | undefined> {
		const { placement, published, fence } = machine;
		let result = await publish(machine, written);
		for (let round = 0; "lost" in result && result.lost.state === "starting" && fence(result.lost); round++) {
			const { lost } = result;
			const sending = round < BOOT_RECONCILE_ROUNDS ? await sendLacking(machine, lost) : "spent";
			const reason = stoppedForLacking(sending, lackingOf(machine, lost));
			// Only for the egress and signing it has still: one changed since is sent next round.
			if (reason !== undefined && (await enforceStop(lost, { reason, placement, publishing: published, fence }))) {
				return undefined;
			}
			if (sending === "failed" || sending === "refused") {
				await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** round));
			}
			result = await publish(machine);
		}
		return result;
	}

	/** Sends a booted machine what it lacks of `sandbox`'s egress and Git signing, keeping `has` as what it has. */
	async function sendLacking(machine: BootedMachine, sandbox: StoredSandbox): Promise<Sending> {
		const lacks = lackingOf(machine, sandbox);
		try {
			if (lacks.egress) {
				await deliverEgress(sandbox);
				machine.has = { ...machine.has, egressRevision: sandbox.egressRevision };
			}
			if (lacks.signing) {
				const signing = await deliverSigning(machine.published(sandbox));
				if (signing !== undefined) {
					machine.has = { ...machine.has, signingVersion: signing.version, signingState: signing.state };
				}
			}
			return "sent";
		} catch (error) {
			return unenforceable(error) ? "refused" : "failed";
		}
	}

	/** What a sandbox just published running, from `was`, is owed now it runs. */
	async function nowRunning(sandbox: StoredSandbox, was: StoredSandbox): Promise<void> {
		// Its signing changed as it was published, committed to an environment before `signingFloor` was written: an
		// ordinary update, now it runs.
		if (
			sandbox.type === "microvm" &&
			(sandbox.signingFloor !== undefined ||
				sandbox.signingAppliedState !== undefined ||
				environmentIdsOf(sandbox).length > 0)
		) {
			const reading = store.environmentSigning(environmentIdsOf(sandbox));
			keepGoing(reading, "signing-versions", sandbox.id);
			const read = await reading.catch(() => undefined);
			// Where that isn't known it is sent what it has now, which changes nothing where it had it, and is tried again.
			if (read === undefined || hasPendingSigning(sandbox, signingIn(read, sandbox))) pushSigning([sandbox]);
		}
		// Its memory let go as it was published (a drop pending, or as a move's publishing says): the commands it ran
		// killed, saying why (and by any later read or sweep, if not now).
		if ((sandbox.memoryDropped?.generation ?? 0) > (was.memoryDropped?.generation ?? 0)) {
			await killDroppedOf(sandbox).catch(() => undefined);
		}
		// Its host uses its sticky disks: sent their new heads from now on.
		if (sandbox.stickyDisks !== undefined && sandbox.stickyDisks.length > 0) {
			keepGoing(noteStickyRuns(sandbox), "sticky-runs");
		}
	}

	return {
		boot,
		bootProvisioned,
		bootLease,
	};
}
