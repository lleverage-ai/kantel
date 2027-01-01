/**
 * Everything the control plane owes that is due (`ComputeService.runDuties`), each in a turn of its own (`due.ts`): the
 * sweep, and what it leaves to turns of their own. It needs each duty's part, and keeps nothing.
 */
import type { AccountDeletion } from "./accounts/account-deletion.ts";
import { type Duty, runDuties, SWEEP_AGAIN_MS } from "./due.ts";
import type { HostAdmin } from "./hosts/host-admin.ts";
import type { LostHosts } from "./hosts/lost-hosts.ts";
import type { ComputeService } from "./service-types.ts";
import type { StoredSecrets } from "./stored-secrets.ts";
import type { Sweep } from "./sweep.ts";
import type { Wakes } from "./wakes.ts";
import type { WebhookDispatcher } from "./webhooks.ts";
import type { GatewayWork } from "./work.ts";

export interface DutiesOptions {
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "capture" | "closed">;
	readonly dispatcher: Pick<WebhookDispatcher, "drain">;
	readonly secrets: Pick<StoredSecrets, "dueAt" | "pass">;
	readonly wakes: Pick<Wakes, "wakeLater">;
	readonly lostHosts: Pick<LostHosts, "markLostHosts">;
	readonly hostAdmin: Pick<HostAdmin, "finishRevocations">;
	readonly deletion: Pick<AccountDeletion, "carryOnDeletions">;
	/** The GitHub runner broker's pass, when one is due: answers when the next is. */
	readonly runnerPass: () => Promise<number>;
	readonly sweep: Pick<Sweep, "sweep">;
}

export function createDuties(options: DutiesOptions): Pick<ComputeService, "runDuties"> {
	const { now, work, dispatcher, secrets, runnerPass } = options;
	const { closed } = work;
	const { wakeLater } = options.wakes;
	const { markLostHosts } = options.lostHosts;
	const { carryOnDeletions } = options.deletion;
	const { sweep: sweepSandboxes } = options.sweep;

	/** What the sweep leaves to turns of their own, so that none holds up another (`runDuties`). */
	const otherDuties: readonly Duty[] = [
		{
			name: "checking lost hosts",
			run: () => markLostHosts(now(), { forced: true }),
			againMs: SWEEP_AGAIN_MS,
		},
		{ name: "finishing revocations", run: options.hostAdmin.finishRevocations, againMs: SWEEP_AGAIN_MS },
		{ name: "carrying on deletions", run: carryOnDeletions, againMs: 60_000 },
		{
			name: "the GitHub runner pass",
			run: runnerPass,
			againMs: 5_000,
		},
		// Still due after its turn is only more than one drain sends.
		{ name: "sending webhooks", run: () => dispatcher.drain(), againMs: 1_000 },
		// Secrets stored in the other form or sealed with another key: still due after its turn is another page.
		{
			name: "sealing stored secrets",
			run: async () => {
				await secrets.pass();
				return secrets.dueAt();
			},
			againMs: 1_000,
		},
	];

	return {
		async runDuties(options) {
			if (closed.aborted) return undefined;
			const settleMs = options?.settleMs;
			const captured = settleMs === undefined ? undefined : work.capture();
			const sweep: Duty = {
				name: "the sweep",
				run: () => sweepSandboxes({ scanOnly: true }),
				againMs: SWEEP_AGAIN_MS,
			};
			try {
				return await runDuties([sweep, ...otherDuties], now, { wakeAt: wakeLater });
			} finally {
				if (captured !== undefined && settleMs !== undefined) {
					await captured.settle(settleMs);
				}
			}
		},
	};
}
