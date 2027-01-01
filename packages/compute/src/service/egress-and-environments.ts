/**
 * What sandboxes may reach and what they are given: their egress and Git signing, the changes of account policy that
 * alter it, and environments, whose variables, files and repositories they start with.
 *
 * Needs the ground, access and events, and the stops (a sandbox whose host can't enforce its egress is stopped). Before
 * the rest of a sandbox's life, as every boot takes its egress and its environments along.
 */
import { createEgress } from "../egress/egress.ts";
import { createPolicyChanges } from "../egress/policy-changes.ts";
import { createEnvironmentSetup } from "../environments/environment-setup.ts";
import { createEnvironments } from "../environments/environments.ts";
import type { ComputeServiceOptions } from "../service-types.ts";
import type { AccessAndEvents } from "./access-and-events.ts";
import type { Ground } from "./ground.ts";
import type { SandboxUse } from "./sandbox-use.ts";

export type EgressAndEnvironments = ReturnType<typeof createEgressAndEnvironments>;

export function createEgressAndEnvironments(
	options: ComputeServiceOptions,
	groups: {
		readonly ground: Ground;
		readonly accessAndEvents: AccessAndEvents;
		readonly sandboxUse: SandboxUse;
	},
) {
	const { secrets } = options;
	const { base, records, once, requireSealer, wakes } = groups.ground;
	const { wake } = wakes;
	const { access, fence, events } = groups.accessAndEvents;
	const { emit, emitEach } = events;
	const { beginStop } = groups.sandboxUse.stops;

	// Changes to what sandboxes' egress is made of, and that each reaches them (`egress/policy-changes.ts`), and their
	// egress and Git signing (`egress/egress.ts`). Each needs the other: a change is sent as egress, and the egress reads
	// proxy settings, which may change them. So the changes are given how to make the egress, and make it with their own
	// `changing`.
	const { policy, egress } = createPolicyChanges({
		...base,
		records,
		wake,
		egressFrom: (changing) =>
			createEgress({ ...base, secrets, changing, requireSealer, records, fence, emitEach, beginStop, wake }),
	});
	const { readProxy } = egress;

	// Environments' set-up in a sandbox that runs (`environment-setup.ts`).
	const environmentSetup = createEnvironmentSetup({ ...base, requireSealer, records, egress, emit });
	const { provision } = environmentSetup;

	// Environments (`environments/environments.ts`).
	const environments = createEnvironments({
		...base,
		secrets,
		readProxy,
		requireSealer,
		records,
		access,
		egress,
		policy,
		once,
		saying: events.saying,
		provision,
	});

	return { egress, policy, environmentSetup, environments };
}
