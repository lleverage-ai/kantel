/**
 * Boots: a sandbox in `starting` booted by its backend and published as it runs (or in `error`, saying why), and what
 * a start or recovery boots it from and where. The calls that move it to `starting` are `starts.ts`'s, and the creates',
 * moves', upgrades' and recreations'. A boot whose gateway has gone quiet is settled here from what its host has.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError, placementError } from "@kantel/contracts";
import type { Principal } from "./auth.ts";
import {
	type BootOptions,
	isStartedCold,
	type Placement,
	type SandboxBackend,
	type SandboxSpec,
	type SandboxTemplateBoot,
} from "./backend.ts";
import {
	failedBootOutcome,
	lacking,
	memoryLetGo,
	publishedState,
	type Sending,
	type SentConfig,
	sameAttempt,
	stoppedForLacking,
	unpublishedMachine,
} from "./boot-outcomes.ts";
import type { SandboxClaims } from "./claims.ts";
import type { Commands } from "./commands/commands.ts";
import type { StickyDisks } from "./disks/sticky-disks.ts";
import type { Egress } from "./egress/egress.ts";
import { signingIn } from "./egress/egress-resolution.ts";
import { environmentIdsOf } from "./environments/environment-resolution.ts";
import type { EnvironmentSetup, Provisioning } from "./environments/environment-setup.ts";
import type { Events, Said } from "./events.ts";
import type { Failures } from "./failures.ts";
import { HOST_REVOKED_REASON } from "./hosts/host-admin.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import { pooled } from "./hosts/pools.ts";
import { laterMountsAt, mountsAfter } from "./mounts/mount-statuses.ts";
import { portsAfter } from "./ports-kept.ts";
import { neverPlaced, type SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshots/snapshot-bytes.ts";
import { hostRef, refHost } from "./snapshots/snapshot-refs.ts";
import type { Snapshots } from "./snapshots/snapshots.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import { placedBase } from "./templates/base-status.ts";
import { templateBootImage } from "./templates/templates.ts";
import type { GatewayWork } from "./work.ts";

/** A sandbox whose making from another failed, with nothing left to make it from. */
export const NEVER_MADE =
	"This sandbox was never made from its source, and there's no snapshot left to make it from; fork or create it again";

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

/** What the commands that ran in a sandbox's memory say once a boot that didn't run, for `why`, lost that memory. */
const lostMemorySaying = (why: string, { booting, pausedSnapshotId }: StoredSandbox): string =>
	`kantel: killed: ${why}, and its host let go of ${
		booting?.paused !== undefined || pausedSnapshotId !== undefined ? "the memory it was paused with" : "its memory"
	}, and its processes with it\n`;
const FAILED_BOOT = "the sandbox failed to start";
const UNSEEN_START = "the sandbox's start was never seen through";

/**
 * How much longer a create with no lease is left before it counts as quiet than a create with one. A gateway from before
 * creates kept leases may still be at it, waiting this long for a host to fetch a snapshot with nothing placed yet.
 */
const UNLEASED_CREATE_MS = 15 * 60_000;

/** Whether a boot is all that is under way on a sandbox: `starting`, with no move, upgrade or stop of its own. */
const booting = (sandbox: StoredSandbox): boolean =>
	sandbox.state === "starting" &&
	sandbox.moving === undefined &&
	sandbox.upgrading === undefined &&
	sandbox.stopFor === undefined;

/**
 * A create (or fork) the sweep may settle: one never placed (`neverPlaced`), so a backend's word on its create is the
 * only word there is to wait for.
 */
export const unsettledCreate = (sandbox: StoredSandbox): boolean => booting(sandbox) && neverPlaced(sandbox);

/** An ordinary boot the sweep may settle (a start, resume, recovery or restart on the latest base): one placed before. */
const unsettledStart = (sandbox: StoredSandbox): boolean => booting(sandbox) && !neverPlaced(sandbox);

type Transitioned = Awaited<ReturnType<SandboxRecords["transition"]>>;

