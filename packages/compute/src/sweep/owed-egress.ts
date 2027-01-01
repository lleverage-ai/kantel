/**
 * Egress rules and Git signing that didn't get through to a sandbox's host, sent again by a sweep as they are now. What
 * is behind is for the record to say, and sending it is `egress/egress-delivery.ts`'s; nothing is kept here.
 */
import type { SandboxBackend } from "../backend.ts";
import type { Egress } from "../egress/egress.ts";
import { egressBehind } from "../egress/egress-delivery.ts";
import { environmentIdsOf, signingVersionOf } from "../environments/environment-resolution.ts";
import type { StoredSandbox, SweepSandboxSummary } from "../store.ts";
import type { Scan } from "./scan.ts";

export interface OwedEgressOptions {
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly egress: Pick<
		Egress,
		| "delivering"
		| "deliveringSigning"
		| "hasPendingSigning"
		| "markSigningApplied"
		| "pushEgress"
		| "pushSigning"
		| "signingStateToken"
	>;
}

export interface OwedEgress {
	egressOwed(sandbox: SweepSandboxSummary | StoredSandbox): boolean;
	sendEgressIfBehind(scan: Scan, summary: SweepSandboxSummary): Promise<void>;
	reconcileSigningIfDue(scan: Scan, summary: SweepSandboxSummary): Promise<void>;
}

export function createOwedEgress(options: OwedEgressOptions): OwedEgress {
	const { backend, now } = options;
	const { delivering, deliveringSigning, hasPendingSigning, markSigningApplied, pushEgress, pushSigning } =
		options.egress;
	const { signingStateToken } = options.egress;

	/**
	 * Whether a sandbox's egress is behind on its host, with none on its way from here: an update that didn't get through
	 * (its host away, a call that failed), to be sent again as it is now where its machine may be running (`pushEgress`).
	 */
	const egressOwed = (sandbox: SweepSandboxSummary | StoredSandbox): boolean =>
		backend.policyUpdates !== undefined && egressBehind(sandbox) && !delivering.has(sandbox.id);

	async function sendEgressIfBehind(scan: Scan, summary: SweepSandboxSummary): Promise<void> {
		if (!egressOwed(summary) || summary.hostId === undefined) return;
		if (!(await scan.connected()).has(summary.hostId)) return;
		const full = await scan.load(summary.id);
		// Asked again of the record as it is now: a delivery may have finished since the summary was read.
		if (full !== undefined && egressOwed(full)) pushEgress([full]);
	}

	/**
	 * Reconciles pending Git signing updates or revocations across every state where a microVM may still be live on its host
	 * (`running`, `stopping`, `error`), including changes committed to an environment before the gateway could write
	 * `sandbox.signingFloor`.
	 */
	async function reconcileSigningIfDue(scan: Scan, summary: SweepSandboxSummary): Promise<void> {
		if (backend.policyUpdates === undefined || summary.type !== "microvm" || deliveringSigning.has(summary.id)) {
			return;
		}
		if (
			summary.signingFloor === undefined &&
			summary.signingAppliedState === undefined &&
			environmentIdsOf(summary).length === 0
		) {
			return;
		}
		const environments = await scan.signingOf(summary);
		if (environments === undefined || !hasPendingSigning(summary, environments)) return;
		const hostId = summary.hostId ?? (await backend.scheduler?.placedOn(summary.id).catch(() => undefined));
		if (hostId === undefined) {
			if (summary.state === "error") {
				const state = signingStateToken(environments, summary.signingFloor);
				const version = signingVersionOf(environments, summary.signingFloor) ?? summary.signingApplied ?? now();
				await markSigningApplied(summary.id, version, state);
			}
			return;
		}
		if ((await scan.connected()).has(hostId)) {
			const full = await scan.load(summary.id);
			if (full !== undefined) pushSigning([full]);
		}
	}

	return { egressOwed, sendEgressIfBehind, reconcileSigningIfDue };
}
