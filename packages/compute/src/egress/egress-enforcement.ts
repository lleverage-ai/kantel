/**
 * Whether a sandbox's host can enforce its egress and do its Git signing: a change its host can't take is refused
 * before it is written, and a sandbox found on a host that can't is stopped, its disk kept.
 */
import { KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import type { Placement, SandboxBackend } from "../backend.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { Stops } from "../stops.ts";
import type { StoredSandbox } from "../store.ts";
import { placedBase } from "../templates/base-status.ts";
import type { GatewayWork } from "../work.ts";

/** Why a sandbox whose host can't enforce its egress grants or protected variables is stopped. */
export const UNENFORCED = "Its host doesn't enforce egress grants or protected variables";
/** Why a microVM whose host can't apply its host-side Git signing configuration is stopped. */
export const UNSUPPORTED_SIGNING = "Its host doesn't support host-side Git signing";
/** What a host reports when it enforces egress grants and protected variables (`HOST_FEATURES` in @kantel/hosts). */
const EGRESS_POLICY_FEATURE = "egress-policy";
const GIT_SIGNING_FEATURE = "git-signing";

export interface EgressEnforcementOptions {
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "patchSandbox">;
	/** Stops a sandbox whose egress isn't what its host enforces. */
	readonly beginStop: Stops["beginStop"];
}

/** A stop of a sandbox whose egress, or signing, its host doesn't enforce (`enforceStop`). */
export interface EnforcedStop {
	/** Why, in words: what it is due to stop for, and what is shown once it is stopped. */
	readonly reason: string;
	/** Awaits the stop: never from inside the sandbox's own queued work, which the stop queues behind. */
	readonly wait?: boolean;
	/** A boot's, written with the intent, so the stop and its retries know the host. */
	readonly placement?: Placement;
	/**
	 * What else changes with the intent: a boot's (an upgrade's microVM, its type, which its stop and snapshot are then),
	 * or an undone upgrade's (the isolate's runs and stop times as they were, `restoreUpgrade`).
	 */
	readonly publishing?: (sandbox: StoredSandbox) => Partial<StoredSandbox>;
	/**
	 * Only while this holds (a settled create's attempt, `settleLostCreate`) is it made due to stop. Its move to
	 * `stopping`, which is what sends the stop, is then fenced to that intent and the lifecycle it was made in, which
	 * making it due doesn't move on and any later attempt does: so it stops the attempt it was decided for, never a
	 * later one.
	 */
	readonly fence?: (sandbox: StoredSandbox) => boolean;
}

export interface EgressEnforcement {
	/** Stops a sandbox as `evaluated` was found: whether it was still so. */
	enforceStop(
		evaluated: Pick<StoredSandbox, "id" | "state" | "egressRevision" | "signingFloor">,
		how: EnforcedStop,
	): Promise<boolean>;
	/** Whether a failure is the host's word that it can't enforce this at all. */
	unenforceable(error: unknown): boolean;
	requireEnforcing(sandboxes: readonly StoredSandbox[]): Promise<void>;
	requireSigningCapable(sandboxes: readonly StoredSandbox[]): Promise<void>;
}

export function createEgressEnforcement(options: EgressEnforcementOptions): EgressEnforcement {
	const { backend, now, beginStop } = options;
	const { keepGoing } = options.work;
	const { patchSandbox } = options.records;

	/** A refusal by a host that can't enforce egress grants or protected variables. */
	const unenforceable = (error: unknown) => error instanceof KantelError && error.code === "not_supported";

	/**
	 * Takes a sandbox whose machine may be running (starting, running, or in `error`) out of service because its egress,
	 * as stored, isn't what its host enforces (its host lacks the feature, or a boot couldn't get its egress there). It is
	 * first made due to stop now, durably (`stopsAt`, with `stopFor` the reason), so that whatever happens next it is stopped: then it is stopped as the
	 * sweep stops a sandbox past its time, and a stop that doesn't reach its host (its link lost) leaves it running and
	 * due, for the sweep to stop once its host is connected (and one whose gateway went before it was carried out, once
	 * its claim on it lapses, `STOP_LEASE_MS`).
	 *
	 * Only for what was found unenforceable: the sandbox in the state and at the `egressRevision` the refused delivery
	 * (or the boot) was for. A newer egress (a clear, a boot's fresh revision) or another lifecycle step since leaves it
	 * to its own delivery, and it answers `false`.
	 */
	async function enforceStop(
		evaluated: Pick<StoredSandbox, "id" | "state" | "egressRevision" | "signingFloor">,
		{ reason, wait = false, placement, publishing, fence = () => true }: EnforcedStop,
	): Promise<boolean> {
		const at = now();
		const due = await patchSandbox(evaluated.id, (current) =>
			fence(current) &&
			current.state === evaluated.state &&
			// One in `error` that is owed its delete is that delete's to end, which a stop would lose.
			current.deleteOwed === undefined &&
			current.egressRevision === evaluated.egressRevision &&
			current.signingFloor === evaluated.signingFloor &&
			// Its host revoked under its boot (`strandOn`): its boot ends it `error`, not a stop its host can't take.
			(placement === undefined || !(current.strandedOn ?? []).includes(placement.hostId))
				? {
						...current,
						...publishing?.(current),
						...(placement === undefined
							? {}
							: {
									hostId: placement.hostId,
									resources: placement.resources ?? current.resources,
									capabilities: placement.capabilities,
									...placedBase(placement),
								}),
						stopsAt: at,
						stopFor: reason,
					}
				: undefined,
		);
		if (due === undefined) return false;
		const lifecycle = due.lifecycle ?? 0;
		const still = (current: StoredSandbox) => current.stopFor === reason && (current.lifecycle ?? 0) === lifecycle;
		const began = await beginStop(due, { reason, still, handBack: true }).catch(
			loggedAs("stopping what its egress can't be enforced on", due.id),
		);
		if (began !== undefined) {
			if (wait) await began.work.catch(loggedAs("stopping what its egress can't be enforced on", due.id));
			else keepGoing(began.work, "spend-stop");
		}
		return true;
	}

	/**
	 * Refuses a change that needs its sandboxes' hosts to enforce egress grants or protected variables when one of them
	 * says it doesn't: it would drop them and carry on, and the change would show as applied. A sandbox on no host yet
	 * is placed only where they are enforced.
	 */
	async function requireEnforcing(sandboxes: readonly StoredSandbox[]): Promise<void> {
		const placed = sandboxes.filter(
			(sandbox) => sandbox.hostId !== undefined && (sandbox.state === "running" || sandbox.state === "starting"),
		);
		if (placed.length === 0) return;
		const { hosts } = await backend.capabilities();
		for (const sandbox of placed) {
			const host = hosts.find((each) => each.id === sandbox.hostId);
			// A backend that names no features (the stub) enforces what it is given however its sandboxes run.
			if (host?.features === undefined || host.features.includes(EGRESS_POLICY_FEATURE)) continue;
			throw new KantelError(
				"not_supported",
				`The sandbox ${sandbox.name}'s host (${host.name}) doesn't enforce egress grants or protected variables; upgrade its kantel-host first`,
			);
		}
	}

	async function requireSigningCapable(sandboxes: readonly StoredSandbox[]): Promise<void> {
		const placed = sandboxes.filter(
			(sandbox) =>
				sandbox.type === "microvm" &&
				sandbox.hostId !== undefined &&
				(sandbox.state === "running" || sandbox.state === "starting"),
		);
		if (placed.length === 0) return;
		const { hosts } = await backend.capabilities();
		for (const sandbox of placed) {
			const host = hosts.find((each) => each.id === sandbox.hostId);
			// A backend that names no features (the stub) accepts signing without host-feature checks.
			if (host?.features === undefined || host.features.includes(GIT_SIGNING_FEATURE)) continue;
			throw new KantelError(
				"not_supported",
				`The sandbox ${sandbox.name}'s host (${host.name}) doesn't support host-side Git signing; upgrade its kantel-host first`,
			);
		}
	}

	return { enforceStop, unenforceable, requireEnforcing, requireSigningCapable };
}