export interface BootsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing" | "track">;
	readonly records: Pick<SandboxRecords, "droppedMemory" | "patchSandbox" | "transition" | "withState">;
	readonly claims: Pick<SandboxClaims, "takeOver">;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "mayShare" | "poolOfSandbox" | "refusesNewVms" | "requireHosts">;
	readonly commands: Pick<Commands, "killDroppedOf" | "sendPendingKills">;
	readonly egress: Pick<
		Egress,
		"deliverEgress" | "deliverSigning" | "enforceStop" | "hasPendingSigning" | "pushSigning" | "unenforceable"
	>;
	readonly environmentSetup: Pick<EnvironmentSetup, "provision">;
	readonly snapshots: Pick<Snapshots, "readyRef">;
	readonly snapshotBytes: Pick<SnapshotBytes, "snapshotCopiesOf">;
	readonly stickyDisks: Pick<StickyDisks, "noteStickyRuns" | "stickyAfter" | "stickySpecOf">;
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
	/** Boots one its backend has with `booted`, or makes one that was never placed as its create would have. */
	bootAgain(
		sandbox: StoredSandbox,
		boot: BootOptions,
		booted: (boot: BootOptions) => Promise<Placement>,
	): Promise<Placement>;
	/** The hosts a start or recovery may boot it on. */
	hostsToBoot(principal: Principal, sandbox: StoredSandbox): Promise<string[]>;
	/** The snapshot a start or recovery makes it from, if any. */
	latestRef(sandbox: StoredSandbox): Promise<string | undefined>;
	/** The lease an ordinary boot's move to `starting` writes. */
	bootLease(latest: StoredSandbox): Pick<StoredSandbox, "booting">;
	/** Gives a boot with no lease (begun before they were kept) one, said at `at`. */
	leaseStart(sandbox: StoredSandbox, at: number): Promise<StoredSandbox | undefined>;
	/** Settles a boot whose gateway has gone quiet, from what its host has. */
	settleStuckStart(sandbox: StoredSandbox): Promise<void>;
}

