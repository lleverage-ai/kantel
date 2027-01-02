/**
 * A sandbox's machine started, resumed, recovered, stopped and deleted on its host, and what became of a start whose
 * answer was lost. It needs the hosts service, calls to the sandbox's host, how settings and placements are said, and
 * the ports to end, and keeps nothing.
 */
import {
	type BackendSettling,
	type BootOptions,
	bootDroppedMemory,
	type Placement,
	type SandboxBackend,
	type StartOutcome,
	startOutcomeUnknown,
	stopLeft,
	type TakenSnapshot,
} from "@kantel/compute";
import { isKantelError, KantelError } from "@kantel/contracts";
import { type BackendCalls, mayUse, pause } from "./backend-calls.ts";
import type { BackendPlacements } from "./backend-placements.ts";
import { type BackendSettings, mountsOf } from "./backend-settings.ts";
import { type HostSnapshot, snapshotId, takenOn } from "./backend-snapshots.ts";
import { DISK_COPY_TIMEOUT_MS } from "./checked-calls.ts";
import { hostWasAway, kantelErrorFromHost, leftOnHost, memoryDroppedOnHost, unanswered } from "./host-errors.ts";
import { mountHandoff } from "./mount-handoff.ts";
import type { PortRouter } from "./ports.ts";
import { HOST_FEATURES, HostMethods, type HostSandbox, type HostSandboxMemory } from "./protocol.ts";
import type { HostsService } from "./service.ts";

/** What a start whose gateway went quiet begins with when its host has it ended (`settleStart`). */
export const START_ENDED = "Its start was never seen through (its gateway went, or its host's answer was lost)";
/** How long a stop whose host is away waits for it to connect again before it fails (`whileHostAway`). */
export const STOP_RECONNECT_WAIT_MS = 120_000;
/** How many times a stop may reach its host (sent, and never answered) while the host comes and goes. */
const STOP_ATTEMPTS = 3;
/**
 * How long a stop that failed `unavailable`, with nothing saying its host was away, waits before asking whether the host
 * is connected: past a gateway cluster's heartbeat, so a replica's view of a host another one held is current.
 */
const HOST_SETTLE_MS = 3_000;
/** How long a stop waiting for its host waits between looks, and between sends. */
const HOST_RECONNECT_POLL_MS = 1_000;

export interface BackendBootsOptions {
	readonly hosts: Pick<HostsService, "hub" | "sandboxes">;
	readonly now: () => number;
	readonly ports?: PortRouter;
	readonly calls: Pick<BackendCalls, "call" | "featuresOf" | "tierOf">;
	readonly settings: Pick<BackendSettings, "egressOf">;
	readonly placements: BackendPlacements;
}

export interface BackendBoots
	extends Pick<SandboxBackend, "destroy" | "prepareRebase" | "recover" | "resume" | "start" | "stop"> {
	readonly settleStart: BackendSettling["start"];
}

