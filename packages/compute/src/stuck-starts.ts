/**
 * Boots whose gateway has gone quiet: which of them the sweep may settle, the lease one begun without is given, and its
 * settling from what its host has. The boots themselves are `boots.ts`'s, and a create's settling `recreations.ts`'s.
 */
import { KantelError } from "@kantel/contracts";
import type { SandboxBackend } from "./backend.ts";
import { lostMemorySaying } from "./boot-outcomes.ts";
import type { Boots } from "./boots.ts";
import type { SandboxClaims } from "./claims.ts";
import type { Commands } from "./commands/commands.ts";
import type { EnvironmentSetup } from "./environments/environment-setup.ts";
import type { Events } from "./events.ts";
import type { Failures } from "./failures.ts";
import { neverPlaced, type SandboxRecords } from "./sandbox-records.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import type { GatewayWork } from "./work.ts";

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

export interface StuckStartsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly work: Pick<GatewayWork, "track">;
	readonly records: Pick<SandboxRecords, "droppedMemory" | "patchSandbox" | "transition" | "withState">;
	readonly claims: Pick<SandboxClaims, "takeOver">;
	readonly commands: Pick<Commands, "killDroppedOf" | "sendPendingKills">;
	readonly environmentSetup: Pick<EnvironmentSetup, "provision">;
	readonly boots: Pick<Boots, "boot">;
	readonly failures: Failures;
	readonly saying: Events["saying"];
}

export interface StuckStarts {
	/** Gives a boot with no lease (begun before they were kept) one, said at `at`. */
	leaseStart(sandbox: StoredSandbox, at: number): Promise<StoredSandbox | undefined>;
	/** Settles a boot whose gateway has gone quiet, from what its host has. */
	settleStuckStart(sandbox: StoredSandbox): Promise<void>;
}

export function createStuckStarts(options: StuckStartsOptions): StuckStarts {
	const { store, backend, claims, saying } = options;
	const { track } = options.work;
	const { droppedMemory, patchSandbox, transition, withState } = options.records;
	const { killDroppedOf, sendPendingKills } = options.commands;
	const { provision } = options.environmentSetup;
	const { boot } = options.boots;
	const { fail } = options.failures;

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

	return { leaseStart, settleStuckStart };
}