export function createBoots(options: BootsOptions): Boots {
	const { store, backend, now, claims, saying } = options;
	const { keepGoing, track } = options.work;
	const { droppedMemory, patchSandbox, transition, withState } = options.records;
	const { ensureHosts, mayShare, poolOfSandbox, refusesNewVms, requireHosts } = options.hosts;
	const { killDroppedOf, sendPendingKills } = options.commands;
	const { fail } = options.failures;
	const { deliverEgress, deliverSigning, enforceStop, hasPendingSigning, pushSigning, unenforceable } = options.egress;
	const { provision } = options.environmentSetup;
	const { readyRef } = options.snapshots;
	const { snapshotCopiesOf } = options.snapshotBytes;
	const { noteStickyRuns, stickyAfter, stickySpecOf } = options.stickyDisks;

	/**
	 * The snapshot a start or recovery makes the sandbox from:
	 *
	 * | Sandbox | Snapshot |
	 * | --- | --- |
	 * | has a snapshot of its own | its newest |
	 * | placed before, with none | none: its host has its disk |
	 * | never placed, a plain create | none: its image, as its create had |
	 * | never placed, made from a snapshot | that snapshot |
	 * | never placed, made from a running sandbox, or its source's snapshot has gone | refused, rather than started empty |
	 *
	 * A snapshot on an account's own host stays there: the boot is routed to that host, or refused while it is unreachable.
	 */
	async function latestRef(sandbox: StoredSandbox): Promise<string | undefined> {
		if (sandbox.latestSnapshotId !== undefined) {
			const latest = await store.snapshots.get(sandbox.latestSnapshotId);
			return latest === undefined ? undefined : hostRef(latest);
		}
		if (!neverPlaced(sandbox) || sandbox.source === undefined) return undefined;
		const from = sandbox.source.snapshotId;
		const source = from === undefined ? undefined : await store.snapshots.get(from);
		if (source === undefined || source.retiring?.settling) throw new KantelError("conflict", NEVER_MADE);
		return readyRef(source);
	}

	/**
	 * The hosts a start or recovery may boot the sandbox on: as for its create when it was never placed and isn't made
	 * from a snapshot (the account's own hosts first, online ones only), else any qualifying host, so a backend that
	 * holds its disk or snapshot finds its own host among them.
	 */
	async function hostsToBoot(principal: Principal, sandbox: StoredSandbox): Promise<string[]> {
		const affine = !neverPlaced(sandbox) || sandbox.source !== undefined;
		return requireHosts(await ensureHosts(), {
			accountId: sandbox.accountId,
			type: sandbox.type,
			labels: sandbox.hostLabels,
			affine,
			shared: await mayShare(principal),
			pin: sandbox.hostPin,
			// Placed afresh, in its pool again.
			pool: affine ? undefined : await poolOfSandbox(sandbox),
		});
	}

	/**
	 * Boots a sandbox for a start or recovery with `boot`: `booted` where a backend has it, or, when it was never placed
	 * (`neverPlaced`), made as its create would make it (from its source's snapshot, `latestRef`, or its image, or its
	 * template's base and setup as its create resolved them, booted fresh, at its own size and shape), placed as a create
	 * is, since no backend has it to start. `sandbox` is the record as the boot moved it (a restart's new size and shape
	 * included), and `boot` its sizing.
	 */
	async function bootAgain(
		sandbox: StoredSandbox,
		boot: BootOptions,
		booted: (boot: BootOptions) => Promise<Placement>,
	): Promise<Placement> {
		if (!neverPlaced(sandbox)) return booted(boot);
		const stored = sandbox.source === undefined ? sandbox.templateBoot : undefined;
		let template:
			| Omit<SandboxTemplateBoot, "snapshot" | "snapshotHosts" | "hostSnapshots" | "hostSnapshotImages">
			| undefined;
		let eligibleHosts = boot.eligibleHosts;
		if (stored !== undefined) {
			const { holders, ...fresh } = stored;
			template = fresh;
			// A custom image boots only where it was built: on its holders the sandbox may still use.
			if (holders !== undefined) {
				eligibleHosts = holders.filter((hostId) => boot.eligibleHosts.includes(hostId));
				if (eligibleHosts.length === 0) {
					throw placementError(
						"unavailable",
						"host_unavailable",
						"No host this sandbox may use holds its template's image now; make a new sandbox from the template once it's built",
					);
				}
			}
		}
		// From a saved snapshot named by its ID alone: on its holders in its pool, or a host that fetches it, as its create.
		const source =
			sandbox.source?.snapshotId === undefined || boot.fromSnapshot === undefined
				? undefined
				: await store.snapshots.get(sandbox.source.snapshotId);
		let fromCopies: Pick<SandboxSpec, "fromSnapshot" | "snapshotCopies"> = {};
		// Either kind of ref: an older one names its host and is never fetched, but goes on a copy held under it too.
		if (source?.ref !== undefined && (refHost(source.ref) !== undefined || source.hostId !== undefined)) {
			const known = await ensureHosts();
			const poolId = sandbox.poolId ?? source.poolId;
			const copies = await snapshotCopiesOf(source, known, poolId);
			fromCopies = { fromSnapshot: source.ref, snapshotCopies: copies };
			// On a host that would fetch it, it is a new VM there.
			if (sandbox.type === "microvm") {
				const refusing = new Set(known.filter(refusesNewVms).map((host) => host.id));
				for (const holder of copies.holders) refusing.delete(holder.hostId);
				eligibleHosts = eligibleHosts.filter((hostId) => !refusing.has(hostId));
			}
			if (poolId !== undefined) {
				const inPool = new Set(known.filter((host) => host.poolId === poolId).map((host) => host.id));
				eligibleHosts = eligibleHosts.filter((hostId) => inPool.has(hostId));
			}
		}
		const placement = await backend.create({
			...boot,
			...fromCopies,
			// This attempt, as the boot moved it to starting.
			attempt: sandbox.lifecycle ?? 0,
			eligibleHosts,
			// Placed afresh (from its source's snapshot too): in its pool, kept to it as the host admits it.
			...pooled(sandbox.poolId),
			sandboxId: sandbox.id,
			accountId: sandbox.accountId,
			type: sandbox.type,
			subdomain: sandbox.subdomain,
			...(boot.shape === undefined ? {} : { shape: boot.shape }),
			...(sandbox.image === undefined ? {} : { image: sandbox.image }),
			...(template === undefined ? {} : { template: { ...template } }),
			...(await stickySpecOf(sandbox)),
		});
		// Made again from its template's base, its setup run: no longer the snapshot its create was to start from.
		return template === undefined || sandbox.template?.start !== "snapshot"
			? placement
			: { ...placement, bootedFresh: true };
	}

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
			await provision(booted.id, provisioning.environments).catch(() => undefined);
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
				await backend.destroy(began.id, only).catch(() => undefined);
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
		}).catch(() => undefined);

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

	/**
	 * A boot left `starting` with no lease (`booting`): one begun by a gateway from before leases were kept, which may
	 * still be at it. Given one, said now, so it is settled only once it has gone as long quiet as a boot with a lease
	 * would have (`settleStuckStart`), or, a create, longer (`UNLEASED_CREATE_MS`).
	 */
	async function leaseStart(sandbox: StoredSandbox, at: number): Promise<StoredSandbox | undefined> {
		const lifecycle = sandbox.lifecycle ?? 0;
		return patchSandbox(sandbox.id, (latest) =>
			booting(latest) &&
			(latest.lifecycle ?? 0) === lifecycle &&
			latest.booting === undefined &&
			latest.recreating === undefined
				? { ...latest, booting: { heartbeatAt: neverPlaced(latest) ? at + UNLEASED_CREATE_MS : at } }
				: undefined,
		);
	}

	/**
	 * Settles an ordinary boot that was left `starting` and whose lease has gone quiet (`booting.heartbeatAt`): its publish
	 * failed, its host's answer was lost (`isStartOutcomeUnknown`), or its gateway went. The sweep calls this. It asks the
	 * host what it has now (`BackendSettling.start`), and never acts on the host:
	 *
	 * | The host has the sandbox | The sandbox becomes |
	 * | --- | --- |
	 * | running | `running`, published as its own boot would have done (`boot`) |
	 * | stopped, with the memory it was paused with | `paused`, with its pause's time, snapshot, size and mounts |
	 * | stopped but not known to hold that memory, failed, or not at all | `error`, with the host's reason |
	 * | starting or stopping, or the host doesn't answer | still `starting`, for a later sweep |
	 *
	 * Where the host says the memory of a paused sandbox went, the `error` records that, and the commands that ran in that
	 * memory are killed, saying why.
	 *
	 * This gateway takes the lease first and keeps it while it asks the host, so another gateway's sweep leaves the boot
	 * alone. Each outcome is one write, made only while the record is still of the boot this read (its `lifecycle`) and the
	 * lease is still this gateway's. The write therefore never lands over a publish, a stop, a later boot, the original
	 * gateway coming back, or another gateway's settling.
	 */
	async function settleStuckStart(sandbox: StoredSandbox): Promise<void> {
		const { settling } = backend;
		if (settling === undefined) return;
		const claim = await claims.takeOver("booting", sandbox, unsettledStart);
		if (claim === undefined) return;
		// Each outcome is written only while the lease is the one this sweep holds.
		const held = claim.mine;
		let settled = false;
		try {
			await track([sandbox.id], async () => {
				const outcome = await settling.start(sandbox.id);
				if (outcome.state === "pending") return;
				settled = true;
				claim.end();
				const read = await store.sandboxes.get(sandbox.id);
				if (read === undefined || !held(read)) return;
				if (outcome.state === "running") {
					// Resumed: a kill made while it was paused reaches the command its memory kept, as its boot would have sent it.
					await sendPendingKills(read, outcome.placement).catch(() => undefined);
					// What egress its boot sent isn't known: its boot sends what it has now before it runs.
					const booted = await boot(read, async () => outcome.placement, {
						sent: { egressRevision: undefined },
						still: held,
					});
					// Its environments' files now it runs; their repositories wait for a start by someone who may clone them.
					if (booted?.state === "running") await provision(booted.id, []).catch(() => undefined);
					return;
				}
				const { reason } = outcome;
				// Paused again only where its host has checked the memory it was paused with is there to resume.
				if (outcome.hostState === "stopped" && outcome.memory === "held") {
					await transition(
						sandbox.id,
						"starting",
						(current) => {
							const paused = current.booting?.paused;
							// Its ports as its stop kept them: its relay's exposures are kept for them too (`BootOptions.ports`).
							const restored = withState(current, "paused", {
								reason,
								...(paused === undefined
									? {}
									: {
											pausedSnapshotId: paused.pausedSnapshotId,
											size: paused.size,
											shape: paused.shape,
											mounts: paused.mounts,
											mountsAt: paused.mountsAt,
										}),
							});
							// Paused when it was, not now: its machine has been as its pause left it since.
							const stoppedAt = paused?.stoppedAt ?? current.stoppedAt;
							return stoppedAt === undefined ? restored : { ...restored, stoppedAt };
						},
						held,
						saying(() => [{ type: "sandbox.paused", data: { previousState: "starting", reason } }]),
					);
					return;
				}
				// Started from paused and its memory gone with it: the drop recorded with its `error`, as a boot's would be. A boot
				// begun by an older gateway didn't say it was paused: commands still running say so, as only a pause keeps them.
				const wasPaused =
					read.memoryDropping !== undefined ||
					read.booting?.paused !== undefined ||
					(await store.commands.list({ sandboxId: sandbox.id, state: "running" })).length > 0;
				// Only where its host says that memory is gone: one it can't check is neither promised nor written off, and a
				// resume finds out.
				const lostMemory = (current: StoredSandbox) =>
					outcome.memory === "gone" &&
					(wasPaused || current.memoryDropping !== undefined || current.booting?.paused !== undefined);
				const failed = await fail(sandbox.id, new KantelError("unavailable", reason), "starting", held, (current) =>
					lostMemory(current)
						? droppedMemory(current, current.memoryDropping ?? lostMemorySaying(UNSEEN_START, current))
						: {},
				);
				if (
					failed?.memoryDropped !== undefined &&
					failed.memoryDropped.generation > (read.memoryDropped?.generation ?? 0)
				) {
					await killDroppedOf(failed).catch(() => undefined);
				}
			});
		} finally {
			claim.end();
			// Not settled (its host can't say yet): let go, quiet as it was, for the next sweep on any gateway.
			if (!settled) await claim.letGo();
		}
	}

	return {
		boot,
		bootProvisioned,
		bootAgain,
		hostsToBoot,
		latestRef,
		bootLease,
		leaseStart,
		settleStuckStart,
	};
}