export function createBackendBoots(options: BackendBootsOptions): BackendBoots {
	const { hosts, now } = options;
	const { call, featuresOf, tierOf } = options.calls;
	const { egressOf } = options.settings;
	const { placed, reportedRunning } = options.placements;

	async function boot(
		sandboxId: string,
		method: "sandbox.start" | "sandbox.resume",
		how: BootOptions,
		reset = false,
	): Promise<Placement> {
		const { hostId, tier, placed: found } = await tierOf(sandboxId);
		mayUse(hostId, how.eligibleHosts);
		// Its ports' exposures outlast its stop, so a request to one is told it is stopped (`PortRouter.fetch`). Those the
		// compute API still lists (`how.ports`) reach the new machine as they were, the same URL and token; the rest end as
		// it boots again, as a URL the API no longer lists, and can't hide, must not reach it.
		await options.ports?.forget(sandboxId, how.ports);
		const revision = how.egressRevision ?? how.egress?.revision;
		// Mounted again on the new machine, those its host can do; the host is read only when there are some.
		const wanted = mountsOf(how.mounts);
		const mounts = mountHandoff(wanted === undefined ? undefined : await featuresOf(hostId), wanted);
		// With a revision the host takes the boot's egress as stated, none being its default (a clear); an update read
		// before this boot, with an older revision, is refused after it.
		let sandbox: HostSandbox;
		try {
			const params = {
				...egressOf(how.egress),
				// The whole of it, an empty one too: what changed while it was stopped, or never reached its running machine.
				env: how.env,
				...(tier !== "microvm"
					? {}
					: {
							...(how.gitSigning === undefined ? {} : { gitSigning: { ...how.gitSigning } }),
							...(how.clearGitSigning === true ? { clearGitSigning: true } : {}),
							...(how.signingVersion === undefined ? {} : { signingVersion: how.signingVersion }),
						}),
				...(revision === undefined ? {} : { revision }),
				// Only a cold boot rebases; a host without image patching ignores the fields. With `rebaseTo` the host refuses
				// to land anywhere else.
				...(method === "sandbox.start" && how.rebase === true
					? { rebase: true, ...(how.rebaseTo === undefined ? {} : { rebaseTo: how.rebaseTo }) }
					: {}),
				// A recovery: a machine the host has running is reset and booted cold from its disk
				// (`HOST_FEATURES.guestHealth`; a host without it ignores the field).
				...(reset ? { reset: true } : {}),
				...(mounts.send.length === 0 ? {} : { mounts: mounts.send }),
			};
			sandbox = await call<HostSandbox>(sandboxId, method, params, { placed: found });
		} catch (error) {
			// Any boot that failed after its host let go of the sandbox's memory, as a host with the feature says: its
			// commands end with it. A host without the feature never says, and its failed boot kept the memory. Where its
			// features can't be read, it is taken at its word.
			if (
				isKantelError(error) &&
				memoryDroppedOnHost(error) &&
				(await featuresOf(hostId).then(
					(features) => features.includes(HOST_FEATURES.startMemoryDropped),
					() => true,
				))
			) {
				throw bootDroppedMemory(error);
			}
			// Sent and never answered: its host may have booted it, or let its memory go, so it is settled from what the host
			// says (`settleStart`), never failed on a guess.
			if (isKantelError(error) && unanswered(error)) throw startOutcomeUnknown(error);
			throw error;
		}
		// Its host had no memory of it left (it is kept in RAM, which a reboot empties), was to let it go, or never had any.
		const bootedCold = sandbox.source === "boot";
		const statuses = mounts.status(sandbox);
		try {
			const placement = await placed(sandboxId, sandbox, hostId, statuses === undefined ? {} : { mounts: statuses });
			return { ...placement, ...(bootedCold ? { bootedCold } : {}) };
		} catch (error) {
			throw isKantelError(error) && unanswered(error) ? startOutcomeUnknown(error, bootedCold) : error;
		}
	}

	/**
	 * `attempt`, sent again while it fails because its host isn't there (#737): not connected, or its connection gone
	 * while the call waited (a reconnect, a restart for an update). Each send's own failure decides, never the hub's view
	 * of the host alone: away is what the hub holding the host said (`hostWasAway`, carried across replicas), or, for a
	 * failure that doesn't say (an unreachable peer replica), the host not connected once `HOST_SETTLE_MS` has passed. Any
	 * other failure is final: the host's own refusal, or a timeout with it connected. While away it is sent again every
	 * `HOST_RECONNECT_POLL_MS` the host looks connected, so a view that lags (a replica's of a host another holds) only
	 * costs a send that fails again, until `STOP_RECONNECT_WAIT_MS` has passed since the host was last reached; then it
	 * fails as before. A send the host may have taken (`unanswered`) counts against `STOP_ATTEMPTS`; one that never left
	 * doesn't. A host that carried out the stop it never answered (kantel-host runs a stop on past its connection) has the
	 * sandbox stopped, and answers the next with a snapshot of its disk (`HOST_FEATURES.guestHealth`).
	 */
	async function whileHostAway<T>(hostId: string, attempt: () => Promise<T>): Promise<T> {
		let reached = 0;
		let until: number | undefined;
		for (;;) {
			try {
				return await attempt();
			} catch (error) {
				if (!isKantelError(error) || error.code !== "unavailable") throw error;
				// Its host answered, and its machine is down: there is nothing left to stop.
				if (leftOnHost(error) !== undefined) throw error;
				if (unanswered(error)) {
					reached += 1;
					until = undefined;
				}
				if (reached >= STOP_ATTEMPTS) throw error;
				if (!hostWasAway(error)) {
					await pause(HOST_SETTLE_MS, undefined);
					if (hosts.hub.connected(hostId)) throw error;
				}
				until ??= now() + STOP_RECONNECT_WAIT_MS;
				do {
					if (now() >= until) throw error;
					await pause(HOST_RECONNECT_POLL_MS, undefined);
				} while (!hosts.hub.connected(hostId));
			}
		}
	}

	/**
	 * Whether a stopped sandbox's host holds the memory image it was paused with, there to resume, as the host checks it
	 * (`sandbox.memory`, `HOST_FEATURES.sandboxMoveMemory`): `unknown` where the host can't check it.
	 */
	async function memoryHeld(sandboxId: string, hostId: string): Promise<"held" | "gone" | "unknown"> {
		if (!(await featuresOf(hostId)).includes(HOST_FEATURES.sandboxMoveMemory)) return "unknown";
		try {
			const told = await call<HostSandboxMemory>(sandboxId, HostMethods.sandboxMemory, { sandboxId });
			return told.memory ? "held" : "gone";
		} catch (error) {
			// One configured not to move memory refuses it: it can't check.
			if (isKantelError(error, "not_supported")) return "unknown";
			throw error;
		}
	}

	return {
		async settleStart(sandboxId): Promise<StartOutcome> {
			const placement = await hosts.sandboxes.placement(sandboxId);
			// No host has it: nothing runs it, and nothing holds its memory.
			if (placement === undefined) {
				return { state: "ended", hostState: "error", memory: "gone", reason: `${START_ENDED}, and no host has it` };
			}
			// As its host has it now. A host still booting it answers once it is done (kantel-host holds the sandbox for the
			// whole boot); one away, or not answering, is asked again by a later sweep.
			let sandbox: HostSandbox;
			try {
				sandbox = await call<HostSandbox>(sandboxId, HostMethods.get);
			} catch (error) {
				if (!isKantelError(error, "not_found")) throw error;
				return {
					state: "ended",
					hostState: "error",
					memory: "gone",
					reason: `${START_ENDED}, and its host has it no more`,
				};
			}
			if (sandbox.state === "running") {
				return { state: "running", placement: await reportedRunning(sandboxId, sandbox, placement) };
			}
			if (sandbox.state !== "stopped" && sandbox.state !== "error" && sandbox.state !== "deleted") {
				return { state: "pending" };
			}
			const error =
				typeof sandbox.error === "string" && sandbox.error !== "" ? `: ${sandbox.error.slice(0, 1000)}` : "";
			const stopped = sandbox.state === "stopped";
			return {
				state: "ended",
				hostState: stopped ? "stopped" : "error",
				// A boot that let its memory go, or a machine that exited, cleared its flag (`HostSandbox.memory`). One still set
				// is only the record's word: its memory image may be gone since (a reboot empties the spool it is in).
				memory: sandbox.memory !== true ? "gone" : stopped ? await memoryHeld(sandboxId, placement.hostId) : "unknown",
				reason: `${START_ENDED}, and its host has it ${String(sandbox.state)}${error}`,
			};
		},
		start: (sandboxId, how) => boot(sandboxId, "sandbox.start", how),
		async prepareRebase(sandboxId, { eligibleHosts, rebaseTo }) {
			const { hostId } = await tierOf(sandboxId);
			mayUse(hostId, eligibleHosts);
			// A host's sandbox is on host images: without a version to land on (the index unread, or naming no stable host
			// release) a rebase would land on whatever the host has, so it's refused before the sandbox stops.
			if (rebaseTo === undefined) {
				throw new KantelError(
					"unavailable",
					"Kantel's base image index names no stable host images now, so there's no latest base to restart on: try again later",
				);
			}
			// Asked now rather than read from the hello's facts, which an update since has left behind, and for this sandbox:
			// its tier's images, which a host config naming its root filesystem by path can hold back.
			const images = await hosts.hub
				.call<{ version?: string; state?: string }>(hostId, HostMethods.hostImages, { sandboxId })
				.catch((error: unknown) => {
					const mapped = kantelErrorFromHost(error);
					throw isKantelError(mapped, "not_supported")
						? new KantelError(
								"not_supported",
								`The host its disk is on (${hostId}) doesn't patch its images: turn on imagePatching in its config, or update kantel-host`,
							)
						: mapped;
				});
			const have = images.version ?? "";
			if (have !== rebaseTo) {
				throw new KantelError(
					"unavailable",
					`The host its disk is on (${hostId}) has images ${have === "" ? "that aren't versioned" : have}, not ${rebaseTo}, yet: try again once it has taken the update`,
				);
			}
			// Unknown when the host doesn't say: its start then refuses a machine still running on other images.
			return images.state === undefined ? {} : { running: images.state === "running" };
		},
		resume: (sandboxId, how) => boot(sandboxId, "sandbox.resume", how),
		recover: (sandboxId, how) => boot(sandboxId, "sandbox.start", how, true),
		async stop(sandboxId, { keepMemory, waitForHost, egressRevision }): Promise<TakenSnapshot> {
			const { tier, hostId, placed: found } = await tierOf(sandboxId);
			if (keepMemory && tier !== "microvm") throw new KantelError("not_supported", "An isolate can't pause");
			// A stopped sandbox's ports stay exposed while it is stopped, so a request to one is told so and why (its idle
			// stop, say) rather than that nothing is there; nothing reaches a stopped machine.
			// As long as a disk copy: a stop's automatic snapshot copies the whole disk. Given up on at 120 s, the stop
			// failed here while the host went on and stopped it.
			const send = () =>
				call<HostSnapshot>(
					sandboxId,
					"sandbox.stop",
					{
						snapshotId: snapshotId(),
						memory: keepMemory,
						...(egressRevision === undefined ? {} : { revision: egressRevision }),
					},
					// Sent again, it is for the one it was to stop, never another made there since.
					{ timeoutMs: DISK_COPY_TIMEOUT_MS, placed: found },
				);
			const snap = await (waitForHost === true ? whileHostAway(hostId, send) : send()).catch((error: unknown) => {
				const left = leftOnHost(error);
				throw left !== undefined && isKantelError(error) ? stopLeft(error, left) : error;
			});
			// Whether it kept the memory, said either way: a host that couldn't pause the machine stopped it cold.
			return {
				...takenOn(hostId, snap),
				memory: snap.memory === true,
				...(snap.memoryKept === true ? { memoryKept: true } : {}),
			};
		},
		async destroy(sandboxId, destroyOptions) {
			await options.ports?.forget(sandboxId);
			try {
				await hosts.sandboxes.delete(sandboxId, destroyOptions);
			} catch (error) {
				if (!(error instanceof KantelError && error.code === "not_found")) throw error;
			}
		},
	};
}
